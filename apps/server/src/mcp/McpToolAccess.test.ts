import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  type OrchestratorMcpTaskRole,
  type OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@egresscode/contracts";
import { MCP_TOOL_EXPOSURE_HEADER } from "@egresscode/provider-core/server/mcpSession";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerConfig from "../config.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ReviewVerificationService from "../review/ReviewVerificationService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SurfaceViewService } from "../surface/SurfaceViewService.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import {
  resolveCallerDelegatedRole,
  resolveDelegatedToolAccessRoles,
} from "./delegatedRoleLineage.ts";
import { taskPrompt } from "./delegatedTaskModes.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as ReviewHandlers from "./toolkits/review/handlers.ts";
import { ReviewToolkit } from "./toolkits/review/tools.ts";
import * as ScratchpadHandlers from "./toolkits/scratchpad/handlers.ts";
import { ScratchpadToolkit } from "./toolkits/scratchpad/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const supervisedThreadId = ThreadId.make("thread:supervised");
const planThreadId = ThreadId.make("thread:plan");
const fullAccessThreadId = ThreadId.make("thread:full-access");
const endedThreadId = ThreadId.make("thread:ended");
const backgroundThreadId = ThreadId.make("thread:background");
const oldProviderThreadId = ThreadId.make("thread:old-provider-background");
const archivedThreadId = ThreadId.make("thread:archived-background");
const unknownOwnerThreadId = ThreadId.make("thread:unknown-background-owner");

const backgroundShell = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) => ({
  ...liveThreadShell(threadId, { activeRunId: null }),
  pendingBackgroundTasks: [
    { taskId: "task:background", kind: "subagent" as const, providerInstanceId },
  ],
});

const shells = new Map([
  [supervisedThreadId, liveThreadShell(supervisedThreadId, { runtimeMode: "approval-required" })],
  [
    planThreadId,
    liveThreadShell(planThreadId, { runtimeMode: "approval-required", interactionMode: "plan" }),
  ],
  [fullAccessThreadId, liveThreadShell(fullAccessThreadId)],
  [endedThreadId, liveThreadShell(endedThreadId, { activeRunId: null })],
  [backgroundThreadId, backgroundShell(backgroundThreadId, ProviderInstanceId.make("codex"))],
  [oldProviderThreadId, backgroundShell(oldProviderThreadId, ProviderInstanceId.make("claude"))],
  [
    archivedThreadId,
    {
      ...backgroundShell(archivedThreadId, ProviderInstanceId.make("codex")),
      archivedAt: liveThreadShell(archivedThreadId).updatedAt,
    },
  ],
  [
    unknownOwnerThreadId,
    {
      ...liveThreadShell(unknownOwnerThreadId, { activeRunId: null }),
      pendingBackgroundTasks: [{ taskId: "task:unknown", kind: "subagent" as const }],
    },
  ],
]);

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const clientCaller = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(
  Tool.make("reads", probe),
  Tool.make("reads_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("acts_as_caller", probe).annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  ),
  Tool.make("writes", probe),
  Tool.make("writes_with_capability", probe),
  Tool.make("writes_threads", {
    ...probe,
    parameters: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  }),
  Tool.make("starts_threads", {
    ...probe,
    parameters: Schema.Struct({
      runtimeMode: Schema.optional(RuntimeMode),
      interactionMode: Schema.optional(ProviderInteractionMode),
    }),
  }),
  Tool.make("writes_environment", probe),
);
const ran = Effect.succeed({ ran: "ran" });
const probeHandlers: McpToolAccess.Handlers<typeof ProbeToolkit.tools> = {
  reads: McpToolAccess.reads(() => ran),
  reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
  acts_as_caller: McpToolAccess.actsAsCaller(() => ran),
  writes: McpToolAccess.writes(() => ran),
  writes_with_capability: McpToolAccess.writesWithCapability(() => ran),
  writes_threads: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    () => ran,
  ),
  starts_threads: McpToolAccess.startsThreads(
    (input) => input,
    (_, modes) => Effect.succeed({ ran: `${modes.runtimeMode}/${modes.interactionMode}` }),
    "stamped",
  ),
  writes_environment: McpToolAccess.writesEnvironment(() => ran),
};
const layerProbeHandlers = McpToolAccess.toLayer(ProbeToolkit, probeHandlers);

const unchecked = () => ran;

// `@ts-expect-error` fails the build if one ever compiles. Never called.
export const refusedAtCompileTime = () => {
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a handler that skips its declaration
    reads: unchecked,
  });
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a declaration's fields copied onto an unchecked handler
    reads: Object.assign(
      unchecked,
      McpToolAccess.reads(() => ran),
    ),
  });
  // @ts-expect-error a declaration built outside McpToolAccess
  McpToolAccess.Declaration.make(unchecked);
  // @ts-expect-error a declaration constructed directly
  new McpToolAccess.Declaration(unchecked); // oxlint-disable-line eslint/no-new -- This type-contract test checks direct construction.
  // @ts-expect-error a handlers layer built outside McpToolAccess
  McpToolAccess.HandlersLayer.make(Layer.empty);
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off
  McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    // @ts-expect-error a handlers layer that skipped `McpToolAccess.toLayer`
    ProbeToolkit.toLayer({
      reads: unchecked,
      reads_as_caller: unchecked,
      acts_as_caller: unchecked,
      writes: unchecked,
      writes_with_capability: unchecked,
      writes_threads: unchecked,
      starts_threads: unchecked,
      writes_environment: unchecked,
    }),
  );
};

const probeServer = (threads: Layer.Layer<ThreadManagement.ThreadManagementService>) =>
  McpHttpServer.toolkitRegistration(ProbeToolkit, layerProbeHandlers).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(threads),
  );

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ ran: Schema.String }), Schema.Struct({ code: Schema.String })]),
  ),
);

const call = (
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((outcome) => ("code" in outcome ? outcome.code : outcome.ran)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const supervised = threadCaller(supervisedThreadId);
const plan = threadCaller(planThreadId);
const fullAccess = threadCaller(fullAccessThreadId);
const ended = threadCaller(endedThreadId);
const background = threadCaller(backgroundThreadId);
const oldProviderBackground = threadCaller(oldProviderThreadId);
const archivedBackground = threadCaller(archivedThreadId);
const unknownOwnerBackground = threadCaller(unknownOwnerThreadId);
const mismatchedProvider = {
  ...background,
  thread: { ...background.thread!, providerInstanceId: ProviderInstanceId.make("claude") },
};
const supervisedClient = clientCaller("approval-required");
const fullAccessClient = clientCaller("full-access");
const readOnlyClient = clientCaller("read-only");
const linkedClient: McpInvocationContext.McpInvocationScope = {
  ...supervisedClient,
  client: { ...supervisedClient.client!, linked: true },
};
// A full-access link's agents can do anything this environment's user can.
const fullAccessLinkedClient: McpInvocationContext.McpInvocationScope = {
  ...fullAccessClient,
  client: { ...fullAccessClient.client!, linked: true },
};
const previewOnly = { ...fullAccess, capabilities: new Set(["preview"] as const) };

it.effect.each([
  ["reads", ended, {}, "ran"],
  ["reads", supervisedClient, {}, "ran"],
  ["reads", readOnlyClient, {}, "ran"],

  ["writes", readOnlyClient, {}, "capability_denied"],
  ["writes_threads", readOnlyClient, { threadId: supervisedThreadId }, "capability_denied"],
  ["starts_threads", readOnlyClient, {}, "capability_denied"],
  ["writes_environment", readOnlyClient, {}, "capability_denied"],

  ["reads_as_caller", ended, {}, "ran"],
  ["acts_as_caller", supervised, {}, "ran"],
  ["acts_as_caller", ended, {}, "parent_not_active"],
  ["acts_as_caller", background, {}, "ran"],
  ["acts_as_caller", oldProviderBackground, {}, "parent_not_active"],
  ["acts_as_caller", mismatchedProvider, {}, "parent_not_active"],
  ["acts_as_caller", archivedBackground, {}, "parent_not_active"],
  ["acts_as_caller", unknownOwnerBackground, {}, "parent_not_active"],

  ["writes", supervised, {}, "ran"],
  ["writes", ended, {}, "parent_not_active"],
  ["writes", background, {}, "ran"],
  ["writes", oldProviderBackground, {}, "parent_not_active"],
  ["writes", supervisedClient, {}, "ran"],
  ["writes", previewOnly, {}, "capability_denied"],
  ["writes_environment", previewOnly, {}, "capability_denied"],

  ["writes_with_capability", previewOnly, {}, "ran"],
  ["writes_with_capability", readOnlyClient, {}, "capability_denied"],
  ["writes_with_capability", ended, {}, "parent_not_active"],
  ["writes", linkedClient, {}, "capability_denied"],
  ["writes_with_capability", linkedClient, {}, "capability_denied"],
  ["writes", fullAccessLinkedClient, {}, "ran"],
  ["writes_with_capability", fullAccessLinkedClient, {}, "ran"],

  ["writes_threads", supervised, {}, "ran"],
  ["writes_threads", supervised, { threadId: planThreadId }, "ran"],
  [
    "writes_threads",
    supervised,
    { threadId: fullAccessThreadId },
    "runtime_mode_escalation_denied",
  ],
  ["writes_threads", plan, { threadId: supervisedThreadId }, "interaction_mode_escalation_denied"],
  ["writes_threads", fullAccess, { threadId: supervisedThreadId }, "ran"],
  ["writes_threads", ended, { threadId: supervisedThreadId }, "parent_not_active"],
  ["writes_threads", supervisedClient, { threadId: supervisedThreadId }, "ran"],
  [
    "writes_threads",
    supervisedClient,
    { threadId: fullAccessThreadId },
    "runtime_mode_escalation_denied",
  ],
  ["writes_threads", supervised, { threadId: "thread:missing" }, "ran"],

  ["starts_threads", supervised, {}, "approval-required/default"],
  ["starts_threads", supervised, { runtimeMode: "full-access" }, "runtime_mode_escalation_denied"],
  ["starts_threads", plan, {}, "approval-required/plan"],
  ["starts_threads", plan, { interactionMode: "default" }, "interaction_mode_escalation_denied"],
  ["starts_threads", fullAccess, { runtimeMode: "auto", interactionMode: "plan" }, "auto/plan"],
  ["starts_threads", ended, {}, "parent_not_active"],
  ["starts_threads", supervisedClient, {}, "approval-required/default"],
  ["starts_threads", supervisedClient, { runtimeMode: "auto" }, "runtime_mode_escalation_denied"],
  ["starts_threads", fullAccessClient, { runtimeMode: "full-access" }, "full-access/default"],

  ["writes_environment", fullAccess, {}, "ran"],
  ["writes_environment", supervised, {}, "capability_denied"],
  ["writes_environment", plan, {}, "capability_denied"],
  ["writes_environment", fullAccessClient, {}, "ran"],
  ["writes_environment", supervisedClient, {}, "capability_denied"],
] as const)("%s from %o with %o: %s", ([tool, scope, args, expected]) =>
  call(tool, scope, args).pipe(
    Effect.map((outcome) => expect(outcome).toBe(expected)),
    Effect.provide(
      probeServer(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
          getThreadRecords: (threadId) =>
            Effect.succeed(idleThreadProjection(liveThreadShell(threadId))),
        }),
      ),
    ),
  ),
);

