import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ALL_BUILT_IN_AGENT_ROLES,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ThreadId,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { MAX_LINEAGE_DEPTH } from "@egresscode/shared/scratchpad";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { TeamScratchpadScope } from "../teamScratchpadStore.ts";
import {
  isIndependentReviewerInLineage,
  resolveCallerDelegatedRole,
  resolveDelegatedLineageAccess,
} from "./delegatedRoleLineage.ts";
import { taskPrompt } from "./delegatedTaskModes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import { isCallerChild, resolveLaunchBoundRoot } from "./toolkits/buildHint/handlers.ts";
import {
  isCallerIndependentReviewer,
  isCallerLeafInspector,
} from "./toolkits/scratchpad/handlers.ts";

const lead = ThreadId.make("lead");
const planner = ThreadId.make("planner");
const inspector = ThreadId.make("inspector");
const nested = ThreadId.make("nested");

function shell(id: ThreadId, parentThreadId: ThreadId | null) {
  return {
    ...liveThreadShell(id),
    lineage: {
      rootThreadId: lead,
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : ("subagent" as const),
    },
  };
}

function task(
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
  origin: OrchestrationV2Subagent["origin"],
  prompt: string,
): OrchestrationV2Subagent {
  const parent = shell(parentThreadId, null);
  const id = NodeId.make(`task:${childThreadId}`);
  return {
    id,
    threadId: parentThreadId,
    runId: null,
    parentNodeId: id,
    origin,
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: parent.providerInstanceId,
    providerThreadId: null,
    childThreadId,
    nativeTaskRef: null,
    prompt,
    title: null,
    model: null,
    status: "running",
    result: null,
    startedAt: null,
    completedAt: null,
    updatedAt: parent.updatedAt,
  };
}

it.effect.each([
  { caller: planner, nestedIn: planner, expected: "planner" },
  { caller: inspector, nestedIn: planner, expected: "inspector" },
  { caller: nested, nestedIn: planner, expected: "planner" },
  { caller: nested, nestedIn: inspector, expected: "inspector" },
] as const)("keeps $expected restrictions for $caller under $nestedIn", (scenario) =>
  Effect.gen(function* () {
    const shells = new Map([
      [lead, shell(lead, null)],
      [planner, shell(planner, lead)],
      [inspector, shell(inspector, planner)],
      [nested, shell(nested, scenario.nestedIn)],
    ]);
    const tasks = [
      task(lead, planner, "app_owned", taskPrompt({ role: "planner", task: "Plan" })),
      task(planner, inspector, "app_owned", taskPrompt({ role: "inspector", task: "Inspect" })),
      task(
        scenario.nestedIn,
        nested,
        "provider_native",
        "Act as the implementation sub-agent for this task.",
      ),
    ];
    const caller = shells.get(scenario.caller)!;
    expect(
      yield* resolveCallerDelegatedRole(
        {
          thread: {
            threadId: caller.id,
            providerInstanceId: caller.providerInstanceId,
            providerSessionId: "session",
          },
        },
        {
          getThreadRecords: (id, _fields, filter) =>
            Effect.succeed({
              ...idleThreadProjection(shells.get(id)!),
              subagents: tasks.filter(
                (entry) =>
                  entry.threadId === id &&
                  entry.childThreadId !== null &&
                  filter?.subagentChildThreadIds?.includes(entry.childThreadId),
              ),
            }),
        },
      ),
    ).toBe(scenario.expected);
  }),
);

it.effect("recognizes a linked Planner from the first user message", () =>
  Effect.gen(function* () {
    const caller = {
      ...shell(planner, null),
      delegatedFrom: { threadId: lead, environmentId: EnvironmentId.make("linked"), title: "Lead" },
    };
    const message: OrchestrationV2ConversationMessage = {
      id: MessageId.make("launch"),
      threadId: planner,
      runId: null,
      nodeId: null,
      role: "user",
      createdBy: "agent",
      creationSource: "mcp",
      text: taskPrompt({ role: "planner", task: "Plan" }),
      attachments: [],
      streaming: false,
      createdAt: caller.createdAt,
      updatedAt: caller.updatedAt,
    };
    expect(
      yield* resolveCallerDelegatedRole(
        {
          thread: {
            threadId: caller.id,
            providerInstanceId: caller.providerInstanceId,
            providerSessionId: "session",
          },
        },
        {
          getThreadRecords: () =>
            Effect.succeed({
              ...idleThreadProjection(caller),
              messages: [
                message,
                { ...message, id: MessageId.make("followup"), text: "Follow up" },
              ],
            }),
        },
      ),
    ).toBe("planner");
  }),
);

