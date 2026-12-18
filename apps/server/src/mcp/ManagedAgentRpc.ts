import { OrchestratorMcpFailure } from "@egresscode/contracts";
import type { Tool, Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as OrchestratorCoreService from "./OrchestratorCoreService.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import {
  errorMessage,
  isOrchestratorMcpFailure,
  makeOrchestratorTelemetry,
} from "./OrchestratorOperationRecovery.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";

type OrchestratorTools = typeof OrchestratorToolkit.tools;
export type ManagedAgentRpcToolName = keyof OrchestratorTools & string;

type ToolParams<Name extends ManagedAgentRpcToolName> = Tool.Parameters<OrchestratorTools[Name]>;
type ToolSuccess<Name extends ManagedAgentRpcToolName> = Tool.Success<OrchestratorTools[Name]>;

/**
 * Bound in-process RPC client for a single authenticated caller scope.
 * Methods accept only tool inputs so managed agents can never supply or widen scope.
 */
type BoundRpcMethod<Name extends ManagedAgentRpcToolName> = (
  input: ToolParams<Name>,
) => Effect.Effect<ToolSuccess<Name>, OrchestratorMcpFailure>;

export interface BoundManagedAgentRpc {
  readonly callTool: <Name extends ManagedAgentRpcToolName>(
    toolName: Name,
    input: ToolParams<Name>,
  ) => Effect.Effect<ToolSuccess<Name>, OrchestratorMcpFailure>;
  readonly capabilities: BoundRpcMethod<"orchestrator_capabilities">;
  readonly delegateTask: BoundRpcMethod<"delegate_task">;
  readonly taskStatus: BoundRpcMethod<"task_status">;
  readonly cancelTask: BoundRpcMethod<"task_cancel">;
  readonly stopWorkflow: BoundRpcMethod<"ec_workflow_stop">;
  readonly awaitBackgroundTasks: BoundRpcMethod<"ec_background_wait">;
  readonly scheduleTask: BoundRpcMethod<"schedule_task">;
  readonly listScheduledTasks: BoundRpcMethod<"list_scheduled_tasks">;
  readonly deleteScheduledTask: BoundRpcMethod<"delete_scheduled_task">;
  readonly requestSecret: BoundRpcMethod<"request_secret">;
  readonly createThreads: BoundRpcMethod<"create_threads">;
  readonly listThreads: BoundRpcMethod<"ec_thread_list">;
  readonly readThread: BoundRpcMethod<"ec_thread_read">;
  readonly updateThread: BoundRpcMethod<"ec_thread_update">;
  readonly sendToThread: BoundRpcMethod<"ec_thread_send">;
  readonly waitForThread: BoundRpcMethod<"ec_thread_wait">;
  readonly interruptThread: BoundRpcMethod<"ec_thread_interrupt">;
  readonly environmentLinks: BoundRpcMethod<"ec_environment_links">;
  readonly environmentLink: BoundRpcMethod<"ec_environment_link">;
  readonly environmentUnlink: BoundRpcMethod<"ec_environment_unlink">;
}

export interface ManagedAgentRpcShape {
  /** Server-side factory binding a verified managed thread scope into a direct RPC client. */
  readonly bindManagedThread: (
    scope: McpInvocationContext.McpThreadInvocationScope,
  ) => Effect.Effect<BoundManagedAgentRpc, OrchestratorMcpFailure>;
  /** Server-side factory binding any verified invocation scope (thread or client) into a direct RPC client. */
  readonly bindInvocation: (
    scope: McpInvocationContext.McpInvocationScope,
  ) => Effect.Effect<BoundManagedAgentRpc, OrchestratorMcpFailure>;
}

export class ManagedAgentRpc extends Context.Service<ManagedAgentRpc, ManagedAgentRpcShape>()(
  "ec/mcp/ManagedAgentRpc",
) {}

const missingInvocationContext = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Managed agent RPC requires a server-bound invocation context.",
  });

const missingManagedThreadScope = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Managed agent thread RPC requires a server-bound managed thread invocation context.",
  });

/**
 * Resolves a bound in-process RPC client from the ambient server-provided McpInvocationContext.
 * Fails closed with capability_denied when no server-bound context is present.
 */