it("refuses a declaration or handlers layer that only wears another's fields", () => {
  const copiedDeclaration = Object.assign(
    unchecked,
    McpToolAccess.reads(() => ran),
  );
  expect(() =>
    McpToolAccess.toLayer(ProbeToolkit, {
      ...probeHandlers,
      // @ts-expect-error a declaration's fields copied onto an unchecked handler
      reads: copiedDeclaration,
    }),
  ).toThrow(TypeError);
  const copiedLayer = Object.assign(Layer.empty, layerProbeHandlers);
  expect(() => McpToolAccess.HandlersLayer.layer(copiedLayer)).toThrow(TypeError);
});

it.effect("refuses a change when the calling thread cannot be read", () =>
  call("writes", supervised).pipe(
    Effect.map((outcome) => expect(outcome).toBe("capability_denied")),
    Effect.provide(
      probeServer(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.fail(new OrchestratorProjectionError({ threadId, cause: "unreadable" })),
          getThreadRecords: (threadId) =>
            Effect.fail(new OrchestratorProjectionError({ threadId, cause: "unreadable" })),
        }),
      ),
    ),
  ),
);

const box = EnvironmentId.make("environment-box");
const here = EnvironmentId.make("environment");
const plannerThreadId = ThreadId.make("thread:delegated-planner");
const inspectorThreadId = ThreadId.make("thread:delegated-inspector");
const coderThreadId = ThreadId.make("thread:delegated-coder");
const designerThreadId = ThreadId.make("thread:delegated-designer");
const reviewerThreadId = ThreadId.make("thread:delegated-reviewer");
const testEngineerThreadId = ThreadId.make("thread:delegated-test-engineer");

it.each([
  ["inspector", "ec_scratchpad", true],
  ["inspector", "ec_checklist", true],
  ["inspector", "ec_diff", false],
  ["inspector", "ec_verify", false],
  ["inspector", "ec_project_read", false],
  ["inspector", "tool_search", false],
  ["inspector", "delegate_task", false],
  ["inspector", "ec_lesson_add", false],
  ["planner", "tool_search", true],
  ["planner", "delegate_task", true],
  ["planner", "ec_thread_read", true],
  ["planner", "ec_pending_request", true],
  ["planner", "ec_build_hint", true],
  ["planner", "ec_checklist", true],
  ["planner", "ec_scratchpad", true],
  ["planner", "ec_diff", true],
  ["planner", "ec_verify", false],
  ["planner", "ec_lesson_add", false],
  ["planner", "component_workbench", true],
  ["planner", "ec_ws_replace", false],
  ["coder", "ec_ws_replace", true],
  ["coder", "ec_lesson_add", true],
  ["coder", "ec_diff", true],
  ["coder", "ec_verify", true],
  ["reviewer", "tool_search", true],
  ["reviewer", "ec_ws_map", true],
  ["reviewer", "ec_ws_read", true],
  ["reviewer", "ec_diff", true],
  ["reviewer", "ec_verify", true],
  ["reviewer", "ec_verify_diff", true],
  ["reviewer", "ec_build_hint", true],
  ["planner", "ec_thread_search", true],
  ["reviewer", "ec_scratchpad", false],
  ["reviewer", "ec_checklist", true],
  ["reviewer", "ec_lesson_add", false],
  ["reviewer", "ec_lesson_revise", false],
  ["reviewer", "ec_lesson_record_observation", false],
  ["security-reviewer", "ec_lesson_add", false],
  ["security-reviewer", "ec_lesson_revise", false],
  ["security-reviewer", "ec_lesson_record_observation", false],
  ["architect", "ec_lesson_add", false],
  ["architect", "ec_lesson_revise", false],
  ["architect", "ec_lesson_record_observation", false],
  ["researcher", "ec_lesson_add", false],
  ["researcher", "ec_lesson_revise", false],
  ["researcher", "ec_lesson_record_observation", false],
  ["performance-specialist", "ec_lesson_add", false],
  ["performance-specialist", "ec_lesson_revise", false],
  ["performance-specialist", "ec_lesson_record_observation", false],
  ["designer", "ec_lesson_add", false],
  ["designer", "ec_lesson_revise", false],
  ["designer", "ec_lesson_record_observation", false],
  ["designer", "ec_diff", true],
  ["designer", "ec_verify", true],
  ["designer", "component_workbench", true],
  ["reviewer", "ec_thread_read", true],
  ["reviewer", "ec_pending_request", true],
  ["reviewer", "ec_thread_search", false],
  ["reviewer", "pull_request_read", true],
  ["reviewer", "ci_logs", true],
  ["reviewer", "list_issues", true],
  ["reviewer", "ec_preview_list", true],
  ["reviewer", "component_workbench", true],
  ["reviewer", "ec_ws_replace", false],
  ["reviewer", "delegate_task", false],
  ["reviewer", "preview_open", false],
  ["reviewer", "schedule_task", false],
  ["reviewer", "task_status", false],
  ["reviewer", "task_cancel", false],
  ["reviewer", "ec_background_wait", false],
  [undefined, "ec_ws_replace", true],
] as const)("lists %s role's %s tool when allowed", (role, tool, listed) => {
  expect(McpToolAccess.isToolListedForDelegatedRole(role, tool)).toBe(listed);
});

const inspectorTaskId = NodeId.make("task:planner-inspector");
const coderTaskId = NodeId.make("task:planner-coder");
const delegatedChildIds = new Set<ThreadId>([
  plannerThreadId,
  inspectorThreadId,
  coderThreadId,
  designerThreadId,
  reviewerThreadId,
  testEngineerThreadId,
]);
const probeTasks: ReadonlyArray<{
  readonly threadId: ThreadId;
  readonly id?: NodeId;
  readonly childThreadId?: ThreadId;
  readonly role: OrchestratorMcpTaskRole;
}> = [
  { threadId: fullAccessThreadId, childThreadId: inspectorThreadId, role: "inspector" },
  { threadId: fullAccessThreadId, childThreadId: plannerThreadId, role: "planner" },
  { threadId: fullAccessThreadId, childThreadId: coderThreadId, role: "implementation" },
  { threadId: fullAccessThreadId, childThreadId: designerThreadId, role: "design" },
  { threadId: fullAccessThreadId, childThreadId: reviewerThreadId, role: "review" },
  { threadId: fullAccessThreadId, childThreadId: testEngineerThreadId, role: "test" },
  { threadId: plannerThreadId, id: inspectorTaskId, role: "inspector" },
  { threadId: plannerThreadId, id: coderTaskId, role: "implementation" },
];
const specialistDelegates = [
  ["architect", "Architect: Inspect the queue", "general"],
  ["architect", "Architect: Inspect the queue", "review"],
  ["researcher", "Researcher: Inspect the queue", "general"],
  ["researcher", "Researcher: Inspect the queue", "review"],
  ["reviewer", "Reviewer: Inspect the queue", "general"],
  ["security-reviewer", "Security Reviewer: Inspect the queue", "general"],
  ["performance-specialist", "Performance Inspector: Inspect the queue", "review"],
  ["performance-specialist", "Performance Inspector: Inspect the queue", "research"],
  ["performance-specialist", "Performance Inspector: Inspect the queue", "review", "legacy"],
] as const;

const specialistProbeTasks = specialistDelegates.map(([role, title, requestedRole, format]) => ({
  role,
  title,
  requestedRole: format === "legacy" ? "legacy review" : requestedRole,
  local: ThreadId.make(`thread:local-${role}-${requestedRole}-${format ?? "current"}`),
  linked: format === "legacy" ? undefined : ThreadId.make(`thread:linked-${role}-${requestedRole}`),
  prompt: taskPrompt({
    role: requestedRole,
    task: "Look around.",
    ...(format === "legacy" ? {} : { title }),
  }),
}));

