import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { taskPrompt } from "./delegatedTaskModes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import { assertTargetWithinLimits, assertVerificationAccess, readThread } from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const linksHint =
  "Thread ids belong to one environment: for a thread on a linked one, find it with `ec_environment_links` and pass its `environmentId` to a tool that takes one.";

const readBare = (
  existing: ReadonlyArray<OrchestrationV2ThreadShell | ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) => {
  const shells = existing.map((shell) =>
    typeof shell === "string" ? liveThreadShell(shell) : shell,
  );
  return readThread(threadId).pipe(
    Effect.flip,
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
      }),
    ),
  );
};

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`mcp:${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("tells a caller with linked environments that the thread may be on one of them", () =>
  Effect.gen(function* () {
    const error = yield* readBare([], { ...client, linkedEnvironments: true });

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain("ec_environment_links");
    expect(error.message).toContain("environmentId");

    const linksOff = yield* readBare([], { ...client, linkedEnvironments: false });
    expect(linksOff.message).toBe("The thread was not found.");
    const peerLink = yield* readBare([], {
      ...client,
      linkedEnvironments: true,
      client: { ...claudeCode, linked: true },
    });
    expect(peerLink.message).toBe("The thread was not found.");

    // A thread a fenced link started may not use this environment's links.
    const fencedThread = ThreadId.make("thread:started-by-fenced-link");
    const fenced = yield* readBare(
      [
        {
          ...liveThreadShell(fencedThread),
          linkOrigin: { sessionId: "peer-session", label: "Laptop", access: "auto" },
        },
      ],
      {
        ...client,
        linkedEnvironments: true,
        client: undefined,
        thread: {
          threadId: fencedThread,
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      },
    );
    expect(fenced.message).toBe("The thread was not found.");
  }),
);

it.effect("points an unencoded delegated-task id at the encoded thread it belongs to", () =>
  Effect.gen(function* () {
    const commandId = `command:mcp:${bareId}:delegate-task:0e7d2c41-6b9a-4f3e-8d15-a2c4b6e8f019`;
    const encoded = ThreadId.make(`thread:delegated-task:${encodeURIComponent(commandId)}`);
    const error = yield* readBare(
      [encoded],
      client,
      ThreadId.make(`thread:delegated-task:${commandId}`),
    );

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain(`\`${encoded}\``);
  }),
);

it.effect("identifies the target and effective caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(bareId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(bareId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

const verifyLead = ThreadId.make("thread:verify-lead");
const verifyChild = ThreadId.make("thread:verify-child");

/** A live subagent of `verifyLead` launched with `prompt`, full-access/default by default. */
const verificationAccess = (
  prompt: string,
  {
    records = "available",
    title = "",
    taskTitle = null,
    limits = { runtimeMode: "full-access", interactionMode: "default" },
  }: {
    readonly records?: "available" | "unavailable";
    readonly title?: string;
    readonly taskTitle?: string | null;
    readonly limits?: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    };
  } = {},
) => {
  const lead = liveThreadShell(verifyLead);
  const child: OrchestrationV2ThreadShell = {
    ...liveThreadShell(verifyChild),
    title,
    lineage: {
      rootThreadId: verifyLead,
      parentThreadId: verifyLead,
      relationshipToParent: "subagent",
    },
  };
  const task = {
    id: NodeId.make("task:verify-child"),
    threadId: verifyLead,
    childThreadId: verifyChild,
    origin: "app_owned",
    prompt,
    title: taskTitle,
  } as OrchestrationV2Subagent;
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return yield* assertVerificationAccess(
      {
        scope: {
          ...client,
          client: undefined,
          thread: {
            threadId: verifyChild,
            providerSessionId: "provider-session",
            providerInstanceId: child.providerInstanceId,
          },
        },
        threads,
        caller: child,
        limits,
      },
      "Verification denied.",
    );
  }).pipe(
    Effect.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: (threadId, _fields, filter) =>
          records === "unavailable"
            ? Effect.fail(new OrchestratorProjectionError({ threadId, cause: "transient" }))
            : Effect.succeed({
                ...idleThreadProjection(threadId === verifyLead ? lead : child),
                subagents:
                  threadId === verifyLead &&
                  filter?.subagentChildThreadIds?.includes(verifyChild) === true
                    ? [task]
                    : [],
              }),
      }),
    ),
  );
};

it.effect.each([
  ["planner", taskPrompt({ role: "planner", task: "Plan the change." })],
  ["inspector", taskPrompt({ role: "inspector", task: "Inspect the queue." })],
  ["researcher", taskPrompt({ role: "research", task: "Research the queue." })],
  [
    "architect",
    taskPrompt({ role: "general", title: "Architect: Inspect the queue", task: "Look around." }),
  ],
  [
    "performance-specialist",
    taskPrompt({
      role: "general",
      title: "Performance Inspector: Inspect the queue",
      task: "Look around.",
    }),
  ],
] as const)("denies verification to a full-access/default %s delegate", ([_role, prompt]) =>
  Effect.gen(function* () {
    const error = yield* verificationAccess(prompt).pipe(Effect.flip);
    expect(error.code).toBe("capability_denied");
  }),
);