export const fromAmbientContext: Effect.Effect<
  BoundManagedAgentRpc,
  OrchestratorMcpFailure,
  ManagedAgentRpc
> = Effect.gen(function* () {
  const rpc = yield* ManagedAgentRpc;
  const scopeOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (Option.isNone(scopeOption)) {
    return yield* missingInvocationContext();
  }
  return yield* rpc.bindInvocation(scopeOption.value);
});

type RegistrationServices =
  | ThreadManagementService.ThreadManagementService
  | OrchestratorMcpService.OrchestratorMcpService
  | ThreadMetadataMcpService.ThreadMetadataMcpService
  | PeerForwarding.PeerForwarding
  | PeerLinkRequests.PeerLinkRequests
  | PeerLinks.PeerLinks
  | RemoteDelegation.RemoteDelegation;

const make = Effect.gen(function* () {
  const toolkit: Toolkit.WithHandler<OrchestratorTools> = yield* OrchestratorToolkit;
  const registrationContext = yield* Effect.context<RegistrationServices>();
  const telemetry = yield* makeOrchestratorTelemetry;

  const invokeHandler = <Name extends ManagedAgentRpcToolName>(
    scope: McpInvocationContext.McpInvocationScope,
    toolName: Name,
    input: ToolParams<Name>,
  ): Effect.Effect<ToolSuccess<Name>, OrchestratorMcpFailure> =>
    telemetry
      .observeRpcOperation(
        toolName,
        Effect.gen(function* () {
          const runTool = toolkit.handle as unknown as (
            name: Name,
            params: ToolParams<Name>,
          ) => Effect.Effect<
            Stream.Stream<
              Tool.HandlerResult<OrchestratorTools[Name]>,
              OrchestratorMcpFailure,
              McpInvocationContext.McpInvocationContext | RegistrationServices
            >,
            OrchestratorMcpFailure,
            McpInvocationContext.McpInvocationContext | RegistrationServices
          >;
          const outcomeOption = yield* runTool(toolName, input).pipe(
            Stream.unwrap,
            Stream.runLast,
            Effect.provideContext(
              Context.add(registrationContext, McpInvocationContext.McpInvocationContext, scope),
            ),
            Effect.mapError((error: unknown) =>
              isOrchestratorMcpFailure(error)
                ? error
                : new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: errorMessage(error),
                  }),
            ),
          );
          if (Option.isNone(outcomeOption)) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `Managed agent RPC handler for ${toolName} produced no result.`,
            });
          }
          const outcome = outcomeOption.value;
          if (outcome.isFailure) {
            return yield* outcome.result as OrchestratorMcpFailure;
          }
          return outcome.result as ToolSuccess<Name>;
        }),
      )
      .pipe(Effect.withSpan(`ManagedAgentRpc.${toolName}`));

  const createBoundClient = (
    scope: McpInvocationContext.McpInvocationScope,
  ): BoundManagedAgentRpc => {
    const callTool = <Name extends ManagedAgentRpcToolName>(
      toolName: Name,
      input: ToolParams<Name>,
    ) => invokeHandler(scope, toolName, input);

    return {
      callTool,
      capabilities: Effect.fn("ManagedAgentRpc.capabilities")((input) =>
        invokeHandler(scope, "orchestrator_capabilities", input),
      ),
      delegateTask: Effect.fn("ManagedAgentRpc.delegateTask")((input) =>
        invokeHandler(scope, "delegate_task", input),
      ),
      taskStatus: Effect.fn("ManagedAgentRpc.taskStatus")((input) =>
        invokeHandler(scope, "task_status", input),
      ),
      cancelTask: Effect.fn("ManagedAgentRpc.cancelTask")((input) =>
        invokeHandler(scope, "task_cancel", input),
      ),
      stopWorkflow: Effect.fn("ManagedAgentRpc.stopWorkflow")((input) =>
        invokeHandler(scope, "ec_workflow_stop", input),
      ),
      awaitBackgroundTasks: Effect.fn("ManagedAgentRpc.awaitBackgroundTasks")((input) =>
        invokeHandler(scope, "ec_background_wait", input),
      ),
      scheduleTask: Effect.fn("ManagedAgentRpc.scheduleTask")((input) =>
        invokeHandler(scope, "schedule_task", input),
      ),
      listScheduledTasks: Effect.fn("ManagedAgentRpc.listScheduledTasks")((input) =>
        invokeHandler(scope, "list_scheduled_tasks", input),
      ),
      deleteScheduledTask: Effect.fn("ManagedAgentRpc.deleteScheduledTask")((input) =>
        invokeHandler(scope, "delete_scheduled_task", input),
      ),
      requestSecret: Effect.fn("ManagedAgentRpc.requestSecret")((input) =>
        invokeHandler(scope, "request_secret", input),
      ),
      createThreads: Effect.fn("ManagedAgentRpc.createThreads")((input) =>
        invokeHandler(scope, "create_threads", input),
      ),
      listThreads: Effect.fn("ManagedAgentRpc.listThreads")((input) =>
        invokeHandler(scope, "ec_thread_list", input),
      ),
      readThread: Effect.fn("ManagedAgentRpc.readThread")((input) =>
        invokeHandler(scope, "ec_thread_read", input),
      ),
      updateThread: Effect.fn("ManagedAgentRpc.updateThread")((input) =>
        invokeHandler(scope, "ec_thread_update", input),
      ),
      sendToThread: Effect.fn("ManagedAgentRpc.sendToThread")((input) =>
        invokeHandler(scope, "ec_thread_send", input),
      ),
      waitForThread: Effect.fn("ManagedAgentRpc.waitForThread")((input) =>
        invokeHandler(scope, "ec_thread_wait", input),
      ),
      interruptThread: Effect.fn("ManagedAgentRpc.interruptThread")((input) =>
        invokeHandler(scope, "ec_thread_interrupt", input),
      ),
      environmentLinks: Effect.fn("ManagedAgentRpc.environmentLinks")((input) =>
        invokeHandler(scope, "ec_environment_links", input),
      ),
      environmentLink: Effect.fn("ManagedAgentRpc.environmentLink")((input) =>
        invokeHandler(scope, "ec_environment_link", input),
      ),
      environmentUnlink: Effect.fn("ManagedAgentRpc.environmentUnlink")((input) =>
        invokeHandler(scope, "ec_environment_unlink", input),
      ),
    };
  };

  return ManagedAgentRpc.of({
    bindManagedThread: Effect.fn("ManagedAgentRpc.bindManagedThread")(function* (scope) {
      if (scope.thread === undefined) {
        return yield* missingManagedThreadScope();
      }
      return createBoundClient(scope);
    }),
    bindInvocation: Effect.fn("ManagedAgentRpc.bindInvocation")((scope) =>
      Effect.succeed(createBoundClient(scope)),
    ),
  });
});