// Linked delegates whose role is only in the thread title the parent launched them with.
const titledLinkedDelegates = (
  [
    ["security-reviewer", "Security Reviewer"],
    ["reviewer", "Reviewer"],
    ["architect", "Architect"],
    ["researcher", "Researcher"],
    ["performance-specialist", "Performance Specialist"],
  ] as const
).map(([role, title]) => ({
  role,
  title,
  threadId: ThreadId.make(`thread:titled-linked-${role}`),
  prompt: "Look around the queue and report what you find.",
}));

const nestedRoleProbes = specialistProbeTasks.flatMap(({ role, requestedRole, local, linked }) => {
  if (
    linked === undefined ||
    (role !== "reviewer" && !(role === "performance-specialist" && requestedRole === "review"))
  ) {
    return [];
  }
  const title = role === "reviewer" ? "Performance Inspector: Inspect" : "Reviewer: Inspect";
  return (["local", "linked"] as const).map((surface) => ({
    surface,
    parentRole: role,
    parentThreadId: surface === "local" ? local : linked,
    childThreadId: ThreadId.make(`thread:nested-${surface}-under-${role}`),
    title,
    prompt: taskPrompt({ role: "review", title, task: "Look around." }),
  }));
});

const probeShell = (threadId: ThreadId) => {
  const shell = liveThreadShell(threadId);
  const nested = nestedRoleProbes.find(({ childThreadId }) => childThreadId === threadId);
  const titled = titledLinkedDelegates.find((delegate) => delegate.threadId === threadId);
  if (titled !== undefined) {
    return {
      ...shell,
      title: titled.title,
      delegatedFrom: { threadId: fullAccessThreadId, environmentId: box, title: "Lead" },
    };
  }
  if (nested !== undefined) {
    return {
      ...shell,
      lineage: {
        rootThreadId: nested.surface === "linked" ? nested.parentThreadId : fullAccessThreadId,
        parentThreadId: nested.parentThreadId,
        relationshipToParent: "subagent" as const,
      },
    };
  }
  if (specialistProbeTasks.some(({ linked }) => linked === threadId)) {
    return {
      ...shell,
      delegatedFrom: { threadId: fullAccessThreadId, environmentId: box, title: "Lead" },
    };
  }
  return delegatedChildIds.has(threadId) ||
    specialistProbeTasks.some(({ local }) => local === threadId)
    ? {
        ...shell,
        lineage: {
          rootThreadId: fullAccessThreadId,
          parentThreadId: fullAccessThreadId,
          relationshipToParent: "subagent" as const,
        },
      }
    : (shells.get(threadId) ?? shell);
};
const linkedProbe = {
  ...probe,
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
  }),
};
const LinkedProbeToolkit = Toolkit.make(
  Tool.make("ec_ws_read", linkedProbe),
  Tool.make("ec_ws_replace", linkedProbe),
  Tool.make("ec_scratchpad", {
    ...probe,
    parameters: Schema.Struct({
      action: Schema.optionalKey(Schema.Literals(["read", "append", "write", "clear"])),
    }),
  }),
  Tool.make("ec_checklist", {
    ...probe,
    parameters: Schema.Struct({
      action: Schema.optionalKey(
        Schema.Literals([
          "read",
          "add_item",
          "update_item",
          "remove_item",
          "set",
          "add",
          "update",
          "clear",
        ]),
      ),
    }),
  }),
  Tool.make("ec_build_hint", {
    ...probe,
    parameters: Schema.Struct({
      action: Schema.optionalKey(Schema.Literals(["check", "reserve", "release"])),
    }),
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("component_workbench", {
    ...probe,
    parameters: Schema.Struct({
      kind: Schema.optionalKey(Schema.Literals(["html", "component"])),
      html: Schema.optionalKey(Schema.String),
      path: Schema.optionalKey(Schema.String),
      checkParityPaths: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_diff", {
    ...probe,
    parameters: Schema.Struct({
      root: Schema.optionalKey(Schema.String),
    }),
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_verify_diff", {
    ...probe,
    parameters: Schema.Struct({
      cwd: Schema.optionalKey(Schema.String),
    }),
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_verify", {
    ...probe,
    parameters: Schema.Struct({
      cwd: Schema.optionalKey(Schema.String),
    }),
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("ec_lesson_add", probe),
  Tool.make("ec_lesson_revise", probe),
  Tool.make("ec_lesson_record_observation", probe),
  Tool.make("ec_thread_read", linkedProbe),
  Tool.make("ec_thread_search", linkedProbe),
  Tool.make("ec_pending_request", {
    ...probe,
    parameters: Schema.Struct({
      action: Schema.Literals(["list", "read", "respond"]),
      environmentId: OrchestratorMcpEnvironmentTarget,
      threadId: Schema.optional(ThreadId),
    }),
  }),
  Tool.make("pull_request_read", probe),
  Tool.make("ci_logs", probe),
  Tool.make("ec_preview_list", probe),
  Tool.make("delegate_task", {
    ...probe,
    parameters: Schema.Struct({
      role: Schema.optionalKey(Schema.String),
    }),
  }),
  Tool.make("preview_open", probe),
  Tool.make("schedule_task", probe),
  Tool.make("task_status", {
    ...probe,
    parameters: Schema.Struct({ taskId: NodeId }),
  }),
  Tool.make("task_cancel", {
    ...probe,
    parameters: Schema.Struct({ taskId: NodeId }),
  }),
  Tool.make("ec_background_wait", {
    ...probe,
    parameters: Schema.Struct({ taskIds: Schema.Array(Schema.String) }),
  }),
  Tool.make("reads", linkedProbe),
  Tool.make("writes", linkedProbe),
  Tool.make("writes_with_capability", linkedProbe),
  Tool.make("writes_threads", linkedProbe),
  Tool.make("starts_threads", linkedProbe),
  Tool.make("writes_environment", linkedProbe),
);
/** Runs here, and tells whether `environmentId` reached the handler. */
const ranHere = <P extends object>(params: P) =>
  Effect.succeed({ ran: "environmentId" in params ? "saw environmentId" : "here" });

const delegatedProbeThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
  getThreadShell: (threadId) => Effect.succeed(probeShell(threadId)),
  getThreadRecords: (threadId, _fields, filter) =>
    Effect.succeed({
      ...idleThreadProjection(probeShell(threadId)),
      messages: [
        ...specialistProbeTasks.map(({ linked, prompt }) => ({ threadId: linked, prompt })),
        ...titledLinkedDelegates,
      ]
        .filter(
          (delegate) => filter?.messageRoles?.includes("user") && delegate.threadId === threadId,
        )
        .map(({ prompt }): OrchestrationV2ConversationMessage => ({
          id: MessageId.make("launch"),
          threadId,
          runId: null,
          nodeId: null,
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          text: prompt,
          attachments: [],
          streaming: false,
          createdAt: probeShell(threadId).createdAt,
          updatedAt: probeShell(threadId).updatedAt,
        })),
      subagents: [
        ...probeTasks.map((task) => ({
          ...task,
          prompt: taskPrompt({ role: task.role, task: "Look around." }),
          title: null,
        })),
        ...specialistProbeTasks.map(({ local, prompt, title }) => ({
          threadId: fullAccessThreadId,
          childThreadId: local,
          id: NodeId.make(`task:${local}`),
          prompt,
          title,
        })),
        ...nestedRoleProbes.map(({ parentThreadId, childThreadId, title, prompt }) => ({
          threadId: parentThreadId,
          childThreadId,
          id: NodeId.make(`task:${childThreadId}`),
          title,
          prompt,
        })),
      ].flatMap(({ threadId: owner, childThreadId, id, prompt, title }) =>
        owner === threadId &&
        ((childThreadId !== undefined && filter?.subagentChildThreadIds?.includes(childThreadId)) ||
          (id !== undefined && filter?.subagentIds?.includes(id)))
          ? [
              {
                id,
                threadId: owner,
                childThreadId,
                origin: "app_owned",
                prompt,
                title,
              } as OrchestrationV2Subagent,
            ]
          : [],
      ),
    }),
});

const linkedProbeServer = McpHttpServer.toolkitRegistration(
  LinkedProbeToolkit,
  McpToolAccess.toLayer(LinkedProbeToolkit, {
    ec_ws_read: McpToolAccess.reads(ranHere),
    ec_ws_replace: McpToolAccess.writes(ranHere),
    ec_scratchpad: McpToolAccess.reads(ranHere),
    ec_checklist: McpToolAccess.reads(ranHere),
    ec_build_hint: McpToolAccess.readsAsCaller(ranHere),
    component_workbench: McpToolAccess.readsAsCaller(ranHere),
    ec_diff: McpToolAccess.readsAsCaller(ranHere),
    ec_verify_diff: McpToolAccess.actsAsCaller(ranHere),
    ec_verify: McpToolAccess.actsAsCaller(ranHere),
    ec_lesson_add: McpToolAccess.reads(ranHere),
    ec_lesson_revise: McpToolAccess.reads(ranHere),
    ec_lesson_record_observation: McpToolAccess.reads(ranHere),
    ec_thread_read: McpToolAccess.reads(ranHere),
    ec_thread_search: McpToolAccess.reads(ranHere),
    ec_pending_request: McpToolAccess.reads(ranHere),
    pull_request_read: McpToolAccess.reads(ranHere),
    ci_logs: McpToolAccess.reads(ranHere),
    ec_preview_list: McpToolAccess.reads(ranHere),
    delegate_task: McpToolAccess.reads(ranHere),
    preview_open: McpToolAccess.reads(ranHere),
    schedule_task: McpToolAccess.reads(ranHere),
    task_status: McpToolAccess.reads(ranHere),
    task_cancel: McpToolAccess.reads(ranHere),
    ec_background_wait: McpToolAccess.reads(ranHere),
    reads: McpToolAccess.reads(ranHere),
    writes: McpToolAccess.writes(ranHere),
    writes_with_capability: McpToolAccess.writesWithCapability(ranHere),
    writes_threads: McpToolAccess.writesThreads((input) => [input.threadId], ranHere),
    starts_threads: McpToolAccess.startsThreads((input) => input, ranHere, "stamped"),
    writes_environment: McpToolAccess.writesEnvironment(ranHere),
  }),
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(delegatedProbeThreads),
  // Stands in for the linked environment, answering with where the call went.
  Layer.provide(
    Layer.mock(PeerForwarding.PeerForwarding)({
      call: (_scope, tool, environmentId) =>
        Effect.succeed({ ran: `${tool.name} in ${environmentId}` } as never),
    }),
  ),
);

it.effect.each([
  ["ec_ws_read", inspectorThreadId, {}, "here"],
  ["ec_ws_read", inspectorThreadId, { environmentId: box }, "ec_ws_read in environment-box"],
  ["ec_ws_replace", inspectorThreadId, {}, "capability_denied"],
  ["ec_ws_replace", plannerThreadId, { environmentId: box }, "capability_denied"],
  ["ec_scratchpad", inspectorThreadId, { action: "read" }, "here"],
  ["ec_scratchpad", inspectorThreadId, { action: "append" }, "capability_denied"],
  ["ec_scratchpad", plannerThreadId, { action: "read" }, "here"],
  ["ec_scratchpad", plannerThreadId, { action: "append" }, "here"],
  ["ec_scratchpad", plannerThreadId, { action: "write" }, "capability_denied"],
  ["ec_scratchpad", plannerThreadId, { action: "clear" }, "capability_denied"],
  ["ec_checklist", inspectorThreadId, { action: "read" }, "here"],
  ["ec_checklist", inspectorThreadId, { action: "add_item" }, "capability_denied"],
  ["ec_checklist", inspectorThreadId, { action: "clear" }, "capability_denied"],
  ["ec_checklist", plannerThreadId, { action: "read" }, "here"],
  ["ec_checklist", plannerThreadId, { action: "update_item" }, "here"],
  ["ec_checklist", plannerThreadId, { action: "clear" }, "here"],
  ["ec_checklist", coderThreadId, { action: "set" }, "here"],
  ["ec_build_hint", plannerThreadId, {}, "here"],
  ["ec_build_hint", plannerThreadId, { action: "check" }, "here"],
  ["ec_build_hint", plannerThreadId, { action: "reserve" }, "capability_denied"],
  ["ec_build_hint", plannerThreadId, { action: "release" }, "capability_denied"],
  ["ec_build_hint", inspectorThreadId, { action: "check" }, "capability_denied"],
  ["ec_build_hint", coderThreadId, { action: "reserve" }, "here"],
  ["component_workbench", plannerThreadId, { kind: "html", html: "<p>ok</p>" }, "here"],
  [
    "component_workbench",
    plannerThreadId,
    { kind: "html", path: "mockup.html" },
    "capability_denied",
  ],
  [
    "component_workbench",
    plannerThreadId,
    { kind: "html", html: "<p>ok</p>", checkParityPaths: ["a.ts"] },
    "capability_denied",
  ],
  [
    "component_workbench",
    plannerThreadId,
    { kind: "component", path: "Button.tsx" },
    "capability_denied",
  ],
  [
    "component_workbench",
    inspectorThreadId,
    { kind: "html", html: "<p>ok</p>" },
    "capability_denied",
  ],
  ["component_workbench", designerThreadId, { kind: "component", path: "Button.tsx" }, "here"],
  ["component_workbench", coderThreadId, { kind: "component", path: "Button.tsx" }, "here"],
  ["ec_diff", inspectorThreadId, {}, "here"],
  ["ec_diff", plannerThreadId, {}, "here"],
  ["ec_diff", coderThreadId, {}, "here"],
  ["ec_diff", designerThreadId, {}, "here"],
  ["ec_diff", reviewerThreadId, {}, "here"],
  ["ec_diff", fullAccessThreadId, {}, "here"],
  ["ec_verify_diff", inspectorThreadId, {}, "capability_denied"],
  ["ec_verify_diff", plannerThreadId, {}, "capability_denied"],
  ["ec_verify_diff", coderThreadId, {}, "here"],
  ["ec_verify_diff", designerThreadId, {}, "here"],
  ["ec_verify_diff", reviewerThreadId, {}, "here"],
  ["ec_verify_diff", fullAccessThreadId, {}, "here"],
  ["ec_verify", inspectorThreadId, {}, "capability_denied"],
  ["ec_verify", plannerThreadId, {}, "capability_denied"],
  ["ec_verify", coderThreadId, {}, "here"],
  ["ec_verify", designerThreadId, {}, "here"],
  ["ec_verify", reviewerThreadId, {}, "here"],
  ["ec_verify", fullAccessThreadId, {}, "here"],
  ["task_status", plannerThreadId, { taskId: inspectorTaskId }, "here"],
  ["task_status", plannerThreadId, { taskId: coderTaskId }, "capability_denied"],
  ["task_status", plannerThreadId, { taskId: "task:another-thread" }, "capability_denied"],
  ["task_status", inspectorThreadId, { taskId: inspectorTaskId }, "capability_denied"],
  ["ec_background_wait", plannerThreadId, { taskIds: [inspectorTaskId] }, "here"],
  [
    "ec_background_wait",
    plannerThreadId,
    { taskIds: [inspectorTaskId, coderTaskId] },
    "capability_denied",
  ],
  ["ec_ws_read", reviewerThreadId, {}, "here"],
  ["ec_ws_replace", reviewerThreadId, {}, "capability_denied"],
  ["ec_ws_replace", reviewerThreadId, { environmentId: box }, "capability_denied"],
  ["ec_lesson_add", reviewerThreadId, {}, "capability_denied"],
  ["ec_lesson_add", designerThreadId, {}, "capability_denied"],
  ["ec_lesson_add", plannerThreadId, {}, "capability_denied"],
  ["ec_lesson_add", inspectorThreadId, {}, "capability_denied"],
  ["ec_lesson_add", coderThreadId, {}, "here"],
  ["ec_lesson_revise", reviewerThreadId, {}, "capability_denied"],
  ["ec_lesson_revise", designerThreadId, {}, "capability_denied"],
  ["ec_lesson_revise", plannerThreadId, {}, "capability_denied"],
  ["ec_lesson_revise", inspectorThreadId, {}, "capability_denied"],
  ["ec_lesson_revise", coderThreadId, {}, "here"],
  ["ec_lesson_record_observation", reviewerThreadId, {}, "capability_denied"],
  ["ec_lesson_record_observation", designerThreadId, {}, "capability_denied"],
  ["ec_lesson_record_observation", plannerThreadId, {}, "capability_denied"],
  ["ec_lesson_record_observation", inspectorThreadId, {}, "capability_denied"],
  ["ec_lesson_record_observation", coderThreadId, {}, "here"],
  ["ec_thread_read", reviewerThreadId, {}, "here"],
  ["ec_thread_read", reviewerThreadId, { environmentId: box }, "capability_denied"],
  ["ec_thread_search", reviewerThreadId, { environmentId: box }, "capability_denied"],
  ["ec_thread_read", coderThreadId, { environmentId: box }, "ec_thread_read in environment-box"],
  [
    "ec_thread_search",
    coderThreadId,
    { environmentId: box },
    "ec_thread_search in environment-box",
  ],
  ["ec_pending_request", plannerThreadId, { action: "list" }, "here"],
  ["ec_pending_request", plannerThreadId, { action: "read" }, "here"],
  ["ec_pending_request", plannerThreadId, { action: "respond" }, "capability_denied"],
  [
    "ec_pending_request",
    plannerThreadId,
    { action: "respond", threadId: plannerThreadId },
    "capability_denied",
  ],
  ["ec_pending_request", reviewerThreadId, { action: "list" }, "here"],
  ["ec_pending_request", reviewerThreadId, { action: "read", threadId: reviewerThreadId }, "here"],
  ["ec_pending_request", reviewerThreadId, { action: "respond" }, "capability_denied"],
  [
    "ec_pending_request",
    reviewerThreadId,
    { action: "list", threadId: coderThreadId },
    "capability_denied",
  ],
  [
    "ec_pending_request",
    reviewerThreadId,
    { action: "read", threadId: coderThreadId },
    "capability_denied",
  ],
  [
    "ec_pending_request",
    reviewerThreadId,
    { action: "list", environmentId: box },
    "capability_denied",
  ],
  ["ec_pending_request", inspectorThreadId, { action: "list" }, "capability_denied"],
  ["ec_pending_request", testEngineerThreadId, { action: "respond" }, "here"],
  [
    "ec_pending_request",
    testEngineerThreadId,
    { action: "list", threadId: testEngineerThreadId },
    "here",
  ],
  [
    "ec_pending_request",
    testEngineerThreadId,
    { action: "list", threadId: coderThreadId },
    "capability_denied",
  ],
  [
    "ec_pending_request",
    testEngineerThreadId,
    { action: "read", threadId: coderThreadId },
    "capability_denied",
  ],
  [
    "ec_pending_request",
    testEngineerThreadId,
    { action: "respond", threadId: fullAccessThreadId },
    "capability_denied",
  ],
  [
    "ec_pending_request",
    testEngineerThreadId,
    { action: "list", environmentId: box },
    "capability_denied",
  ],
  ["ec_ws_replace", testEngineerThreadId, {}, "here"],
  ["ec_pending_request", coderThreadId, { action: "respond" }, "here"],
  [
    "ec_pending_request",
    coderThreadId,
    { action: "list", environmentId: box },
    "ec_pending_request in environment-box",
  ],
  ["pull_request_read", reviewerThreadId, {}, "here"],
  ["ci_logs", reviewerThreadId, {}, "here"],
  ["ec_preview_list", reviewerThreadId, {}, "here"],
  ["ec_build_hint", reviewerThreadId, {}, "here"],
  ["ec_build_hint", reviewerThreadId, { action: "check" }, "here"],
  ["ec_build_hint", reviewerThreadId, { action: "reserve" }, "capability_denied"],
  ["ec_build_hint", reviewerThreadId, { action: "release" }, "capability_denied"],
  ["ec_scratchpad", reviewerThreadId, {}, "capability_denied"],
  ["ec_scratchpad", reviewerThreadId, { action: "read" }, "capability_denied"],
  ["ec_scratchpad", reviewerThreadId, { action: "append" }, "capability_denied"],
  ["ec_scratchpad", reviewerThreadId, { action: "write" }, "capability_denied"],
  ["ec_scratchpad", reviewerThreadId, { action: "clear" }, "capability_denied"],
  ["ec_checklist", reviewerThreadId, {}, "here"],
  ["ec_checklist", reviewerThreadId, { action: "read" }, "here"],
  ["ec_checklist", reviewerThreadId, { action: "set" }, "capability_denied"],
  ["ec_checklist", reviewerThreadId, { action: "add_item" }, "capability_denied"],
  ["ec_checklist", reviewerThreadId, { action: "update_item" }, "capability_denied"],
  ["ec_checklist", reviewerThreadId, { action: "remove_item" }, "capability_denied"],
  ["ec_checklist", reviewerThreadId, { action: "add" }, "capability_denied"],
  ["ec_checklist", reviewerThreadId, { action: "update" }, "capability_denied"],
  ["ec_checklist", reviewerThreadId, { action: "clear" }, "capability_denied"],
  ["component_workbench", reviewerThreadId, { kind: "html", html: "<p>ok</p>" }, "here"],
  ["component_workbench", reviewerThreadId, {}, "capability_denied"],
  [
    "component_workbench",
    reviewerThreadId,
    { kind: "html", path: "mockup.html" },
    "capability_denied",
  ],
  [
    "component_workbench",
    reviewerThreadId,
    { kind: "html", html: "<p>ok</p>", checkParityPaths: ["a.ts"] },
    "capability_denied",
  ],
  [
    "component_workbench",
    reviewerThreadId,
    { kind: "component", path: "Button.tsx" },
    "capability_denied",
  ],
  ["delegate_task", reviewerThreadId, { role: "inspector" }, "capability_denied"],
  ["ec_thread_search", reviewerThreadId, {}, "capability_denied"],
  ["ec_thread_search", plannerThreadId, {}, "here"],
  ["preview_open", reviewerThreadId, {}, "capability_denied"],
  ["schedule_task", reviewerThreadId, {}, "capability_denied"],
  ["task_status", reviewerThreadId, { taskId: inspectorTaskId }, "capability_denied"],
  ["task_cancel", reviewerThreadId, { taskId: inspectorTaskId }, "capability_denied"],
  ["ec_background_wait", reviewerThreadId, { taskIds: [inspectorTaskId] }, "capability_denied"],
] as const)("applies role access to %s from %s with %j", ([tool, threadId, params, expected]) =>
  Effect.gen(function* () {
    expect(yield* call(tool, threadCaller(threadId), params)).toBe(expected);
  }).pipe(Effect.provide(linkedProbeServer)),
);

it.effect.each(
  specialistProbeTasks.flatMap(({ role, requestedRole, local, linked }) => [
    { role, requestedRole, surface: "local", threadId: local },
    ...(linked === undefined ? [] : [{ role, requestedRole, surface: "linked", threadId: linked }]),
  ]),
)(
  "keeps $surface $role delegates read-only when requested as $requestedRole",
  ({ role, threadId }) =>
    Effect.gen(function* () {
      const scope = threadCaller(threadId);
      const threads = yield* ThreadManagement.ThreadManagementService;
      const isReviewer = role === "reviewer" || role === "security-reviewer";
      expect(yield* resolveCallerDelegatedRole(scope, threads)).toBe(
        isReviewer ? "reviewer" : "inspector",
      );
      const verification = isReviewer ? "here" : "capability_denied";
      expect([
        yield* call("ec_verify", scope, {}),
        yield* call("ec_verify_diff", scope, {}),
      ]).toEqual([verification, verification]);
      expect(yield* call("ec_ws_replace", scope, {})).toBe("capability_denied");
      expect(yield* call("ec_lesson_add", scope, {})).toBe("capability_denied");
      expect(yield* call("ec_lesson_revise", scope, {})).toBe("capability_denied");
      expect(yield* call("ec_lesson_record_observation", scope, {})).toBe("capability_denied");
      expect(yield* call("ec_checklist", scope, { action: "update_item" })).toBe(
        "capability_denied",
      );
      expect(yield* call("ec_scratchpad", scope, { action: "append" })).toBe("capability_denied");
      expect(yield* call("ec_ws_read", scope, {})).toBe("here");
      expect(yield* call("ec_checklist", scope, { action: "read" })).toBe("here");
    }).pipe(Effect.provide(linkedProbeServer)),
);

it.effect.each(titledLinkedDelegates)(
  "keeps a linked $role delegate named only by its title read-only",
  ({ role, threadId }) =>
    Effect.gen(function* () {
      const scope = threadCaller(threadId);
      const threads = yield* ThreadManagement.ThreadManagementService;
      expect(yield* resolveDelegatedToolAccessRoles(scope, threads)).toEqual([role]);
      const isReviewer = role === "reviewer" || role === "security-reviewer";
      expect(yield* resolveCallerDelegatedRole(scope, threads)).toBe(
        isReviewer ? "reviewer" : "inspector",
      );
      expect({
        replace: yield* call("ec_ws_replace", scope, {}),
        lesson: yield* call("ec_lesson_add", scope, {}),
        checklist: yield* call("ec_checklist", scope, { action: "update_item" }),
        respond: yield* call("ec_pending_request", scope, { action: "respond" }),
        read: yield* call("ec_ws_read", scope, {}),
      }).toEqual({
        replace: "capability_denied",
        lesson: "capability_denied",
        checklist: "capability_denied",
        respond: "capability_denied",
        read: "here",
      });
    }).pipe(Effect.provide(linkedProbeServer)),
);

it.effect("fails ec_thread_read closed when a reviewer's lineage becomes unreadable", () =>
  Effect.gen(function* () {
    const leadThreadId = ThreadId.make("thread:read-lead");
    const reviewerChildId = ThreadId.make("thread:read-reviewer");
    const shellOf = (threadId: ThreadId) =>
      threadId === reviewerChildId
        ? {
            ...liveThreadShell(threadId),
            lineage: {
              rootThreadId: leadThreadId,
              parentThreadId: leadThreadId,
              relationshipToParent: "subagent" as const,
            },
          }
        : liveThreadShell(threadId);
    let lineageReadable = true;
    const reachedService = new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "reached the service",
    });
    const server = McpHttpServer.toolkitRegistration(
      OrchestratorToolkit,
      OrchestratorHandlers.layer,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) => Effect.succeed(shellOf(threadId)),
            getThreadRecords: (threadId, _fields, filter) =>
              lineageReadable
                ? Effect.succeed({
                    ...idleThreadProjection(shellOf(threadId)),
                    subagents:
                      threadId === leadThreadId &&
                      filter?.subagentChildThreadIds?.includes(reviewerChildId) === true
                        ? [
                            {
                              id: NodeId.make("task:read-reviewer"),
                              threadId: leadThreadId,
                              childThreadId: reviewerChildId,
                              origin: "app_owned",
                              prompt: taskPrompt({ role: "review", task: "Review the diff." }),
                              title: null,
                            } as OrchestrationV2Subagent,
                          ]
                        : [],
                  })
                : Effect.fail(
                    new OrchestratorProjectionError({ threadId, cause: "transient read failure" }),
                  ),
          }),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
            readThread: () => Effect.fail(reachedService),
          }),
          Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          Layer.mock(PeerForwarding.PeerForwarding)({}),
          Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
          Layer.mock(PeerLinks.PeerLinks)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    const scope = threadCaller(reviewerChildId);
    const outcome = (threadId: ThreadId) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((mcp) => mcp.callTool({ name: "ec_thread_read", arguments: { threadId } })),
        Effect.map(
          ({ content }) =>
            (
              JSON.parse(
                content.map((part) => (part.type === "text" ? part.text : "")).join(""),
              ) as { readonly code?: string }
            ).code,
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    yield* Effect.gen(function* () {
      // The first call caches the reviewer's tool access for this session.
      expect(yield* outcome(reviewerChildId)).toBe("orchestration_error");
      lineageReadable = false;
      expect(yield* outcome(fullAccessThreadId)).toBe("capability_denied");
    }).pipe(Effect.provide(server));
  }),
);

