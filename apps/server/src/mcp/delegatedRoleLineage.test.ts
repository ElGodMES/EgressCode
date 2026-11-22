import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  ThreadId,
} from "@egresscode/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resolveCallerDelegatedRole } from "./delegatedRoleLineage.ts";
import { taskPrompt } from "./delegatedTaskModes.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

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
