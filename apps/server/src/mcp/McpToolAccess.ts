import {
  type EnvironmentId,
  NodeId,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { McpSchema } from "effect/ai";
import type { Tool, Toolkit } from "effect/ai";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import {
  assertFullAccessNamingLink,
  assertNotLinked,
  assertSameLink,
  callerLinkOrigin,
} from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  CODER_CORE_TOOLS,
  INSPECTOR_CORE_TOOLS,
  LESSON_WRITE_TOOLS,
  ORCHESTRATOR_CORE_TOOLS,
  PLANNER_CORE_TOOLS,
  PREVIEW_INSPECTION_TOOLS,
  REVIEWER_CORE_TOOLS,
} from "./McpToolExposure.ts";
import {
  type DelegatedToolAccessRole,
  type DelegatedLineageAccess,
  resolveDelegatedLineageAccess,
} from "./delegatedRoleLineage.ts";
import {
  isLeafInspectorTask,
  isReadOnlySpecialistRole,
  resolveInteractionMode,
  resolveRuntimeMode,
  restrictedDelegateTaskDenial,
} from "./delegatedTaskModes.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("ec/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remote: RemoteCheck<P> | undefined,
  forwarded?: Forwarded<P, A, E, R>,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

/**
 * What a call bound for a linked environment checks here before it goes: the
 * caller, not the thread or project it names, which live there and are
 * checked there. `undefined` for tools that act as the calling thread itself.
 */
type RemoteCheck<P> = (
  params: P,
) => Effect.Effect<unknown, OrchestratorMcpFailure, Effect.Services<typeof writingCaller>>;
let remoteCheckOf: <Handler>(declaration: Declaration<Handler>) => RemoteCheck<never> | undefined;

/** What a call answered in a linked environment does here before it returns. */
type Forwarded<P, A, E, R> = (
  params: P,
  environmentId: EnvironmentId,
  result: A,
) => Effect.Effect<A, E, R>;
let forwardedOf: <Handler>(
  declaration: Declaration<Handler>,
) => Forwarded<never, unknown, unknown, unknown> | undefined;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** eccode/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #remote: RemoteCheck<never> | undefined;
  readonly #forwarded: Forwarded<never, unknown, unknown, unknown> | undefined;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    remote: RemoteCheck<never> | undefined,
    forwarded: Forwarded<never, unknown, unknown, unknown> | undefined,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.#remote = remote;
    this.#forwarded = forwarded;
  }
  static {
    declare = (handle, remote, forwarded) =>
      new Declaration(
        builtHere,
        handle,
        remote,
        forwarded as Forwarded<never, unknown, unknown, unknown> | undefined,
      );
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    remoteCheckOf = (declaration) => declaration.#remote;
    forwardedOf = (declaration) => declaration.#forwarded;
  }
}

const refuseReadOnlyClient = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.client?.access === "read-only"
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This tool changes the environment, and this MCP client was approved for read-only access.",
          }),
        )
      : Effect.void,
  ),
);

const writingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(loadCaller()),
  Effect.tap(assertLiveCaller),
);

const orchestratingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(readCaller()),
  Effect.tap(assertLiveCaller),
);

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);

export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => handle(params),
    () => Effect.void,
  );

export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare((params: P) => requireThreadCaller.pipe(Effect.flatMap(() => handle(params))), undefined);

export const actsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      requireThreadCaller.pipe(
        Effect.andThen(writingCaller),
        Effect.flatMap(() => handle(params)),
      ),
    undefined,
  );

export const delegatesTask = <A, E, R>(
  handle: (
    scope: McpInvocationContext.McpThreadInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
    access: "live" | "pending-linked-admission",
  ) => Effect.Effect<A, E, R>,
) =>
  declare(
    (input: OrchestratorMcpDelegateTaskInput) =>
      Effect.gen(function* () {
        const scope = yield* requireThreadCaller;
        yield* refuseReadOnlyClient;
        const context = yield* loadCaller();
        const access = yield* assertLiveCaller(context).pipe(
          Effect.as("live" as const),
          Effect.catchIf(
            (denied) =>
              denied.code === "parent_not_active" &&
              context.caller?.archivedAt === null &&
              context.caller.providerInstanceId === scope.thread.providerInstanceId &&
              input.clientRequestId !== undefined &&
              PeerForwarding.remoteTarget(scope, input.target?.environmentId) !== undefined,
            () => Effect.succeed("pending-linked-admission" as const),
          ),
        );
        return yield* handle(scope, input, access);
      }),
    undefined,
  );