it.effect.each(nestedRoleProbes)(
  "intersects nested delegated tool access under a $surface $parentRole",
  ({ childThreadId }) =>
    Effect.gen(function* () {
      const scope = threadCaller(childThreadId);
      expect({
        verify: yield* call("ec_verify", scope, {}),
        verifyDiff: yield* call("ec_verify_diff", scope, {}),
        scratchpad: yield* call("ec_scratchpad", scope, { action: "read" }),
        read: yield* call("ec_ws_read", scope, {}),
      }).toEqual({
        verify: "capability_denied",
        verifyDiff: "capability_denied",
        scratchpad: "capability_denied",
        read: "here",
      });
    }).pipe(Effect.provide(linkedProbeServer)),
);

const delegatedPreviewServices = Layer.mergeAll(
  PreviewAutomationBroker.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "ec-delegated-preview-" }),
);

const delegatedPreviewServer = McpHttpServer.layerPreviewToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(delegatedProbeThreads),
  Layer.provide(delegatedPreviewServices),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const previewReadCalls = [
  ["preview_status", {}, "status"],
  ["preview_snapshot", {}, "snapshot"],
  ["preview_wait_for", { text: "Ready" }, "waitFor"],
] as const;

it.effect.each(previewReadCalls)(
  "routes delegated inspection through the real %s handler",
  ([name, args, operation]) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      for (const threadId of [
        coderThreadId,
        reviewerThreadId,
        inspectorThreadId,
        plannerThreadId,
      ]) {
        const scope = { ...threadCaller(threadId), capabilities: new Set(["preview"] as const) };
        const result = yield* server
          .callTool({ name, arguments: args })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content), threadId).toContain(
          threadId === coderThreadId || threadId === reviewerThreadId
            ? `No preview automation host is available for ${operation}`
            : `role cannot use ${name} with these parameters`,
        );
      }
    }).pipe(
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
      Effect.provide(delegatedPreviewServer),
    ),
);