it.effect("fails closed when a subagent parent lacks the child task record", () =>
  Effect.gen(function* () {
    const parentShell = shell(lead, null);
    const caller = shell(planner, lead);
    const rejected = yield* resolveCallerDelegatedRole(
      {
        thread: {
          threadId: caller.id,
          providerInstanceId: caller.providerInstanceId,
          providerSessionId: "session",
        },
      },
      {
        getThreadRecords: (id) =>
          Effect.succeed({
            ...idleThreadProjection(id === caller.id ? caller : parentShell),
            subagents: [],
          }),
      },
    ).pipe(Effect.flip);
    expect(rejected.code).toBe("capability_denied");
  }),
);

const actAs = (role: string) => `Act as the ${role} sub-agent for this task.\n\nLook around.`;

const builtInBrief = (id: string) =>
  `${ALL_BUILT_IN_AGENT_ROLES.find((role) => role.id === id)?.prompt}\n\nLook around.`;

// Stored assignment, then the launch prompt (prefix, header, or brief), then the immutable task
// title decide tool access and reviewer status. A legacy task title may narrow a read-only role
// without gaining reviewer status. A mutable child thread title is a last resort that only
// restricts: it may isolate a reviewer but never grants verification authority.
const roleEvidenceCases: ReadonlyArray<{
  readonly label: string;
  readonly surface: "linked" | "local";
  readonly prompt: string;
  readonly assignedRole?: OrchestrationV2Subagent["assignedRole"];
  readonly taskTitle?: string;
  readonly threadTitle?: string;
  readonly roles: ReadonlyArray<string>;
  readonly reviewer: boolean;
  /** Verification authority; defaults to `reviewer`. */
  readonly canVerify?: boolean;
}> = [
  {
    label: "linked research titled Implementer",
    surface: "linked",
    prompt: actAs("research"),
    threadTitle: "Implementer: Fix the queue",
    roles: ["researcher"],
    reviewer: false,
  },
  {
    label: "linked coder titled Architect",
    surface: "linked",
    prompt: actAs("implementation"),
    threadTitle: "Architect: Inspect the queue",
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "linked coder titled Test Engineer",
    surface: "linked",
    prompt: actAs("implementation"),
    threadTitle: "Test Engineer: Check the queue",
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "linked designer titled Researcher",
    surface: "linked",
    prompt: actAs("design"),
    threadTitle: "Researcher: Look at the queue",
    roles: ["designer"],
    reviewer: false,
  },
  {
    label: "linked test engineer titled Reviewer",
    surface: "linked",
    prompt: actAs("test"),
    threadTitle: "Reviewer: Check the queue",
    roles: [],
    reviewer: true,
  },
  {
    label: "linked reviewer under an Architect parent title",
    surface: "linked",
    prompt: actAs("review"),
    threadTitle: "Architect: Inspect the queue",
    roles: ["reviewer"],
    reviewer: true,
  },
  {
    label: "linked planner titled Reviewer",
    surface: "linked",
    prompt: taskPrompt({ role: "planner", task: "Plan" }),
    threadTitle: "Reviewer: Check the queue",
    roles: ["planner"],
    reviewer: false,
  },
  {
    label: "linked plain prompt titled Security Reviewer",
    surface: "linked",
    prompt: "Look around.",
    threadTitle: "Security Reviewer",
    roles: ["security-reviewer"],
    reviewer: true,
    canVerify: false,
  },
  {
    label: "linked plain prompt titled Test Engineer",
    surface: "linked",
    prompt: "Look around.",
    threadTitle: "Test Engineer: Check the queue",
    roles: [],
    reviewer: true,
    canVerify: false,
  },
  {
    label: "linked plain prompt titled Implementer",
    surface: "linked",
    prompt: "Look around.",
    threadTitle: "Implementer: Fix the queue",
    roles: [],
    reviewer: false,
  },
  {
    label: "linked Security Reviewer header titled Implementer",
    surface: "linked",
    prompt: "Security Reviewer: Audit the queue.",
    threadTitle: "Implementer: Fix the queue",
    roles: ["security-reviewer"],
    reviewer: true,
  },
  {
    label: "linked Researcher header titled Reviewer",
    surface: "linked",
    prompt: "Researcher: Look at the queue.",
    threadTitle: "Reviewer: Check the queue",
    roles: ["researcher"],
    reviewer: false,
  },
  {
    label: "linked Performance Specialist header titled Security Reviewer",
    surface: "linked",
    prompt: "[Performance Specialist] Profile the queue.",
    threadTitle: "Security Reviewer",
    roles: ["performance-specialist"],
    reviewer: false,
  },
  {
    label: "linked implementer prefix",
    surface: "linked",
    prompt: actAs("implementer"),
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "linked debugger prefix titled Reviewer",
    surface: "linked",
    prompt: actAs("debugger"),
    threadTitle: "Reviewer: Check the queue",
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "linked integration-specialist prefix",
    surface: "linked",
    prompt: actAs("integration-specialist"),
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "linked plain prompt titled Architect",
    surface: "linked",
    prompt: "Look around.",
    threadTitle: "Architect",
    roles: ["architect"],
    reviewer: false,
  },
  {
    label: "legacy local review narrowed by a Performance Inspector task title",
    surface: "local",
    prompt: actAs("review"),
    taskTitle: "Performance Inspector: Inspect the queue",
    roles: ["performance-specialist"],
    reviewer: false,
  },
  {
    label: "legacy local review narrowed by a Security Reviewer task title",
    surface: "local",
    prompt: actAs("review"),
    taskTitle: "Security Reviewer: Audit the queue",
    roles: ["security-reviewer"],
    reviewer: true,
  },
  {
    label: "legacy local review with a mutable Architect child thread title",
    surface: "local",
    prompt: actAs("review"),
    threadTitle: "Architect: Inspect the queue",
    roles: ["reviewer"],
    reviewer: true,
  },
  {
    label: "legacy local research narrowed by an Architect task title",
    surface: "local",
    prompt: actAs("research"),
    taskTitle: "Architect: Inspect the queue",
    roles: ["architect"],
    reviewer: false,
  },
  {
    label: "legacy local research task titled Reviewer",
    surface: "local",
    prompt: actAs("research"),
    taskTitle: "Reviewer: Check the queue",
    roles: ["researcher"],
    reviewer: false,
  },
  {
    label: "legacy local research task titled Security Reviewer",
    surface: "local",
    prompt: actAs("research"),
    taskTitle: "Security Reviewer: Audit the queue",
    roles: ["researcher"],
    reviewer: false,
  },
  {
    label: "legacy local research with a mutable Reviewer child thread title",
    surface: "local",
    prompt: actAs("research"),
    threadTitle: "Reviewer: Check the queue",
    roles: ["researcher"],
    reviewer: false,
  },
  {
    label: "legacy local research task titled Implementer",
    surface: "local",
    prompt: actAs("research"),
    taskTitle: "Implementer: Fix the queue",
    roles: ["researcher"],
    reviewer: false,
  },
  {
    label: "legacy local coder task titled Reviewer",
    surface: "local",
    prompt: actAs("implementation"),
    taskTitle: "Reviewer: Check the queue",
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "legacy local plain task with child thread title Reviewer",
    surface: "local",
    prompt: "Look around.",
    threadTitle: "Reviewer",
    roles: ["reviewer"],
    reviewer: true,
    canVerify: false,
  },
  {
    label: "legacy local plain task titled Reviewer",
    surface: "local",
    prompt: "Look around.",
    taskTitle: "Reviewer: Check the queue",
    roles: ["reviewer"],
    reviewer: true,
  },
  {
    label: "legacy local plain task titled Debugger",
    surface: "local",
    prompt: "Look around.",
    taskTitle: "Debugger: Trace the queue",
    threadTitle: "Reviewer",
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "legacy local non-specialist task title with child thread title Reviewer",
    surface: "local",
    prompt: "Look around.",
    taskTitle: "Fix the queue",
    threadTitle: "Reviewer",
    roles: [],
    reviewer: false,
  },
  {
    label: "legacy local Architect brief with a Reviewer task title",
    surface: "local",
    prompt: builtInBrief("architect"),
    taskTitle: "Reviewer: Check the queue",
    roles: ["architect"],
    reviewer: false,
  },
  {
    label: "legacy local Implementer brief with child thread title Reviewer",
    surface: "local",
    prompt: builtInBrief("implementer"),
    threadTitle: "Reviewer",
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "legacy local Test Engineer brief with child thread title Architect",
    surface: "local",
    prompt: builtInBrief("test-engineer"),
    threadTitle: "Architect",
    roles: [],
    reviewer: true,
  },
  {
    label: "legacy local debugger prefix",
    surface: "local",
    prompt: actAs("debugger"),
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "stored general with child thread title Reviewer",
    surface: "local",
    assignedRole: "general",
    prompt: "Reviewer: Check the queue.",
    threadTitle: "Reviewer",
    roles: [],
    reviewer: false,
  },
  {
    label: "legacy local plain task with child thread title Architect",
    surface: "local",
    prompt: "Look around.",
    threadTitle: "Architect",
    roles: ["architect"],
    reviewer: false,
  },
  {
    label: "stored implementer with a research prompt and Reviewer title",
    surface: "local",
    assignedRole: "implementer",
    prompt: actAs("research"),
    taskTitle: "Reviewer: Check the queue",
    roles: ["coder"],
    reviewer: false,
  },
  {
    label: "stored reviewer with an Implementer thread title",
    surface: "local",
    assignedRole: "reviewer",
    prompt: "Look around.",
    threadTitle: "Implementer: Fix the queue",
    roles: ["reviewer"],
    reviewer: true,
  },
];