/**
 * Changes something that belongs to no thread, such as a pending upload or a
 * scheduled task. Work a linked environment started may not: none of it
 * carries the link's origin, so none of it is that link's.
 */
export const writes = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: {
    /** Whether a linked caller may make it, as for uploads its own sends need. */
    readonly linkedCallers?: "allowed";
  },
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(caller, "change this environment's scheduled tasks"),
        ),
        Effect.flatMap(() => handle(params)),
      ),
    () => orchestratingCaller,
  );

/** Requires handler capability checks, not thread control; linked work is refused the same way. */
export const writesWithCapability = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      writingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, "start work here that is not its link's")),
        Effect.flatMap(() => handle(params)),
      ),
    () => writingCaller,
  );

export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        for (const threadId of threads(params)) {
          if (threadId === undefined || threadId === caller.scope.thread?.threadId) continue;
          const target = yield* caller.threads
            .getThreadShell(threadId)
            .pipe(Effect.mapError(unavailable));
          if (target !== null && target.deletedAt === null) {
            yield* assertTargetWithinLimits(caller.limits, target);
            yield* assertSameLink(caller, target);
          }
        }
        // Modes can rise after this check; the orchestrator rechecks under lock and records refusal before handlers wrap errors.
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        return yield* handle(params).pipe(
          Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail<E | OrchestratorMcpFailure>(
                refusal === undefined ? error : escalationDenied(refusal),
              ),
            ),
          ),
        );
      }),
    () => writingCaller,
  );

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The linked environment the caller acts for. The thread must carry it. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Starts threads with the modes `modes` requests, which may not be broader
 * than the caller's. `linked` says what a linked caller gets: threads stamped
 * with its `linkOrigin`, or a refusal where the tool cannot carry one.
 */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
  linked: "stamped" | { readonly refused: string },
) => {
  const started = Effect.fn("McpToolAccess.started")(function* (caller: Caller, params: P) {
    const requested = modes(params);
    return {
      runtimeMode: yield* resolveRuntimeMode(caller.limits.runtimeMode, requested.runtimeMode),
      interactionMode: yield* resolveInteractionMode(
        caller.limits.interactionMode,
        requested.interactionMode,
      ),
      linkOrigin: callerLinkOrigin(caller),
    } satisfies StartedModes;
  });
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        if (linked !== "stamped") yield* assertNotLinked(caller, linked.refused);
        return yield* handle(params, yield* started(caller, params));
      }),
    (params: P) => Effect.flatMap(writingCaller, (caller) => started(caller, params)),
  );
};

/** One tool with two access rules, picked per call, such as create versus update. */
export const either = <P, A, E, R, A2, E2, R2>(
  useFirst: (params: P) => boolean,
  first: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  second: Declaration<(params: P) => Effect.Effect<A2, E2, R2>>,
) => {
  const remotes = [remoteCheckOf(first), remoteCheckOf(second)] as ReadonlyArray<
    RemoteCheck<P> | undefined
  >;
  return declare(
    (params: P): Effect.Effect<A | A2, E | E2, R | R2> =>
      useFirst(params) ? checkedHandler(first)(params) : checkedHandler(second)(params),
    (params) =>
      remotes[useFirst(params) ? 0 : 1]?.(params) ??
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This action acts as the calling thread, which is here. Omit environmentId.",
        }),
      ),
  );
};

/**
 * `declaration`, whose result from a linked environment then goes through
 * `forwarded` here, for what this environment records about the call.
 */
export const afterForwarding = <P, A, E, R, E2, R2>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  forwarded: Forwarded<P, A, E2, R2>,
) =>
  declare(
    checkedHandler(declaration) as (params: P) => Effect.Effect<A, E | E2, R | R2>,
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwarded,
  );

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";
const changesEnvironment = "change projects or environment settings";

/** Recheck after waits before writing; caller modes may have changed. */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
  options?: {
    /**
     * Whether a linked caller may make it, as for adding a project: it leaves
     * everything already here as it was.
     */
    readonly linkedCallers?: "allowed";
  },
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap((caller) =>
      options?.linkedCallers === "allowed"
        ? Effect.void
        : assertNotLinked(caller, changesEnvironment),
    ),
    Effect.tap((caller) =>
      assertFullAccessNamingLink(caller, fullAccessRequired, changesEnvironment),
    ),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params, check))),
    // Linked work never reaches a link at all; that is checked as the call goes.
    () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
      ),
  );
};