it.live("enforces delegated discovery and direct access to preview and shared surface reads", () =>
  Effect.gen(function* () {
    const surfaceNames = ["surface_status", "terminal_read"];
    const deniedSurfaceThreads = [
      reviewerThreadId,
      ...specialistProbeTasks
        .filter(({ role }) => role === "security-reviewer" || role === "architect")
        .map(({ local }) => local),
      inspectorThreadId,
      plannerThreadId,
    ];
    const outsideId = ThreadId.make("outside-mcp-client");
    const linkedId = ThreadId.make("linked-mcp-client");
    const noCapabilityId = ThreadId.make("thread-without-orchestration");
    const serverLayer = McpHttpServer.layerMcpTransport(
      Layer.mergeAll(
        McpHttpServer.layerPreviewToolkit,
        McpHttpServer.layerSurfaceToolkit,
        McpHttpServer.layerToolSearch,
      ),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(SurfaceViewService)({
            isThreadEligible: () => Effect.succeed(true),
            readStatus: () => Effect.succeed({ state: "closed" }),
            resolveTerminalGrant: () => Effect.undefined,
          }),
          Layer.mock(TerminalManager)({}),
        ),
      ),
      Layer.provide(delegatedPreviewServices),
      Layer.provide(delegatedProbeThreads),
      Layer.provide(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
      Layer.provide(
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolve: (token) => {
            if (token === noCapabilityId) {
              return Effect.succeed({ ...threadCaller(noCapabilityId), capabilities: new Set() });
            }
            if (token === "coder-peer-session") {
              return Effect.succeed({
                ...threadCaller(coderThreadId),
                thread: {
                  ...threadCaller(coderThreadId).thread,
                  providerSessionId: "provider:coder-peer-session",
                },
                capabilities: new Set(["orchestration", "preview"] as const),
              });
            }
            const threadId = [fullAccessThreadId, coderThreadId, ...deniedSurfaceThreads].find(
              (id) => id === token,
            );
            return Effect.succeed(
              threadId === undefined
                ? undefined
                : {
                    ...threadCaller(threadId),
                    capabilities: new Set(["orchestration", "preview"] as const),
                  },
            );
          },
        }),
      ),
      Layer.provide(
        Layer.succeed(McpHttpServer.McpClientAuthenticator, {
          authenticate: (request) => {
            const token = request.headers.authorization;
            const outside = clientCaller("read-only");
            if (token === `Bearer ${outsideId}`) return Effect.succeed(outside);
            if (token === `Bearer ${linkedId}` && outside.client !== undefined) {
              return Effect.succeed({ ...outside, client: { ...outside.client, linked: true } });
            }
            return Effect.undefined;
          },
        }),
      ),
    );
    yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.build,
    );
    const httpClient = yield* HttpClient.HttpClient;
    const session = Effect.fnUntraced(function* (token: string, deferred: boolean) {
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...(deferred ? { [MCP_TOOL_EXPOSURE_HEADER]: "deferred" } : {}),
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.jsonUnsafe({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: mcpClient.initializePayload,
        }),
      });
      const sessionId = initialize.headers["mcp-session-id"];
      if (sessionId === undefined) throw new Error("MCP initialize did not return a session ID");
      const rpc = (method: string, params: object) =>
        httpClient
          .post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": sessionId,
              "mcp-protocol-version": mcpClient.protocolVersion,
            },
            body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 2, method, params }),
          })
          .pipe(
            Effect.flatMap((response) => response.text),
            Effect.map((body) =>
              body
                .split("\n")
                .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                .find((message) => message.id === 2),
            ),
          );
      return {
        list: rpc("tools/list", {}).pipe(
          Effect.map((message) => {
            const response = message as { result: { tools: ReadonlyArray<{ name: string }> } };
            return response.result.tools.map(({ name }) => name).sort();
          }),
        ),
        call: (name: string, args: object) => rpc("tools/call", { name, arguments: args }),
      };
    });

    const browserNames = (names: ReadonlyArray<string>) =>
      names.filter((name) => name.startsWith("preview_"));
    const reads = previewReadCalls.map(([name]) => name).sort();
    const headerless = yield* session(coderThreadId, false);
    expect(yield* headerless.list).toEqual(["tool_search"]);
    const deferred = yield* session(coderThreadId, true);
    expect(yield* deferred.list).toEqual(["tool_search"]);
    const coderPeer = yield* session("coder-peer-session", false);
    expect(yield* coderPeer.list).toEqual(["tool_search"]);

    const search = yield* headerless.call("tool_search", { query: reads.join(" ") });
    expect(search).toMatchObject({
      result: {
        structuredContent: {
          tools: expect.arrayContaining(reads.map((name) => expect.objectContaining({ name }))),
        },
      },
    });
    expect(yield* headerless.list).toEqual(expect.arrayContaining(reads));
    expect(yield* deferred.list).toEqual(expect.arrayContaining(reads));
    expect(yield* coderPeer.list).toEqual(["tool_search"]);

    for (const threadId of [fullAccessThreadId, coderThreadId]) {
      const allowed = yield* session(threadId, true);
      if (threadId === fullAccessThreadId) {
        expect((yield* allowed.list).filter((name) => surfaceNames.includes(name))).toEqual([]);
      }
      expect(yield* allowed.call("tool_search", { query: surfaceNames.join(" ") })).toMatchObject({
        result: {
          structuredContent: {
            tools: expect.arrayContaining(
              surfaceNames.map((name) => expect.objectContaining({ name })),
            ),
          },
        },
      });
      expect(yield* allowed.list).toEqual(expect.arrayContaining(surfaceNames));
      expect(yield* allowed.call("surface_status", {})).toMatchObject({
        result: { structuredContent: { state: "closed" } },
      });
      expect(yield* allowed.call("terminal_read", {})).toMatchObject({
        result: { structuredContent: { state: "unavailable" } },
      });
    }

    for (const isDeferred of [false, true]) {
      for (const threadId of [...deniedSurfaceThreads, outsideId, linkedId, noCapabilityId]) {
        const denied = yield* session(threadId, isDeferred);
        const deniedSearch = yield* denied.call("tool_search", { query: surfaceNames.join(" ") });
        for (const name of surfaceNames) {
          expect(JSON.stringify(deniedSearch), threadId).not.toContain(name);
          expect(yield* denied.list, threadId).not.toContain(name);
          const direct = yield* denied.call(name, {});
          if (threadId === outsideId || threadId === linkedId) {
            expect(direct, name).toHaveProperty("error");
          } else if (threadId === noCapabilityId) {
            expect(direct, name).toMatchObject({
              result: { structuredContent: { state: "unavailable" } },
            });
          } else {
            expect(direct, name).toMatchObject({ result: { isError: true } });
          }
        }
      }
    }

    for (const isDeferred of [false, true]) {
      const reviewer = yield* session(reviewerThreadId, isDeferred);
      const listed = yield* reviewer.list;
      expect(browserNames(listed)).toEqual(reads);
      expect(listed).toContain("tool_search");
    }
    for (const [name, args, operation] of previewReadCalls) {
      const result = yield* deferred.call(name, args);
      expect(result).toMatchObject({
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: expect.stringContaining(
                `No preview automation host is available for ${operation}`,
              ),
            },
          ],
        },
      });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer)),
  ),
);

