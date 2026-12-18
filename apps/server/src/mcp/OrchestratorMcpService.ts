import type {
  NodeId,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpCreateThreadsInput,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpDeleteScheduledTaskInput,
  OrchestratorMcpDeleteScheduledTaskResult,
  OrchestratorMcpFailure,
  OrchestratorMcpListScheduledTasksInput,
  OrchestratorMcpListScheduledTasksResult,
  OrchestratorMcpRequestSecretInput,
  OrchestratorMcpRequestSecretResult,
  OrchestratorMcpScheduleTaskInput,
  OrchestratorMcpScheduleTaskResult,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  OrchestratorMcpUpdateScheduledTaskInput,
} from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type {
  ChecklistCapExtensionInput,
  decideChecklistCapExtension,
  requestChecklistCapExtension,
} from "../teamScratchpadStore.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorCoreService from "./OrchestratorCoreService.ts";
import type { DelegatedTaskInternalOptions } from "./OrchestratorRoutingService.ts";

export {
  isThreadManagementError,
  recoverOptionalMcpOperation,
  sanitizeMcpText,
  threadManagementFailure,
  type McpOptionalOperationCategory,
  type McpOptionalOperationStatus,
  type RecoverOptionalMcpOperationOptions,
  type StructuredMcpOperationError,
} from "./OrchestratorOperationRecovery.ts";

export {
  boundTurn1ContextBlocks,
  buildDelegationPreinjectionSpanAttributes,
  capTaskStatusForInline,
  formatCheckpointHandoff,
  formatHandoffPointer,
  parseCheckpointHandoffId,
  summarizeDelegatedPreinjectionOutcome,
  type DelegatedPreinjectionOutcome,
  type DelegatedPreinjectionOutcomeStatus,
} from "./OrchestratorContextService.ts";

export {
  applyDelegationEffortHint,
  deriveDelegationEffortHint,
  detectDelegationRosterDrift,
  reportDelegationRosterDrift,
  requireAdvertisedModel,
  type DelegatedTaskInternalOptions,
  type DelegationEffortHint,
  type DelegationEffortHintReason,
  type DelegationEffortHintResult,
  type DelegationEffortHintSource,
  type DelegationRosterDriftReport,
  type RosterDriftKind,
} from "./OrchestratorRoutingService.ts";

export interface OrchestratorMcpServiceShape {
  readonly decideChecklistCapExtension: (
    input: Parameters<typeof decideChecklistCapExtension>[0],
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly requestChecklistCapExtension: (
    scope: McpInvocationScope,
    input: ChecklistCapExtensionInput,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof requestChecklistCapExtension>>,
    OrchestratorMcpFailure
  >;
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
    access?: "live" | "pending-linked-admission",
    internalOptions?: DelegatedTaskInternalOptions,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
    includeFullTranscript?: boolean,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("ec/mcp/OrchestratorMcpService") {}

/** Thin compatibility adapter exposing an existing OrchestratorCoreService under the legacy tag. */
export const layerFromCore: Layer.Layer<
  OrchestratorMcpService,
  never,
  OrchestratorCoreService.OrchestratorCoreService
> = Layer.effect(
  OrchestratorMcpService,
  Effect.map(OrchestratorCoreService.OrchestratorCoreService, (core) =>
    OrchestratorMcpService.of({
      decideChecklistCapExtension: core.decideChecklistCapExtension,
      requestChecklistCapExtension: core.requestChecklistCapExtension,
      capabilities: core.capabilities,
      delegateTask: core.delegateTask,
      taskStatus: core.taskStatus,
      cancelTask: core.cancelTask,
      createThreads: core.createThreads,
      scheduleTask: core.scheduleTask,
      listScheduledTasks: core.listScheduledTasks,
      updateScheduledTask: core.updateScheduledTask,
      deleteScheduledTask: core.deleteScheduledTask,
      requestSecret: core.requestSecret,
      listThreads: core.listThreads,
      readThread: core.readThread,
      sendToThread: core.sendToThread,
      waitForThread: core.waitForThread,
      interruptThread: core.interruptThread,
    }),
  ),
);

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  OrchestratorCoreService.OrchestratorCoreDependencies
> = layerFromCore.pipe(Layer.provide(OrchestratorCoreService.layer));
