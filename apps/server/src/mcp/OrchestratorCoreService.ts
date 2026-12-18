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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import type {
  ChecklistCapExtensionInput,
  decideChecklistCapExtension,
  requestChecklistCapExtension,
} from "../teamScratchpadStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorContextService from "./OrchestratorContextService.ts";
import * as OrchestratorDelegationService from "./OrchestratorDelegationService.ts";
import * as OrchestratorRoutingService from "./OrchestratorRoutingService.ts";
import type { DelegatedTaskInternalOptions } from "./OrchestratorRoutingService.ts";
import * as OrchestratorSchedulingService from "./OrchestratorSchedulingService.ts";
import * as OrchestratorTaskService from "./OrchestratorTaskService.ts";
import * as OrchestratorThreadService from "./OrchestratorThreadService.ts";

export interface OrchestratorCoreServiceShape {
  readonly context: OrchestratorContextService.OrchestratorContextServiceShape;
  readonly routing: OrchestratorRoutingService.OrchestratorRoutingServiceShape;
  readonly scheduling: OrchestratorSchedulingService.OrchestratorSchedulingServiceShape;
  readonly tasks: OrchestratorTaskService.OrchestratorTaskServiceShape;
  readonly threads: OrchestratorThreadService.OrchestratorThreadServiceShape;
  readonly delegation: OrchestratorDelegationService.OrchestratorDelegationServiceShape;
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

export class OrchestratorCoreService extends Context.Service<
  OrchestratorCoreService,
  OrchestratorCoreServiceShape
>()("ec/mcp/OrchestratorCoreService") {}

const make = Effect.gen(function* () {
  const context = yield* OrchestratorContextService.OrchestratorContextService;
  const routing = yield* OrchestratorRoutingService.OrchestratorRoutingService;
  const scheduling = yield* OrchestratorSchedulingService.OrchestratorSchedulingService;
  const tasks = yield* OrchestratorTaskService.OrchestratorTaskService;
  const threads = yield* OrchestratorThreadService.OrchestratorThreadService;
  const delegation = yield* OrchestratorDelegationService.OrchestratorDelegationService;

  return OrchestratorCoreService.of({
    context,
    routing,
    scheduling,
    tasks,
    threads,
    delegation,
    decideChecklistCapExtension: tasks.decideChecklistCapExtension,
    requestChecklistCapExtension: tasks.requestChecklistCapExtension,
    capabilities: routing.capabilities,
    delegateTask: delegation.delegateTask,
    taskStatus: tasks.taskStatus,
    cancelTask: tasks.cancelTask,
    createThreads: threads.createThreads,
    scheduleTask: scheduling.scheduleTask,
    listScheduledTasks: scheduling.listScheduledTasks,
    updateScheduledTask: scheduling.updateScheduledTask,
    deleteScheduledTask: scheduling.deleteScheduledTask,
    requestSecret: threads.requestSecret,
    listThreads: threads.listThreads,
    readThread: threads.readThread,
    sendToThread: threads.sendToThread,
    waitForThread: threads.waitForThread,
    interruptThread: threads.interruptThread,
  });
});

/** Shared live domain layers so every vertical service shares one memoized runtime instance. */
const layerBaseDomains = Layer.mergeAll(
  OrchestratorContextService.layer,
  OrchestratorRoutingService.layer,
);

const layerMidDomains = Layer.mergeAll(
  OrchestratorSchedulingService.layer,
  OrchestratorTaskService.layer,
).pipe(Layer.provideMerge(layerBaseDomains));

const layerAllDomains = Layer.mergeAll(
  OrchestratorThreadService.layer,
  OrchestratorDelegationService.layer,
).pipe(Layer.provideMerge(layerMidDomains));

const layerFromDomains: Layer.Layer<
  OrchestratorCoreService,
  never,
  | OrchestratorContextService.OrchestratorContextService
  | OrchestratorRoutingService.OrchestratorRoutingService
  | OrchestratorSchedulingService.OrchestratorSchedulingService
  | OrchestratorTaskService.OrchestratorTaskService
  | OrchestratorThreadService.OrchestratorThreadService
  | OrchestratorDelegationService.OrchestratorDelegationService
> = Layer.effect(OrchestratorCoreService, make);

export type OrchestratorCoreDependencies =
  | SecureRandom.SecureRandom
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation;

export const layer: Layer.Layer<OrchestratorCoreService, never, OrchestratorCoreDependencies> =
  layerFromDomains.pipe(Layer.provide(layerAllDomains));