it.effect.each([
  ["preview_open", {}],
  ["preview_navigate", { url: "https://example.test" }],
  ["preview_resize", { mode: "fill" }],
  ["preview_act", { action: "click", locator: "aria-ref=e1" }],
  ["preview_evaluate", { expression: "document.title" }],
  ["preview_recording_start", {}],
  ["preview_recording_stop", {}],
  ["preview_snapshot", { save: true }],
] as const)("denies delegated reviewer browser mutations through %s", ([name, args]) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const scope = {
      ...threadCaller(reviewerThreadId),
      capabilities: new Set(["preview"] as const),
    };
    const result = yield* server
      .callTool({ name, arguments: args })
      .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      `The delegated reviewer role cannot use ${name} with these parameters.`,
    );
  }).pipe(
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
    Effect.provide(delegatedPreviewServer),
  ),
);

it.effect("maintains list/call parity for delegated reviewer tools", () =>
  Effect.gen(function* () {
    const sampleParams: Readonly<Record<string, Record<string, unknown>>> = {
      component_workbench: { kind: "html", html: "<p>ok</p>" },
      ec_build_hint: { action: "check" },
      ec_checklist: { action: "read" },
      ec_scratchpad: { action: "read" },
      ec_pending_request: { action: "list" },
      task_status: { taskId: inspectorTaskId },
      task_cancel: { taskId: inspectorTaskId },
      ec_background_wait: { taskIds: [inspectorTaskId] },
    };
    for (const tool of Object.keys(LinkedProbeToolkit.tools)) {
      const listed = McpToolAccess.isToolListedForDelegatedRole("reviewer", tool);
      const outcome = yield* call(tool, threadCaller(reviewerThreadId), sampleParams[tool] ?? {});
      expect(outcome, `reviewer parity for ${tool} (listed=${String(listed)})`).toBe(
        listed ? "here" : "capability_denied",
      );
    }
  }).pipe(Effect.provide(linkedProbeServer)),
);