it.effect.each([
  ["review", true],
  ["implementation", false],
] as const)("allows verification to a full-access/default %s delegate", ([role, reviewer]) =>
  Effect.gen(function* () {
    const access = yield* verificationAccess(taskPrompt({ role, task: "Check the change." }));
    expect(access).toEqual({ isIndependentReviewer: reviewer, hasFullAccess: true });
  }),
);

it.effect("fails verification closed when the caller's lineage cannot be read", () =>
  Effect.gen(function* () {
    const error = yield* verificationAccess(
      taskPrompt({ role: "implementation", task: "Check the change." }),
      { records: "unavailable" },
    ).pipe(Effect.flip);
    expect(error.code).toBe("capability_denied");
  }),
);

const approvalRequired = { runtimeMode: "approval-required", interactionMode: "default" } as const;

it.effect("keeps a restricted Coder titled Test Engineer out of verification", () =>
  Effect.gen(function* () {
    const error = yield* verificationAccess(
      taskPrompt({ role: "implementation", task: "Fix the queue." }),
      { title: "Test Engineer: Check the queue", limits: approvalRequired },
    ).pipe(Effect.flip);
    expect(error.code).toBe("capability_denied");
  }),
);

it.effect("lets a restricted reviewer verify under a conflicting thread title", () =>
  Effect.gen(function* () {
    const access = yield* verificationAccess(
      taskPrompt({ role: "review", task: "Check the change." }),
      { title: "Implementer: Fix the queue", limits: approvalRequired },
    );
    expect(access).toEqual({ isIndependentReviewer: true, hasFullAccess: false });
  }),
);

const legacyPrompt = (role: string) =>
  `Act as the ${role} sub-agent for this task.\n\nLook around.`;

it.effect.each([
  ["task", { taskTitle: "Reviewer: Check the queue" }],
  ["task", { taskTitle: "Security Reviewer: Audit the queue" }],
  ["child thread", { title: "Reviewer: Check the queue" }],
] as const)(
  "keeps a restricted legacy research delegate with a reviewer %s title out of verification",
  ([_source, titles]) =>
    Effect.gen(function* () {
      const error = yield* verificationAccess(legacyPrompt("research"), {
        ...titles,
        limits: approvalRequired,
      }).pipe(Effect.flip);
      expect(error.code).toBe("capability_denied");
    }),
);

it.effect("lets a restricted legacy reviewer verify under a mutable Architect child title", () =>
  Effect.gen(function* () {
    const access = yield* verificationAccess(legacyPrompt("review"), {
      title: "Architect: Inspect the queue",
      limits: approvalRequired,
    });
    expect(access).toEqual({ isIndependentReviewer: true, hasFullAccess: false });
  }),
);

it.effect("keeps a legacy review task narrowed to Performance Inspector out of verification", () =>
  Effect.gen(function* () {
    const error = yield* verificationAccess(legacyPrompt("review"), {
      taskTitle: "Performance Inspector: Inspect the queue",
      limits: approvalRequired,
    }).pipe(Effect.flip);
    expect(error.code).toBe("capability_denied");
  }),
);

it.effect.each([
  { kind: "plain prompt", prompt: "Look around.", title: "Reviewer: Check the queue" },
  { kind: "plain prompt", prompt: "Look around.", title: "Test Engineer: Check the queue" },
  {
    kind: "general prompt",
    prompt: taskPrompt({ role: "general", task: "Look around." }),
    title: "Reviewer",
  },
] as const)(
  "keeps a restricted $kind with display-only title $title out of verification",
  ({ prompt, title }) =>
    Effect.gen(function* () {
      const error = yield* verificationAccess(prompt, { title, limits: approvalRequired }).pipe(
        Effect.flip,
      );
      expect(error.code).toBe("capability_denied");
    }),
);

it.effect("grants no reviewer verifyCmd authority from a display-only Reviewer title", () =>
  Effect.gen(function* () {
    const access = yield* verificationAccess("Look around.", { title: "Reviewer" });
    expect(access).toEqual({ isIndependentReviewer: false, hasFullAccess: true });
  }),
);

it.effect("lets a restricted legacy plain task with an immutable Reviewer task title verify", () =>
  Effect.gen(function* () {
    const access = yield* verificationAccess("Look around.", {
      taskTitle: "Reviewer: Check the queue",
      limits: approvalRequired,
    });
    expect(access).toEqual({ isIndependentReviewer: true, hasFullAccess: false });
  }),
);

it.effect.each([
  ["Researcher header", "Researcher: Look at the queue.", "Reviewer: Check the queue"],
  ["Architect header", "Team Architect (read-only). Look around.", "Test Engineer"],
] as const)(
  "keeps a %s delegate out of verification under a reviewer thread title",
  ([_kind, prompt, title]) =>
    Effect.gen(function* () {
      const error = yield* verificationAccess(prompt, { title }).pipe(Effect.flip);
      expect(error.code).toBe("capability_denied");
    }),
);