type CheckServices = Effect.Services<typeof orchestratingCaller>;

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

/**
 * A tool runs in a linked environment when its parameters take this target
 * as `environmentId`. Other tools may name an environment for their own
 * reasons, such as the one to link or to move a thread to.
 */
const takesLinkedEnvironment = (tool: Tool.Any) => {
  const parameters: unknown = tool.parametersSchema;
  return (
    Predicate.hasProperty(parameters, "fields") &&
    Predicate.hasProperty(parameters.fields, "environmentId") &&
    parameters.fields.environmentId === OrchestratorMcpEnvironmentTarget
  );
};

const linksUnavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "This environment cannot reach linked environments.",
});

const inspectorTools = new Set([
  "ec_ws_map",
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_ws_recent",
  "ec_diff",
  "ec_lesson_read",
  "ec_lesson_search",
  "ec_project_list",
  "ec_project_read",
  "ec_environment_read",
  "ec_worktree_list",
  "ec_worktree_status",
  "ec_theme_read",
  "tool_search",
]);

const sharedReadOnlyTools = [
  "orchestrator_capabilities",
  "ec_thread_list",
  "ec_thread_read",
  "ec_thread_search",
  "ec_pending_request",
  "list_scheduled_tasks",
  "ec_preview_list",
  "pull_request_read",
  "pull_request_list",
  "list_thread_pull_requests",
  "read_pull_request_guide",
  "ci_logs",
  "list_issues",
  "read_issue",
  "list_thread_issues",
] as const;

const taskControlTools = new Set(["task_status", "task_cancel", "ec_background_wait"]);

const plannerTools = new Set([...sharedReadOnlyTools, "ec_checklist", ...taskControlTools]);

const reviewerTools = new Set([
  ...sharedReadOnlyTools.filter((tool) => tool !== "ec_thread_search"),
  "ec_verify",
  "ec_verify_diff",
  "ec_candidate_evidence",
]);

const leafInspectorListedTools = INSPECTOR_CORE_TOOLS;

const plannerListedTools = new Set([
  ...inspectorTools,
  ...plannerTools,
  "delegate_task",
  "ec_scratchpad",
  "ec_build_hint",
  "component_workbench",
]);

const reviewerListedTools = new Set([
  ...inspectorTools,
  ...reviewerTools,
  ...PREVIEW_INSPECTION_TOOLS,
  "ec_checklist",
  "ec_build_hint",
  "component_workbench",
]);

const isReviewerLane = (role: DelegatedToolAccessRole | undefined) =>
  role === "reviewer" || role === "security-reviewer";

export function isToolListedForDelegatedRole(
  role: DelegatedToolAccessRole | undefined,
  tool: string,
): boolean {
  if (role === "inspector") return leafInspectorListedTools.has(tool);
  if (role === "planner") return plannerListedTools.has(tool);
  if (isReviewerLane(role)) return reviewerListedTools.has(tool);
  if (isReadOnlySpecialistRole(role)) {
    return inspectorTools.has(tool) || tool === "ec_checklist" || tool === "ec_scratchpad";
  }
  if (role === "designer" && LESSON_WRITE_TOOLS.has(tool)) return false;
  return true;
}

export function isToolEagerlyListedForDelegatedRole(
  role: DelegatedToolAccessRole | undefined,
  tool: string,
): boolean {
  switch (role) {
    case "inspector":
      return INSPECTOR_CORE_TOOLS.has(tool);
    case "planner":
      return PLANNER_CORE_TOOLS.has(tool);
    case "reviewer":
    case "security-reviewer":
      return REVIEWER_CORE_TOOLS.has(tool);
    case "coder":
      return CODER_CORE_TOOLS.has(tool);
    case undefined:
      return ORCHESTRATOR_CORE_TOOLS.has(tool);
    default:
      if (role === "designer" && LESSON_WRITE_TOOLS.has(tool)) return false;
      return !isReadOnlySpecialistRole(role) || INSPECTOR_CORE_TOOLS.has(tool);
  }
}

type DelegatedToolParams = Parameters<typeof restrictedDelegateTaskDenial>[1] & {
  readonly action?: unknown;
  readonly save?: unknown;
  readonly kind?: unknown;
  readonly path?: unknown;
  readonly checkParityPaths?: unknown;
  readonly threadId?: unknown;
};

const isAllowedBuildHintCheck = (params: DelegatedToolParams) =>
  params.action === undefined || params.action === "check";