it.effect.each(roleEvidenceCases)(
  "derives tool roles and reviewer status from one role for $label",
  ({ surface, prompt, assignedRole, taskTitle, threadTitle, roles, reviewer, canVerify }) =>
    Effect.gen(function* () {
      const parentShell = shell(lead, null);
      const caller: OrchestrationV2ThreadShell =
        surface === "linked"
          ? {
              ...shell(nested, null),
              title: threadTitle ?? "",
              delegatedFrom: {
                threadId: lead,
                environmentId: EnvironmentId.make("linked"),
                title: "Lead",
              },
            }
          : { ...shell(nested, lead), title: threadTitle ?? "" };
      const childTask: OrchestrationV2Subagent = {
        ...task(lead, nested, "app_owned", prompt),
        title: taskTitle ?? null,
        ...(assignedRole === undefined ? {} : { assignedRole }),
      };
      const threads = makeThreadServiceMock({
        shells: new Map([
          [lead, parentShell],
          [nested, caller],
        ]),
        tasks: surface === "local" ? [childTask] : [],
        messagesByThread:
          surface === "linked" ? new Map([[nested, [userMessage(caller, prompt)]]]) : new Map(),
      });
      const access = yield* resolveDelegatedLineageAccess(
        invocationScopeFor(caller),
        threads,
        caller,
      );
      expect({ roles: access.roles, reviewer: access.isIndependentReviewer }).toEqual({
        roles,
        reviewer,
      });
      expect(access.canVerifyAsReviewer).toBe(canVerify ?? reviewer);
      expect(yield* isIndependentReviewerInLineage(threads, caller)).toBe(reviewer);
    }),
);