/** Builds guarded in-process RPC bindings directly on top of an existing OrchestratorMcpService. */
const layerFromHandlers: Layer.Layer<ManagedAgentRpc, never, RegistrationServices> = Layer.effect(
  ManagedAgentRpc,
  make,
).pipe(Layer.provide(McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer)));

/** Builds guarded in-process RPC bindings sharing an already-constructed OrchestratorCoreService. */
export const layerFromCore: Layer.Layer<
  ManagedAgentRpc,
  never,
  | OrchestratorCoreService.OrchestratorCoreService
  | ThreadManagementService.ThreadManagementService
  | ThreadMetadataMcpService.ThreadMetadataMcpService
  | PeerForwarding.PeerForwarding
  | PeerLinkRequests.PeerLinkRequests
  | PeerLinks.PeerLinks
  | RemoteDelegation.RemoteDelegation
> = layerFromHandlers.pipe(Layer.provide(OrchestratorMcpService.layerFromCore));

/** Full live ManagedAgentRpc layer with shared OrchestratorCoreService and ThreadMetadataMcpService. */
export const layer: Layer.Layer<
  ManagedAgentRpc,
  never,
  | OrchestratorCoreService.OrchestratorCoreDependencies
  | PeerForwarding.PeerForwarding
  | PeerLinkRequests.PeerLinkRequests
  | PeerLinks.PeerLinks
> = layerFromCore.pipe(
  Layer.provide(OrchestratorCoreService.layer),
  Layer.provide(ThreadMetadataMcpService.layer),
);