const isAllowedInlineHtmlWorkbench = (params: DelegatedToolParams) =>
  params.kind === "html" && params.path === undefined && params.checkParityPaths === undefined;

/** Read-only lanes may list and read pending questions; answering one acts for the user. */
function pendingRequestDenial(
  role: DelegatedToolAccessRole,
  params: DelegatedToolParams,
  callerThreadId: ThreadId,
): OrchestratorMcpFailure | undefined {
  if (params.action !== "list" && params.action !== "read") {
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `The delegated ${role} role cannot answer pending requests.`,
    });
  }
  if (isReviewerLane(role) && params.threadId !== undefined && params.threadId !== callerThreadId) {
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "The delegated reviewer role can only read pending requests in its own thread (zero-chat-context isolation policy).",
    });
  }
  return undefined;
}

function delegatedToolDenial(
  role: DelegatedToolAccessRole,
  tool: string,
  params: DelegatedToolParams,
  callerThreadId: ThreadId,
): OrchestratorMcpFailure | undefined {
  if (role === "designer" && LESSON_WRITE_TOOLS.has(tool)) {
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "The delegated designer role cannot mutate SIM memory (read-only).",
    });
  }
  if (role !== "inspector" && role !== "planner" && !isReadOnlySpecialistRole(role)) {
    return undefined;
  }
  if (tool === "ec_pending_request" && (role === "planner" || isReviewerLane(role))) {
    const denial = pendingRequestDenial(role, params, callerThreadId);
    if (denial !== undefined) return denial;
  }
  if (tool === "delegate_task" && (role === "inspector" || role === "planner")) {
    return restrictedDelegateTaskDenial(role, params);
  }
  if (role === "inspector" || (isReadOnlySpecialistRole(role) && !isReviewerLane(role))) {
    if (tool === "ec_scratchpad" && params.action === "read") return undefined;
  }
  if (role === "planner") {
    if (plannerTools.has(tool)) return undefined;
    if (tool === "ec_scratchpad" && (params.action === "read" || params.action === "append")) {
      return undefined;
    }
    if (tool === "ec_build_hint" && isAllowedBuildHintCheck(params)) return undefined;
    if (tool === "component_workbench" && isAllowedInlineHtmlWorkbench(params)) return undefined;
  }
  if (isReviewerLane(role)) {
    if (reviewerTools.has(tool)) return undefined;
    if (
      PREVIEW_INSPECTION_TOOLS.has(tool) &&
      !(tool === "preview_snapshot" && params.save === true)
    ) {
      return undefined;
    }
    if (tool === "ec_scratchpad") {
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "The delegated reviewer role cannot access ec_scratchpad (zero-chat-context isolation policy). Use ec_checklist, ec_diff, and ec_verify instead.",
      });
    }
    if (tool === "ec_thread_search") {
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "The delegated reviewer role cannot access ec_thread_search (zero-chat-context isolation policy). Use ec_checklist, ec_diff, and ec_verify instead.",
      });
    }
    if (tool === "ec_checklist" && (params.action === undefined || params.action === "read")) {
      return undefined;
    }
    if (tool === "ec_build_hint" && isAllowedBuildHintCheck(params)) return undefined;
    if (tool === "component_workbench" && isAllowedInlineHtmlWorkbench(params)) return undefined;
  }
  return new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `The delegated ${role} role cannot use ${tool} with these parameters.`,
  });
}

type RoleThreads = ThreadManagementService.ThreadManagementService["Service"];

const MAX_CACHED_ACCESS_LINEAGES = 256;
const accessLineageCaches = new WeakMap<RoleThreads, Map<string, DelegatedLineageAccess>>();

function currentLineageReads(threads: RoleThreads): Pick<RoleThreads, "getThreadRecords"> {
  type Read = RoleThreads["getThreadRecords"];
  type Query = Parameters<Read>;
  const reads: Array<{ query: Query; records: Effect.Success<ReturnType<Read>> }> = [];
  return {
    getThreadRecords: Effect.fn("McpToolAccess.readCurrentLineage")(function* (...query: Query) {
      const observed = reads.find((read) => Equal.equals(read.query, query));
      if (observed !== undefined) return observed.records;
      const records = yield* threads.getThreadRecords(...query);
      reads.push({ query, records });
      return records;
    }),
  };
}