function invocationScopeFor(
  caller: OrchestrationV2ThreadShell,
): McpInvocationContext.McpInvocationScope {
  return {
    environmentId: EnvironmentId.make("local"),
    requestNamespace: "test",
    thread: {
      threadId: caller.id,
      providerInstanceId: caller.providerInstanceId,
      providerSessionId: "session",
    },
    client: undefined,
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 0,
  };
}

function userMessage(
  threadShell: OrchestrationV2ThreadShell,
  text: string,
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(`launch:${threadShell.id}`),
    threadId: threadShell.id,
    runId: null,
    nodeId: null,
    role: "user",
    createdBy: "agent",
    creationSource: "mcp",
    text,
    attachments: [],
    streaming: false,
    createdAt: threadShell.createdAt,
    updatedAt: threadShell.updatedAt,
  };
}

function buildLineageChain(
  depth: number,
  options: {
    readonly rootChildPrompt?: string;
    readonly linkedRootPrompt?: string;
    readonly rootWorktreePath?: string | null;
  } = {},
) {
  const rootId = ThreadId.make(`root:d${depth}`);
  const rootShell: OrchestrationV2ThreadShell = {
    ...shell(rootId, null),
    worktreePath: options.rootWorktreePath ?? null,
    ...(options.linkedRootPrompt !== undefined
      ? {
          delegatedFrom: {
            threadId: ThreadId.make("remote:lead"),
            environmentId: EnvironmentId.make("linked"),
            title: "Remote Lead",
          },
        }
      : {}),
  };
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([[rootId, rootShell]]);
  const tasks: OrchestrationV2Subagent[] = [];
  const messagesByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2ConversationMessage>>();
  if (options.linkedRootPrompt !== undefined) {
    messagesByThread.set(rootId, [userMessage(rootShell, options.linkedRootPrompt)]);
  }

  let parentId = rootId;
  const nodes: ThreadId[] = [rootId];
  for (let hop = 1; hop <= depth; hop += 1) {
    const id = ThreadId.make(`node:d${depth}:${hop}`);
    shells.set(id, shell(id, parentId));
    tasks.push(
      task(
        parentId,
        id,
        hop === 1 ? "app_owned" : "provider_native",
        hop === 1
          ? (options.rootChildPrompt ?? taskPrompt({ role: "implementation", task: "Work" }))
          : "Act as the implementation sub-agent for this task.",
      ),
    );
    nodes.push(id);
    parentId = id;
  }

  return {
    rootId,
    rootShell,
    caller: shells.get(parentId)!,
    nodes,
    shells,
    tasks,
    messagesByThread,
  };
}