it.effect.each([
  ["reads", supervised, { environmentId: box }, "reads in environment-box"],
  ["reads", supervised, { environmentId: here }, "here"],
  ["reads", supervised, {}, "here"],

  // The caller is checked here before anything goes.
  ["writes", readOnlyClient, { environmentId: box }, "capability_denied"],
  ["writes", ended, { environmentId: box }, "parent_not_active"],
  ["ec_verify_diff", ended, {}, "parent_not_active"],
  ["ec_verify", ended, {}, "parent_not_active"],
  ["writes", supervised, { environmentId: box }, "writes in environment-box"],
  ["writes_with_capability", readOnlyClient, { environmentId: box }, "capability_denied"],
  [
    "starts_threads",
    plan,
    { environmentId: box, interactionMode: "default" },
    "interaction_mode_escalation_denied",
  ],
  ["starts_threads", plan, { environmentId: box }, "starts_threads in environment-box"],
  ["writes_environment", supervised, { environmentId: box }, "capability_denied"],
  [
    "writes_environment",
    fullAccess,
    { environmentId: box },
    "writes_environment in environment-box",
  ],
  ["writes_environment", fullAccess, { environmentId: here }, "here"],

  // A thread id names a thread where the call runs, and is checked there.
  [
    "writes_threads",
    supervised,
    { environmentId: box, threadId: fullAccessThreadId },
    "writes_threads in environment-box",
  ],
  [
    "writes_threads",
    supervised,
    { environmentId: here, threadId: fullAccessThreadId },
    "runtime_mode_escalation_denied",
  ],
] as const)("a linked %s from %o with %o: %s", ([tool, scope, args, expected]) =>
  call(tool, scope, args).pipe(
    Effect.map((outcome) => expect(outcome).toBe(expected)),
    Effect.provide(linkedProbeServer),
  ),
);

it.effect("refuses a linked environment to a tool that acts as its calling thread", () =>
  Effect.gen(function* () {
    const CallerToolkit = Toolkit.make(
      Tool.make("acts_as_caller", linkedProbe).annotate(
        McpSchema.EnabledWhen,
        McpInvocationContext.hiddenFromOutsideClients,
      ),
    );
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(CallerToolkit, {
          acts_as_caller: McpToolAccess.actsAsCaller(ranHere),
        }),
      ),
    ).pipe(Effect.scoped, Effect.exit);
    expect(Exit.isFailure(built) && Cause.hasDies(built.cause)).toBe(true);
  }),
);

// Discovery hides these tools. The handler must refuse on its own if that ever changes.
it.effect.each(["reads_as_caller", "acts_as_caller"] as const)(
  "%s refuses an outside client behind discovery",
  (tool) =>
    Effect.gen(function* () {
      const built = yield* ProbeToolkit;
      const { result } = yield* built
        .handle(tool, {})
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
      expect(result).toMatchObject({ code: "thread_credential_required" });
    }).pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerProbeHandlers)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessClient),
      Effect.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
    ),
);

it.effect("refuses to build a thread-bound tool that outside clients would be offered", () =>
  Effect.gen(function* () {
    const CallerToolkit = Toolkit.make(Tool.make("reads_as_caller", probe));
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(
        McpToolAccess.toLayer(CallerToolkit, {
          reads_as_caller: McpToolAccess.readsAsCaller(() => ran),
        }),
      ),
    ).pipe(Effect.scoped, Effect.exit);
    expect(Exit.isFailure(built) && Cause.pretty(built.cause)).toContain(
      "reads_as_caller acts as its calling thread",
    );
  }),
);