const checkDelegatedToolAccess = Effect.fn("McpToolAccess.checkDelegatedToolAccess")(function* (
  threadsAtRegistration: Option.Option<ThreadManagementService.ThreadManagementService["Service"]>,
  name: string,
  params: DelegatedToolParams,
  linkedThreadContent = false,
) {
  const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (Option.isNone(invocation) || invocation.value.thread === undefined) return;
  const scope = invocation.value;
  const thread = invocation.value.thread;
  const threadId = thread.threadId;
  if (
    inspectorTools.has(name) ||
    (name === "ec_checklist" && (params.action === undefined || params.action === "read"))
  ) {
    return;
  }

  const threadsAtCall = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const threads = Option.orElse(threadsAtCall, () => threadsAtRegistration);
  const unverifiedRole = () =>
    new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Unable to verify the caller's delegated role.",
    });
  if (Option.isNone(threads)) return yield* unverifiedRole();
  let access: DelegatedLineageAccess;
  if (linkedThreadContent) {
    // The peer authenticates the link, not the origin thread. Both policies use the
    // same lineage records read for this call, without using the session cache.
    const current = currentLineageReads(threads.value);
    const { thread: caller } = yield* current
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(unverifiedRole));
    access = yield* resolveDelegatedLineageAccess(scope, current, caller);
    if (access.isIndependentReviewer) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Independent Reviewer threads cannot use ${name} in a linked environment.`,
      });
    }
  } else {
    let cache = accessLineageCaches.get(threads.value);
    if (cache === undefined) {
      cache = new Map();
      accessLineageCaches.set(threads.value, cache);
    }
    const cacheKey = `${threadId}\0${thread.providerSessionId ?? ""}`;
    const cached = cache.get(cacheKey);
    if (cached === undefined) {
      access = yield* resolveDelegatedLineageAccess(scope, threads.value);
      if (cache.size >= MAX_CACHED_ACCESS_LINEAGES) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(cacheKey, access);
    } else {
      access = cached;
    }
  }
  const { roles } = access;
  for (const role of roles) {
    const denial = delegatedToolDenial(role, name, params, threadId);
    if (denial !== undefined) return yield* denial;
  }
  if (
    name === "ec_pending_request" &&
    access.isIndependentReviewer &&
    params.threadId !== undefined &&
    params.threadId !== threadId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Independent Reviewer threads can only use pending requests in their own thread (zero-chat-context isolation policy).",
    });
  }
  if (!roles.includes("planner") || !taskControlTools.has(name)) return;

  const { taskId, taskIds } = params as { taskId?: NodeId; taskIds?: readonly string[] };
  const ids = taskIds?.map((id) => NodeId.make(id)) ?? (taskId === undefined ? [] : [taskId]);
  const failure = new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `The delegated planner role can only use ${name} for its own local Inspector tasks.`,
  });
  if (ids.length === 0) return yield* failure;
  const { subagents } = yield* threads.value
    .getThreadRecords(threadId, ["subagents"], { subagentIds: ids })
    .pipe(Effect.mapError(() => failure));
  if (
    !ids.every((id) =>
      subagents.some(
        (task) =>
          task.id === id &&
          task.threadId === threadId &&
          task.origin === "app_owned" &&
          task.remoteChild === undefined &&
          isLeafInspectorTask(task),
      ),
    )
  )
    return yield* failure;
});

type ToolAccessThreads =
  | Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">
  | Pick<ThreadManagementService.ThreadManagementService["Service"], "getThreadRecords">;

/**
 * Side-effect-free check matching `checkDelegatedToolAccess` and `loadReadableThread` self-read
 * rules before emitting a tool-call reference instead of inline text. Fails closed when unproven.
 */
export const canDelegatedCallerReadReference = Effect.fn(
  "McpToolAccess.canDelegatedCallerReadReference",
)(function* (input: {
  readonly callerThreadId: ThreadId;
  readonly threads: ToolAccessThreads;
  readonly caller?: Pick<OrchestrationV2ThreadShell, "id" | "title" | "lineage" | "delegatedFrom">;
  readonly target:
    | { readonly tool: "ec_thread_read"; readonly threadId: ThreadId }
    | { readonly tool: "task_status"; readonly taskId: NodeId };
}): Effect.fn.Return<boolean> {
  const lineageDenied = () =>
    new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Unable to verify the caller's delegated role.",
    });
  const readLineage = <K extends ProjectionStore.ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionStore.ProjectionRecordFilter,
  ): Effect.Effect<ProjectionStore.ProjectionRecords<K>, OrchestratorMcpFailure> => {
    const read: Effect.Effect<
      ProjectionStore.ProjectionRecords<K>,
      ProjectionStore.ProjectionStoreV2Error | Orchestrator.OrchestratorV2Error
    > = input.threads.getThreadRecords(threadId, fields, filter);
    return Effect.mapError(read, () => lineageDenied());
  };
  const lineageThreads = {
    getThreadRecords: readLineage,
  } as unknown as Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getThreadRecords"
  >;
  const callerScope: McpInvocationContext.McpThreadCaller = {
    threadId: input.callerThreadId,
    providerSessionId: "",
    providerInstanceId: "" as McpInvocationContext.McpThreadCaller["providerInstanceId"],
  };
  const access = yield* resolveDelegatedLineageAccess(
    { thread: callerScope },
    lineageThreads,
    input.caller,
  ).pipe(Effect.option);
  if (Option.isNone(access)) return false;
  const { roles, isIndependentReviewer } = access.value;
  const { target } = input;
  const params: DelegatedToolParams & { readonly taskId?: NodeId } =
    target.tool === "ec_thread_read" ? { threadId: target.threadId } : { taskId: target.taskId };
  for (const role of roles) {
    if (delegatedToolDenial(role, target.tool, params, input.callerThreadId) !== undefined) {
      return false;
    }
  }
  if (target.tool === "ec_thread_read") {
    return !isIndependentReviewer || target.threadId === input.callerThreadId;
  }
  if (!roles.includes("planner")) return true;
  const records = yield* readLineage(input.callerThreadId, ["subagents"], {
    subagentIds: [target.taskId],
  }).pipe(Effect.option);
  if (Option.isNone(records)) return false;
  return records.value.subagents.some(
    (task) =>
      task.id === target.taskId &&
      task.threadId === input.callerThreadId &&
      task.origin === "app_owned" &&
      task.remoteChild === undefined &&
      isLeafInspectorTask(task),
  );
});

/**
 * Every tool that takes a linked environment runs there the same way: its
 * declaration checks the caller here, and the same call goes to the other
 * environment, which checks the rest. The handler here never sees
 * `environmentId`, so it cannot leak into what it writes.
 */
const routed = Effect.fn("McpToolAccess.routed")(function* <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
  declarations: Handlers<Tools>,
  checked: Toolkit.HandlersFrom<Tools>,
) {
  // Optional so toolkits that never leave this environment build without it.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const handlers: Record<string, unknown> = { ...checked };
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const tool = toolkit.tools[name];
    if (tool === undefined) continue;
    const remote = remoteCheckOf(declaration);
    if (
      remote === undefined &&
      Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen) !==
        McpInvocationContext.hiddenFromOutsideClients
    )
      return yield* Effect.die(
        `${name} acts as its calling thread, so outside clients must not be offered it.`,
      );
    const here = handlers[name] as (
      params: object,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    if (!takesLinkedEnvironment(tool)) {
      handlers[name] = (params: object) =>
        Effect.andThen(checkDelegatedToolAccess(threads, name, params), () => here(params));
      continue;
    }
    const forwarded = forwardedOf(declaration) as
      | Forwarded<object, unknown, Tool.Failure<Tools[keyof Tools]>, never>
      | undefined;
    if (remote === undefined)
      return yield* Effect.die(
        `${name} takes a linked environment, but it acts as its calling thread, which is here.`,
      );
    handlers[name] = ({ environmentId, ...params }: { readonly environmentId?: EnvironmentId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const target = PeerForwarding.remoteTarget(scope, environmentId);
        const linkedThreadContent =
          target !== undefined &&
          (name === "ec_thread_read" ||
            name === "ec_thread_search" ||
            name === "ec_pending_request");
        yield* checkDelegatedToolAccess(threads, name, params, linkedThreadContent);
        if (target === undefined) return yield* here(params);
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        yield* (remote as RemoteCheck<typeof params>)(params);
        if (Option.isNone(forwarding)) return yield* linksUnavailable;
        const result = yield* forwarding.value.call(scope, tool, target, {
          ...params,
          environmentId,
        });
        return forwarded === undefined ? result : yield* forwarded(params, target, result);
      });
  }
  return handlers as Toolkit.HandlersFrom<Tools>;
});

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  // Checked as soon as they are given, so a forged declaration fails here.
  const withDeclarations = (declarations: Handlers<Tools>) =>
    routed(toolkit, declarations, checkedHandlers(declarations));
  return handlersLayer(
    toolkit.toLayer(
      Effect.isEffect(build) ? Effect.flatMap(build, withDeclarations) : withDeclarations(build),
    ),
  );
};