function makeThreadServiceMock(input: {
  readonly shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly tasks?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly messagesByThread?: ReadonlyMap<
    ThreadId,
    ReadonlyArray<OrchestrationV2ConversationMessage>
  >;
  readonly missingIds?: ReadonlySet<ThreadId>;
  readonly onLookup?: (id: ThreadId) => void;
}) {
  const tasks = input.tasks ?? [];
  const messagesByThread = input.messagesByThread ?? new Map();
  const missingIds = input.missingIds ?? new Set();

  const getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"] = (
    id,
  ) => {
    input.onLookup?.(id);
    if (missingIds.has(id)) return Effect.succeed(null);
    return Effect.succeed(input.shells.get(id) ?? null);
  };

  const getThreadRecords: ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"] =
    ((
      id: ThreadId,
      _fields: unknown,
      filter?: { subagentChildThreadIds?: readonly ThreadId[] },
    ) => {
      input.onLookup?.(id);
      const found = missingIds.has(id) ? undefined : input.shells.get(id);
      if (found === undefined) {
        return Effect.fail(new OrchestratorProjectionError({ threadId: id, cause: "missing" }));
      }
      const subagents = tasks.filter(
        (entry) =>
          entry.threadId === id &&
          entry.childThreadId !== null &&
          (filter?.subagentChildThreadIds === undefined ||
            filter.subagentChildThreadIds.includes(entry.childThreadId)),
      );
      return Effect.succeed({
        ...idleThreadProjection(found),
        subagents,
        messages: [...(messagesByThread.get(id) ?? [])],
      });
    }) as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"];

  const getProjectThreadRecords: ThreadManagement.ThreadManagementService["Service"]["getProjectThreadRecords"] =
    ((target: { projectId: OrchestrationV2ThreadShell["projectId"]; threadId: ThreadId }) => {
      input.onLookup?.(target.threadId);
      const found = missingIds.has(target.threadId) ? undefined : input.shells.get(target.threadId);
      if (found === undefined) {
        return Effect.fail(
          new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: target.projectId,
            threadId: target.threadId,
          }),
        );
      }
      return Effect.succeed(idleThreadProjection(found));
    }) as ThreadManagement.ThreadManagementService["Service"]["getProjectThreadRecords"];

  return {
    getThreadShell,
    getThreadRecords,
    getProjectThreadRecords,
  };
}

function makeTempScratchpadScope(teamThreadId: ThreadId) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "lineage-test-" });
    const scope: TeamScratchpadScope = {
      teamThreadId,
      dir,
      scratchpadPath: path.join(dir, "scratchpad.md"),
      checklistPath: path.join(dir, "checklist.md"),
      reservationsPath: path.join(dir, "reservations.json"),
      receiptsPath: path.join(dir, "receipts.json"),
    };
    return scope;
  });
}

const sampleAncestorWorktree =
  HostProcess.Platform.defaultValue() === "win32"
    ? "C:\\work\\ancestor-worktree"
    : "/work/ancestor-worktree";

it.effect.each([
  { depth: 8, role: "planner" as const, prompt: taskPrompt({ role: "planner", task: "Plan" }) },
  { depth: 9, role: "planner" as const, prompt: taskPrompt({ role: "planner", task: "Plan" }) },
  {
    depth: MAX_LINEAGE_DEPTH,
    role: "planner" as const,
    prompt: taskPrompt({ role: "planner", task: "Plan" }),
  },
  {
    depth: 9,
    role: "inspector" as const,
    prompt: taskPrompt({ role: "inspector", task: "Inspect" }),
  },
  {
    depth: MAX_LINEAGE_DEPTH,
    role: "reviewer" as const,
    prompt: taskPrompt({ role: "review", task: "Review" }),
  },
])("resolveCallerDelegatedRole preserves $role across depth $depth", ({ depth, role, prompt }) =>
  Effect.gen(function* () {
    const chain = buildLineageChain(depth, { rootChildPrompt: prompt });
    const threads = makeThreadServiceMock(chain);
    expect(yield* resolveCallerDelegatedRole(invocationScopeFor(chain.caller), threads)).toBe(role);
  }),
);