it.effect(
  "enforces independentReviewer protocol tools/list and tools/call parity across real handlers",
  () =>
    Effect.gen(function* () {
      const protocolProjectId = ProjectId.make("project-protocol-parity");
      const securityReviewerThreadId = ThreadId.make("thread:delegated-security-reviewer");
      const protocolShell = (threadId: ThreadId) =>
        threadId === securityReviewerThreadId
          ? {
              ...liveThreadShell(threadId),
              projectId: protocolProjectId,
              lineage: {
                rootThreadId: fullAccessThreadId,
                parentThreadId: fullAccessThreadId,
                relationshipToParent: "subagent" as const,
              },
            }
          : {
              ...probeShell(threadId),
              projectId: protocolProjectId,
            };
      const protocolTasks: ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly id?: NodeId;
        readonly childThreadId?: ThreadId;
        readonly prompt: string;
      }> = [
        ...probeTasks.map(({ threadId: owner, childThreadId, id, role }) => ({
          threadId: owner,
          ...(id !== undefined ? { id } : {}),
          ...(childThreadId !== undefined ? { childThreadId } : {}),
          prompt: taskPrompt({ role, task: "Audit the diff." }),
        })),
        {
          threadId: fullAccessThreadId,
          childThreadId: securityReviewerThreadId,
          prompt: "Team Security-Reviewer. Audit the diff for security flaws.",
        },
      ];
      const protocolThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed(protocolShell(threadId)),
        getThreadRecords: (threadId, _fields, filter) =>
          Effect.succeed({
            ...idleThreadProjection(protocolShell(threadId)),
            subagents: protocolTasks.flatMap(({ threadId: owner, childThreadId, id, prompt }) =>
              owner === threadId &&
              ((childThreadId !== undefined &&
                filter?.subagentChildThreadIds?.includes(childThreadId)) ||
                (id !== undefined && filter?.subagentIds?.includes(id)))
                ? [
                    {
                      id,
                      threadId: owner,
                      childThreadId,
                      origin: "app_owned",
                      prompt,
                      title: null,
                    } as OrchestrationV2Subagent,
                  ]
                : [],
            ),
          }),
        getProjectThreadRecords: (input) =>
          Effect.succeed({
            ...idleThreadProjection(protocolShell(input.threadId)),
            subagents: protocolTasks.flatMap(({ threadId: owner, childThreadId, id, prompt }) =>
              owner === input.threadId
                ? [
                    {
                      id,
                      threadId: owner,
                      childThreadId,
                      origin: "app_owned",
                      prompt,
                      title: null,
                    } as OrchestrationV2Subagent,
                  ]
                : [],
            ),
          }),
      });
      const protocolServices = Layer.mergeAll(
        protocolThreads,
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-tool-access-parity-" }),
        ServerSettings.ServerSettingsService.layerTest({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            id === protocolProjectId
              ? Effect.succeedSome({
                  id: protocolProjectId,
                  title: "Protocol Parity Project",
                  workspaceRoot: process.cwd(),
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-11-24T00:00:00.000Z",
                  updatedAt: "2026-11-24T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          verify: () =>
            Effect.succeed({
              passed: true,
              exitCode: 0,
              durationMs: 1,
              command: "vp check",
              counts: { total: 1, passed: 1, failed: 0, skipped: 0, errors: 0, warnings: 0 },
              failures: [],
              truncated: false,
            }),
          verifyDiff: (input) =>
            Effect.succeed({
              runId: input.runId,
              cwd: input.cwd,
              status: "passed" as const,
              startedAt: "2026-11-24T00:00:00.000Z",
              completedAt: "2026-11-24T00:00:01.000Z",
              checks: [],
              diagnostics: [],
              truncated: false,
            }),
        }),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
          readThread: (_scope, input) =>
            Effect.succeed({
              thread: {
                threadId: input.threadId,
                projectId: protocolProjectId,
                title: "Reviewer self thread",
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                status: "running" as const,
                latestRunId: null,
                activeRunId: null,
                providerInstanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
                runtimeMode: "full-access" as const,
                interactionMode: "default" as const,
                linkedPullRequest: null,
                titleRegeneration: null,
                branch: null,
                worktreePath: null,
                parentThreadId: fullAccessThreadId,
                relationshipToParent: "subagent" as const,
                runCount: 0,
                itemCount: 0,
                pendingRequestCount: 0,
                archived: false,
                settled: false,
                settledAt: null,
                snoozed: false,
                snoozedUntil: null,
                createdAt: "2026-11-24T00:00:00.000Z",
                updatedAt: "2026-11-24T00:00:00.000Z",
              },
              recentRuns: [],
              items: [],
              nextPosition: null,
              hasMore: false,
            } satisfies OrchestratorMcpThreadReadResult),
        }),
        Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({
          searchThreads: () => Effect.succeed({ matches: [] }),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      const protocolServerLayer = Layer.mergeAll(
        McpHttpServer.toolkitRegistration(ScratchpadToolkit, ScratchpadHandlers.layer),
        McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer),
        McpHttpServer.toolkitRegistration(ReviewToolkit, ReviewHandlers.layer),
        McpHttpServer.toolkitRegistration(ThreadToolkit, ThreadHandlers.layer),
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(protocolServices),
      );

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const allTools = server.tools.map(({ tool }) => tool);
        const exposure = McpToolExposure.make(
          () => allTools.map(({ name, description }) => ({ name, description: description ?? "" })),
          () => Effect.void,
        );

        const eagerListed = (role: "inspector" | "planner" | "reviewer" | "coder") =>
          new Set(
            allTools
              .filter(
                (tool) =>
                  McpToolAccess.isToolListedForDelegatedRole(role, tool.name) &&
                  McpToolAccess.isToolEagerlyListedForDelegatedRole(role, tool.name),
              )
              .map((tool) => tool.name),
          );
        const deferredListed = (
          sessionId: string,
          role: "inspector" | "planner" | "reviewer" | "coder",
        ) =>
          new Set(
            allTools
              .filter(
                (tool) =>
                  McpToolAccess.isToolListedForDelegatedRole(role, tool.name) &&
                  exposure.isListed(sessionId, tool.name, role),
              )
              .map((tool) => tool.name),
          );

        const reviewerEager = eagerListed("reviewer");
        expect(reviewerEager.has("ec_scratchpad")).toBe(false);
        expect(reviewerEager.has("ec_thread_search")).toBe(false);
        expect(reviewerEager.has("ec_verify")).toBe(true);
        expect(reviewerEager.has("ec_verify_diff")).toBe(true);
        expect(reviewerEager.has("ec_checklist")).toBe(true);

        const reviewerDeferredBeforeSearch = deferredListed("s-reviewer-protocol", "reviewer");
        expect(reviewerDeferredBeforeSearch.has("ec_scratchpad")).toBe(false);
        expect(reviewerDeferredBeforeSearch.has("ec_thread_search")).toBe(false);
        expect(reviewerDeferredBeforeSearch.has("ec_verify")).toBe(true);
        expect(reviewerDeferredBeforeSearch.has("ec_verify_diff")).toBe(true);
        yield* exposure.search(
          "s-reviewer-protocol",
          "ec_scratchpad ec_thread_read ec_thread_search",
        );
        const reviewerDeferredAfterSearch = deferredListed("s-reviewer-protocol", "reviewer");
        expect(reviewerDeferredAfterSearch.has("ec_scratchpad")).toBe(false);
        expect(reviewerDeferredAfterSearch.has("ec_thread_search")).toBe(false);
        expect(reviewerDeferredAfterSearch.has("ec_thread_read")).toBe(true);

        const callRaw = (name: string, threadId: ThreadId, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                threadCaller(threadId),
              ),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );

        const textOf = (res: McpSchema.CallToolResult) =>
          res.content.map((part) => (part.type === "text" ? part.text : "")).join("");

        // tools/call denies ec_scratchpad (both read and append) for independentReviewer.
        const reviewerScratchpadRead = yield* callRaw("ec_scratchpad", reviewerThreadId, {
          action: "read",
        });
        expect(reviewerScratchpadRead.isError).toBe(true);
        expect(textOf(reviewerScratchpadRead)).toContain(
          "The delegated reviewer role cannot access ec_scratchpad",
        );

        const reviewerScratchpadAppend = yield* callRaw("ec_scratchpad", reviewerThreadId, {
          action: "append",
          note: "should fail",
        });
        expect(reviewerScratchpadAppend.isError).toBe(true);
        expect(textOf(reviewerScratchpadAppend)).toContain("ec_scratchpad");

        // tools/call denies ec_thread_search for reviewer (McpToolAccess) and specialist independentReviewer (handler).
        const reviewerThreadSearch = yield* callRaw("ec_thread_search", reviewerThreadId, {
          query: "coder secret",
        });
        expect(reviewerThreadSearch.isError).toBe(true);
        expect(textOf(reviewerThreadSearch)).toContain("capability_denied");
        expect(textOf(reviewerThreadSearch)).toContain("ec_thread_search");
        expect(textOf(reviewerThreadSearch)).toContain("ec_checklist");

        const specialistReviewerThreadSearch = yield* callRaw(
          "ec_thread_search",
          securityReviewerThreadId,
          { query: "coder secret" },
        );
        expect(specialistReviewerThreadSearch.isError).toBe(true);
        expect(textOf(specialistReviewerThreadSearch)).toContain("capability_denied");
        expect(textOf(specialistReviewerThreadSearch)).toContain("ec_thread_search");
        expect(textOf(specialistReviewerThreadSearch)).toContain("ec_checklist");

        const coderThreadSearch = yield* callRaw("ec_thread_search", coderThreadId, {
          query: "coder secret",
        });
        expect(coderThreadSearch.isError).not.toBe(true);

        // tools/call denies sibling/Coder ec_thread_read while allowing self-thread read.
        const reviewerSiblingThreadRead = yield* callRaw("ec_thread_read", reviewerThreadId, {
          threadId: coderThreadId,
        });
        expect(reviewerSiblingThreadRead.isError).toBe(true);
        expect(textOf(reviewerSiblingThreadRead)).toContain("ec_thread_read");

        const reviewerSelfThreadRead = yield* callRaw("ec_thread_read", reviewerThreadId, {
          environmentId: here,
          threadId: reviewerThreadId,
        });
        expect(reviewerSelfThreadRead.isError).not.toBe(true);

        // tools/call permits ec_verify and ec_verify_diff for independentReviewer.
        const reviewerVerify = yield* callRaw("ec_verify", reviewerThreadId, { mode: "lint" });
        expect(reviewerVerify.isError).not.toBe(true);

        const reviewerVerifyDiff = yield* callRaw("ec_verify_diff", reviewerThreadId, {});
        expect(reviewerVerifyDiff.isError).not.toBe(true);

        // Cross-role parity: Planner and Inspector keep ec_scratchpad read access and omit ec_verify.
        expect(eagerListed("planner").has("ec_scratchpad")).toBe(true);
        expect(eagerListed("planner").has("ec_verify")).toBe(false);
        expect(eagerListed("inspector").has("ec_scratchpad")).toBe(true);
        expect(eagerListed("inspector").has("ec_verify")).toBe(false);
        expect(eagerListed("coder").has("ec_scratchpad")).toBe(true);
        expect(eagerListed("coder").has("ec_verify")).toBe(true);
        expect(eagerListed("coder").has("ec_verify_diff")).toBe(true);
      }).pipe(Effect.provide(protocolServerLayer));
    }),
);

it.effect(
  "caches full delegated lineage across guarded MCP calls without rereading thread records",
  () =>
    Effect.gen(function* () {
      const parentId = ThreadId.make("thread:cache-parent");
      const coderId = ThreadId.make("thread:cache-coder");
      let getThreadRecordsCalls = 0;

      const shellOf = (threadId: ThreadId) =>
        threadId === coderId
          ? {
              ...liveThreadShell(threadId),
              lineage: {
                rootThreadId: parentId,
                parentThreadId: parentId,
                relationshipToParent: "subagent" as const,
              },
            }
          : liveThreadShell(threadId);

      const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed(shellOf(threadId)),
        getThreadRecords: (threadId, _fields, filter) => {
          getThreadRecordsCalls += 1;
          return Effect.succeed({
            ...idleThreadProjection(shellOf(threadId)),
            subagents:
              threadId === parentId && filter?.subagentChildThreadIds?.includes(coderId)
                ? [
                    {
                      id: NodeId.make("task:cache-coder"),
                      threadId: parentId,
                      childThreadId: coderId,
                      origin: "app_owned",
                      prompt: taskPrompt({ role: "implementation", task: "Do work." }),
                      title: null,
                    } as OrchestrationV2Subagent,
                  ]
                : [],
          });
        },
      });

      const serverLayer = McpHttpServer.toolkitRegistration(ProbeToolkit, layerProbeHandlers).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(threadsLayer),
        Layer.provideMerge(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-role-cache-" }),
        ),
      );

      yield* Effect.gen(function* () {
        const coderScope = threadCaller(coderId);
        expect(yield* call("reads_as_caller", coderScope)).toBe("ran");
        const callsAfterFirst = getThreadRecordsCalls;
        expect(callsAfterFirst).toBeGreaterThan(0);

        expect(yield* call("reads_as_caller", coderScope)).toBe("ran");
        expect(yield* call("reads_as_caller", coderScope)).toBe("ran");
        expect(getThreadRecordsCalls).toBe(callsAfterFirst);
      }).pipe(Effect.provide(serverLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