it.effect("resolveCallerDelegatedRole resolves a linked ancestor at depth MAX_LINEAGE_DEPTH", () =>
  Effect.gen(function* () {
    const chain = buildLineageChain(MAX_LINEAGE_DEPTH, {
      linkedRootPrompt: taskPrompt({ role: "planner", task: "Plan remotely" }),
    });
    const threads = makeThreadServiceMock(chain);
    expect(yield* resolveCallerDelegatedRole(invocationScopeFor(chain.caller), threads)).toBe(
      "planner",
    );
  }),
);

it.effect("resolveCallerDelegatedRole fails closed beyond MAX_LINEAGE_DEPTH (hop 49)", () =>
  Effect.gen(function* () {
    const chain = buildLineageChain(MAX_LINEAGE_DEPTH + 1, {
      rootChildPrompt: taskPrompt({ role: "planner", task: "Plan" }),
    });
    const threads = makeThreadServiceMock(chain);
    const rejected = yield* resolveCallerDelegatedRole(
      invocationScopeFor(chain.caller),
      threads,
    ).pipe(Effect.flip);
    expect(rejected.code).toBe("capability_denied");
  }),
);

it.effect("resolveCallerDelegatedRole fails closed on ancestry cycles without looping", () =>
  Effect.gen(function* () {
    const a = ThreadId.make("cycle:a");
    const b = ThreadId.make("cycle:b");
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [a, shell(a, b)],
      [b, shell(b, a)],
    ]);
    const tasks = [
      task(b, a, "app_owned", taskPrompt({ role: "implementation", task: "Work A" })),
      task(a, b, "app_owned", taskPrompt({ role: "planner", task: "Work B" })),
    ];
    let lookups = 0;
    const threads = makeThreadServiceMock({
      shells,
      tasks,
      onLookup: () => {
        lookups += 1;
      },
    });
    const rejected = yield* resolveCallerDelegatedRole(
      invocationScopeFor(shells.get(a)!),
      threads,
      shells.get(a)!,
    ).pipe(Effect.flip);
    expect(rejected.code).toBe("capability_denied");
    expect(lookups).toBeLessThan(MAX_LINEAGE_DEPTH);
  }),
);

it.effect("resolveCallerDelegatedRole fails closed when an ancestor thread is missing", () =>
  Effect.gen(function* () {
    const chain = buildLineageChain(4, {
      rootChildPrompt: taskPrompt({ role: "planner", task: "Plan" }),
    });
    const missingAncestor = chain.nodes[1]!;
    const threads = makeThreadServiceMock({
      ...chain,
      missingIds: new Set([missingAncestor]),
    });
    const rejected = yield* resolveCallerDelegatedRole(
      invocationScopeFor(chain.caller),
      threads,
    ).pipe(Effect.flip);
    expect(rejected.code).toBe("capability_denied");
  }),
);

it.effect.each([
  { depth: 8, expected: true },
  { depth: 9, expected: true },
  { depth: MAX_LINEAGE_DEPTH, expected: true },
  { depth: MAX_LINEAGE_DEPTH + 1, expected: "capability_denied" },
])(
  "scratchpad isCallerIndependentReviewer returns $expected at depth $depth",
  ({ depth, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const chain = buildLineageChain(depth, {
          rootChildPrompt: taskPrompt({ role: "review", task: "Review" }),
        });
        const scope = yield* makeTempScratchpadScope(chain.rootId);
        const threads = makeThreadServiceMock(chain);
        const result = yield* isCallerIndependentReviewer(scope).pipe(
          Effect.catch((error) => Effect.succeed(error.code)),
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)(threads),
              Layer.succeed(
                McpInvocationContext.McpInvocationContext,
                invocationScopeFor(chain.caller),
              ),
            ),
          ),
        );
        expect(result).toBe(expected);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "scratchpad isCallerIndependentReviewer detects linked reviewer at depth MAX_LINEAGE_DEPTH",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chain = buildLineageChain(MAX_LINEAGE_DEPTH, {
          linkedRootPrompt: taskPrompt({ role: "review", task: "Review remotely" }),
        });
        const scope = yield* makeTempScratchpadScope(chain.rootId);
        const threads = makeThreadServiceMock(chain);
        const result = yield* isCallerIndependentReviewer(scope).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)(threads),
              Layer.succeed(
                McpInvocationContext.McpInvocationContext,
                invocationScopeFor(chain.caller),
              ),
            ),
          ),
        );
        expect(result).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "scratchpad isCallerIndependentReviewer denies access on cycles and missing ancestors",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = ThreadId.make("rev-cycle:a");
        const b = ThreadId.make("rev-cycle:b");
        const cycleShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [a, shell(a, b)],
          [b, shell(b, a)],
        ]);
        const cycleTasks = [
          task(b, a, "app_owned", taskPrompt({ role: "implementation", task: "Work A" })),
          task(a, b, "app_owned", taskPrompt({ role: "implementation", task: "Work B" })),
        ];
        let cycleLookups = 0;
        const cycleScope = yield* makeTempScratchpadScope(a);
        const cycleResult = yield* isCallerIndependentReviewer(cycleScope).pipe(
          Effect.flip,
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)(
                makeThreadServiceMock({
                  shells: cycleShells,
                  tasks: cycleTasks,
                  onLookup: () => {
                    cycleLookups += 1;
                  },
                }),
              ),
              Layer.succeed(
                McpInvocationContext.McpInvocationContext,
                invocationScopeFor(cycleShells.get(a)!),
              ),
            ),
          ),
        );
        expect(cycleResult.code).toBe("capability_denied");
        expect(cycleLookups).toBeLessThan(MAX_LINEAGE_DEPTH);

        const missingChain = buildLineageChain(4, {
          rootChildPrompt: taskPrompt({ role: "review", task: "Review" }),
        });
        const missingScope = yield* makeTempScratchpadScope(missingChain.rootId);
        const missingResult = yield* isCallerIndependentReviewer(missingScope).pipe(
          Effect.flip,
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)(
                makeThreadServiceMock({
                  ...missingChain,
                  missingIds: new Set([missingChain.nodes[1]!]),
                }),
              ),
              Layer.succeed(
                McpInvocationContext.McpInvocationContext,
                invocationScopeFor(missingChain.caller),
              ),
            ),
          ),
        );
        expect(missingResult.code).toBe("capability_denied");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { depth: 8, expected: true },
  { depth: 9, expected: true },
  { depth: MAX_LINEAGE_DEPTH, expected: true },
  { depth: MAX_LINEAGE_DEPTH + 1, expected: false },
])("scratchpad isCallerLeafInspector returns $expected at depth $depth", ({ depth, expected }) =>
  Effect.gen(function* () {
    const chain = buildLineageChain(depth, {
      rootChildPrompt: taskPrompt({ role: "inspector", task: "Inspect" }),
    });
    const threads = makeThreadServiceMock(
      chain,
    ) as unknown as ThreadManagement.ThreadManagementService["Service"];
    expect(
      yield* isCallerLeafInspector({
        scope: invocationScopeFor(chain.caller),
        threads,
        caller: chain.caller,
        limits: { runtimeMode: "full-access", interactionMode: "default" },
      }),
    ).toBe(expected);
  }),
);

it.effect(
  "scratchpad isCallerLeafInspector terminates on cycles and fails with orchestration_error on missing ancestor",
  () =>
    Effect.gen(function* () {
      const a = ThreadId.make("insp-cycle:a");
      const b = ThreadId.make("insp-cycle:b");
      const cycleShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [a, shell(a, b)],
        [b, shell(b, a)],
      ]);
      const cycleTasks = [
        task(b, a, "app_owned", taskPrompt({ role: "implementation", task: "Work A" })),
        task(a, b, "app_owned", taskPrompt({ role: "implementation", task: "Work B" })),
      ];
      let cycleLookups = 0;
      const cycleThreads = makeThreadServiceMock({
        shells: cycleShells,
        tasks: cycleTasks,
        onLookup: () => {
          cycleLookups += 1;
        },
      }) as unknown as ThreadManagement.ThreadManagementService["Service"];
      expect(
        yield* isCallerLeafInspector({
          scope: invocationScopeFor(cycleShells.get(a)!),
          threads: cycleThreads,
          caller: cycleShells.get(a)!,
          limits: { runtimeMode: "full-access", interactionMode: "default" },
        }),
      ).toBe(false);
      expect(cycleLookups).toBeLessThan(MAX_LINEAGE_DEPTH);

      const missingChain = buildLineageChain(4, {
        rootChildPrompt: taskPrompt({ role: "inspector", task: "Inspect" }),
      });
      const missingThreads = makeThreadServiceMock({
        ...missingChain,
        missingIds: new Set([missingChain.nodes[1]!]),
      }) as unknown as ThreadManagement.ThreadManagementService["Service"];
      const failed = yield* isCallerLeafInspector({
        scope: invocationScopeFor(missingChain.caller),
        threads: missingThreads,
        caller: missingChain.caller,
        limits: { runtimeMode: "full-access", interactionMode: "default" },
      }).pipe(Effect.flip);
      expect(failed.code).toBe("orchestration_error");
    }),
);

it.effect.each([
  { depth: 8, expected: sampleAncestorWorktree },
  { depth: 9, expected: sampleAncestorWorktree },
  { depth: MAX_LINEAGE_DEPTH, expected: sampleAncestorWorktree },
  { depth: MAX_LINEAGE_DEPTH + 1, expected: null },
])("buildHint resolveLaunchBoundRoot resolves $expected at depth $depth", ({ depth, expected }) =>
  Effect.gen(function* () {
    const chain = buildLineageChain(depth, { rootWorktreePath: sampleAncestorWorktree });
    const threads = makeThreadServiceMock(chain);
    const result = yield* resolveLaunchBoundRoot(chain.caller).pipe(
      Effect.provide(Layer.mock(ThreadManagement.ThreadManagementService)(threads)),
    );
    expect(result).toBe(expected);
  }),
);

it.effect(
  "buildHint resolveLaunchBoundRoot returns null on cycles and missing ancestors without looping",
  () =>
    Effect.gen(function* () {
      const a = ThreadId.make("bh-root-cycle:a");
      const b = ThreadId.make("bh-root-cycle:b");
      const cycleShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [a, shell(a, b)],
        [b, shell(b, a)],
      ]);
      let cycleLookups = 0;
      const cycleResult = yield* resolveLaunchBoundRoot(cycleShells.get(a)!).pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)(
            makeThreadServiceMock({
              shells: cycleShells,
              onLookup: () => {
                cycleLookups += 1;
              },
            }),
          ),
        ),
      );
      expect(cycleResult).toBeNull();
      expect(cycleLookups).toBeLessThan(MAX_LINEAGE_DEPTH);

      const missingChain = buildLineageChain(4, { rootWorktreePath: sampleAncestorWorktree });
      const missingResult = yield* resolveLaunchBoundRoot(missingChain.caller).pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)(
            makeThreadServiceMock({
              ...missingChain,
              missingIds: new Set([missingChain.nodes[1]!]),
            }),
          ),
        ),
      );
      expect(missingResult).toBeNull();
    }),
);

it.effect.each([
  { depth: 8, expected: true },
  { depth: 9, expected: true },
  { depth: MAX_LINEAGE_DEPTH, expected: true },
  { depth: MAX_LINEAGE_DEPTH + 1, expected: false },
])("buildHint isCallerChild returns $expected at depth $depth", ({ depth, expected }) =>
  Effect.gen(function* () {
    const chain = buildLineageChain(depth);
    const threads = makeThreadServiceMock(chain);
    const result = yield* isCallerChild(chain.caller, chain.rootId).pipe(
      Effect.provide(Layer.mock(ThreadManagement.ThreadManagementService)(threads)),
    );
    expect(result).toBe(expected);
  }),
);

it.effect(
  "buildHint isCallerChild returns false on cycles and missing ancestors without looping",
  () =>
    Effect.gen(function* () {
      const a = ThreadId.make("bh-child-cycle:a");
      const b = ThreadId.make("bh-child-cycle:b");
      const cycleShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [a, shell(a, b)],
        [b, shell(b, a)],
      ]);
      let cycleLookups = 0;
      const cycleResult = yield* isCallerChild(cycleShells.get(a)!, lead).pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)(
            makeThreadServiceMock({
              shells: cycleShells,
              onLookup: () => {
                cycleLookups += 1;
              },
            }),
          ),
        ),
      );
      expect(cycleResult).toBe(false);
      expect(cycleLookups).toBeLessThan(MAX_LINEAGE_DEPTH);

      const missingChain = buildLineageChain(4);
      const missingResult = yield* isCallerChild(missingChain.caller, missingChain.rootId).pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)(
            makeThreadServiceMock({
              ...missingChain,
              missingIds: new Set([missingChain.nodes[1]!]),
            }),
          ),
        ),
      );
      expect(missingResult).toBe(false);
    }),
);
