import * as Digest from "effect/crypto/Digest";
import { stableStringify } from "@egresscode/shared/relaySigning";
import {
  CommandId,
  AgentTeamSlot,
  EnvironmentId,
  NodeId,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  SpecialistAgentRoleId,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type ProjectId,
  type ProviderInstanceId,
  ProviderDriverKind,
  RunId,
  ThreadId,
} from "@egresscode/contracts";
import * as KeyedLock from "@egresscode/shared/KeyedLock";
import {
  isExplicitBillingProviderDriver,
  resolveProviderBillingDriver,
} from "@egresscode/shared/usageLimits";
import { derive } from "@egresscode/provider-core/server/IdAllocator";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import { withExecutedModelNote } from "@egresscode/provider-core/server/subagentProjection";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  plannerDelegationModes,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
} from "../mcp/delegatedTaskModes.ts";
import {
  AuthenticatedDelegation,
  RecordedRemoteAdmission,
  type DelegationBinding,
  delegationMatchesOpening,
} from "../orchestration-v2/Orchestrator.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { getToolRefusalProvenance } from "./PeerMcpClient.ts";

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "ec/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

export const remoteDelegationCommandId = (namespace: string, key: string) =>
  CommandId.make(
    `command:mcp:${encodeURIComponent(namespace)}:remote-delegate:${encodeURIComponent(key)}`,
  );

export const DelegatedTaskBrief = Schema.Struct({
  configuredRoleBrief: Schema.optional(Schema.String),
  teammateId: Schema.optional(Schema.String),
  resolvedSpecialistRole: Schema.optional(SpecialistAgentRoleId),
});

const AdmissionRegistration = Schema.Struct({
  teamThreadId: ThreadId,
  claimedChecklistItemId: Schema.optional(Schema.String),
});
export type AdmissionRollback = (
  registration: typeof AdmissionRegistration.Type,
) => Effect.Effect<void, OrchestratorMcpFailure>;

interface AdmissionLifecycle {
  readonly registration?: typeof AdmissionRegistration.Type | undefined;
  readonly prepare: Effect.Effect<void, OrchestratorMcpFailure>;
  readonly rollback: AdmissionRollback;
  readonly materialize: (
    brief: typeof DelegatedTaskBrief.Type,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
}

const admissionProof = {
  attemptId: Schema.optional(Schema.String),
  brief: Schema.optional(DelegatedTaskBrief),
};
const RemoteAdmission = Schema.Struct({
  ...admissionProof,
  requestFingerprint: Schema.optional(Schema.String),
  grantId: Schema.optional(Schema.String),
  refused: Schema.optional(Schema.Literal(true)),
  registration: Schema.optional(AdmissionRegistration),
  threadId: ThreadId,
  runId: RunId,
  parentNodeId: NodeId,
  teamSlot: Schema.optional(AgentTeamSlot),
  environmentId: EnvironmentId,
  publicTask: Schema.optional(Schema.String),
  launch: ProjectToolkit.tools.ec_thread_launch.parametersSchema.mapFields((fields) => ({
    ...fields,
    message: Schema.String,
  })),
  title: Schema.optional(Schema.String),
  completionWake: Schema.Literals(["always", "settled_only"]),
});
const RecordedRequest = Schema.Struct({
  ...admissionProof,
  recorded: Schema.Literal(true),
  grantId: Schema.optional(Schema.String),
  requestFingerprint: Schema.String,
});
const admissionJson = Schema.fromJsonString(Schema.Union([RemoteAdmission, RecordedRequest]));

/**
 * `delegate_task` to a linked environment. The task's child is an ordinary
 * thread there, launched through the link; the parent here records the task
 * like a local one, without a child thread, and a follower completes it when
 * the thread there ends, so the parent wakes as it would for a local child.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly pendingRunId: (
      scope: ThreadScope,
      commandId: CommandId,
      request: OrchestratorMcpDelegateTaskInput,
      rollback?: AdmissionRollback,
    ) => Effect.Effect<RunId | undefined, OrchestratorMcpFailure>;
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly resolvedSpecialistRole?: SpecialistAgentRoleId | undefined;
        readonly configuredRoleBrief?: string | undefined;
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
      originalRequest?: OrchestratorMcpDelegateTaskInput,
      replayOnly?: boolean,
      lifecycle?: AdmissionLifecycle,
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * A `ec_thread_send` there that started or queued a run on the thread of
     * one of this thread's tasks that has its result: like a follow-up to a
     * finished child here, that run is a new task, whose id the send returns.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId">,
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * task that already has its result keeps it; its thread there is still
     * stopped, as cancelling a local task stops follow-up work on its child.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("ec/peer/RemoteDelegation") {}

/** The other side refused because the thread there runs above this caller's modes. */
const isModeRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied";

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const make = Effect.gen(function* () {
  const followRetry = yield* FollowRetrySchedule;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const digest = yield* Digest.Digest;
  const requestFingerprint = (scope: ThreadScope, input: OrchestratorMcpDelegateTaskInput) =>
    digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(
          stableStringify({
            namespace: scope.requestNamespace,
            environment: scope.environmentId,
            thread: scope.thread,
            clientSessionId: scope.client?.sessionId,
            input,
          }),
        ),
      )
      .pipe(Effect.orDie);
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const admissions = yield* KeyValueStore.KeyValueStore;
  const sql = yield* SqlClient.SqlClient;
  const launches = yield* KeyedLock.make<CommandId>();

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's ec_project_list does.
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities.resolve(here.workspaceRoot))?.canonicalKey;
    if (key === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const matches: Array<{ readonly id: ProjectId; readonly title: string }> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.ec_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.ec_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      matches.push(
        ...listed.projects.filter((project) => project.repositoryIdentity?.canonicalKey === key),
      );
      cursor = listed.nextCursor;
    }
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${key}). Pass target.projectId; ec_project_list with this environmentId lists them. To bring the repository there, use ec_project_clone and then ec_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  /** The instance there for this request, enforcing explicit OpenAI account selection from destination capabilities. */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind | undefined;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
      readonly inheritedDriver: ProviderDriverKind | null;
    },
  ) {
    const { providers } = yield* forwarding.call(scope, RemoteCapabilitiesTool, environmentId, {});
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (
        requested.driverKind !== undefined &&
        named !== undefined &&
        named.driverKind !== requested.driverKind
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      const remoteDriver = resolveProviderBillingDriver(
        {
          providerInstanceId: requested.providerInstanceId,
          driverKind: requested.driverKind,
        },
        { providers },
      );
      if (
        isExplicitBillingProviderDriver(remoteDriver) &&
        (named === undefined || !named.canRunChildTask)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "provider_unavailable",
          message: `OpenAI provider instance ${requested.providerInstanceId} is unavailable on the linked environment.`,
        });
      }
      return {
        instanceId: requested.providerInstanceId,
        driverKind: named?.driverKind ?? requested.driverKind,
      };
    }
    if (requested.driverKind !== undefined) {
      if (isExplicitBillingProviderDriver(requested.driverKind)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Explicitly pass target.providerInstanceId for driver openai on the linked environment; driver-only selection cannot choose a billed OpenAI account.",
        });
      }
      const candidates = providers.filter(
        (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
      );
      const chosen =
        candidates.find(
          (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
        ) ?? candidates[0];
      if (chosen === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "provider_unavailable",
          message: `No instance of driver ${requested.driverKind} there can run a child task. orchestrator_capabilities with this environmentId lists its providers.`,
        });
      }
      return { instanceId: chosen.providerInstanceId, driverKind: chosen.driverKind };
    }
    const inheritedRemote = providers.find(
      (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
    );
    const remoteInheritedDriver = resolveProviderBillingDriver(requested.inheritedInstanceId, {
      providers,
    });
    if (
      isExplicitBillingProviderDriver(remoteInheritedDriver) ||
      isExplicitBillingProviderDriver(requested.inheritedDriver)
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Implicit remote delegation cannot inherit billed OpenAI provider instance ${requested.inheritedInstanceId}; pass target.providerInstanceId explicitly.`,
      });
    }
    if (remoteInheritedDriver === null && requested.inheritedDriver === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Implicit remote delegation cannot verify billing driver for provider instance ${requested.inheritedInstanceId}; pass target.providerInstanceId explicitly.`,
      });
    }
    return {
      instanceId: requested.inheritedInstanceId,
      driverKind: inheritedRemote?.driverKind,
    };
  });

  const admissionMismatch = () =>
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The saved linked admission does not match this caller and request.",
    });

  const readAdmission = Effect.fn("RemoteDelegation.readAdmission")(function* (
    commandId: CommandId,
    fingerprint?: string,
  ) {
    const saved = yield* admissions.get(commandId).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to read the linked admission.",
          }),
      ),
    );
    if (saved === undefined) return undefined;
    const admission = yield* Schema.decodeEffect(admissionJson)(saved).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to decode the linked admission.",
          }),
      ),
    );
    if (fingerprint !== undefined && admission.requestFingerprint !== fingerprint)
      return yield* admissionMismatch();
    return admission;
  });

  const admitLaunch = Effect.fn("RemoteDelegation.admitLaunch")(function* (
    commandId: CommandId,
    proposed: typeof RemoteAdmission.Type & { readonly requestFingerprint: string },
    binding: DelegationBinding | undefined,
    lifecycle: AdmissionLifecycle | undefined,
  ) {
    // The reservation and roster read share the writer transaction with steer receipts.
    // Forwarding starts after commit. A lost response reuses the original destination and prompt.
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* readAdmission(commandId, proposed.requestFingerprint);
          if (existing && "recorded" in existing)
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The linked task was recorded. Retry to read its result.",
            });
          if (existing?.refused)
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The refused linked admission still needs cleanup.",
            });
          if (existing) return { admitted: existing, retry: true };
          if (
            !(yield* delegationMatchesOpening(
              projections,
              commandId,
              proposed.threadId,
              proposed.runId,
              binding,
            )) ||
            (yield* projections.hasRunInterruptRequest(proposed.threadId, proposed.runId))
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "parent_not_active",
              message:
                "The parent run or selected team changed before linked delegation. Retry with the current team.",
            });
          }
          yield* admissions.set(commandId, yield* Schema.encodeEffect(admissionJson)(proposed));
          if (lifecycle) yield* lifecycle.prepare;
          return { admitted: proposed, retry: false };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "OrchestratorMcpFailure"
            ? cause
            : new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to reserve the linked launch.",
              }),
        ),
      );
  });

  // An old lookup can finish after the same request key was corrected and reserved again.
  const withCurrentAdmission = Effect.fn("RemoteDelegation.withCurrentAdmission")(function* (
    commandId: CommandId,
    admitted: typeof RemoteAdmission.Type,
    update: (
      current: typeof RemoteAdmission.Type,
    ) => Effect.Effect<
      void,
      | OrchestratorMcpFailure
      | KeyValueStore.KeyValueStoreError
      | ProjectionStore.ProjectionStoreV2Error
      | Schema.SchemaError
    >,
  ) {
    if (admitted.requestFingerprint === undefined) return;
    const fingerprint = admitted.requestFingerprint;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readAdmission(commandId, fingerprint);
          if (!current || current.attemptId !== admitted.attemptId)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The linked admission has changed.",
            });
          if (!("recorded" in current)) yield* update(current);
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "OrchestratorMcpFailure"
            ? cause
            : new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to update the linked admission.",
              }),
        ),
      );
  });

  const finishRefusedAdmission = (
    commandId: CommandId,
    admitted: typeof RemoteAdmission.Type,
    rollback: AdmissionRollback | undefined,
  ) =>
    withCurrentAdmission(commandId, admitted, (current) =>
      Effect.gen(function* () {
        if (!current.refused) return;
        if (current.registration) {
          if (!rollback)
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The refused linked admission needs team registration cleanup.",
            });
          yield* rollback(current.registration);
        }
        yield* admissions.remove(commandId);
      }),
    );

  const pendingRunId: RemoteDelegation["Service"]["pendingRunId"] = Effect.fn(
    "RemoteDelegation.pendingRunId",
  )(function* (scope, commandId, request, rollback) {
    const saved = yield* readAdmission(commandId);
    if (!saved) return undefined;
    if ("runId" in saved && saved.refused) {
      if (rollback && saved.threadId === scope.thread.threadId)
        yield* finishRefusedAdmission(commandId, saved, rollback);
      return undefined;
    }
    if (saved.requestFingerprint !== (yield* requestFingerprint(scope, request)))
      return yield* admissionMismatch();
    return "runId" in saved ? saved.runId : undefined;
  });

  const forwardAdmitted = Effect.fn("RemoteDelegation.forwardAdmitted")(function* (
    scope: ThreadScope,
    commandId: CommandId,
    admitted: typeof RemoteAdmission.Type,
    requestTask: string,
    isRetry: boolean,
    lifecycle: AdmissionLifecycle | undefined,
  ) {
    const { projectId, clientRequestId, modelSelection } = admitted.launch;
    if (!admitted.grantId || !projectId || !clientRequestId || !modelSelection)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "This admission cannot be reconciled with its original link.",
      });
    const operation: Effect.Effect<
      Pick<
        Tool.Success<typeof ProjectToolkit.tools.ec_thread_launch>,
        "threadId" | "runId" | "modelSelection"
      >,
      OrchestratorMcpFailure
    > = isRetry
      ? forwarding
          .call(scope, ProjectToolkit.tools.ec_thread_launch_lookup, admitted.environmentId, {
            projectId,
            clientRequestId,
            runtimeMode: admitted.launch.runtimeMode,
            interactionMode: admitted.launch.interactionMode,
          })
          .pipe(Effect.map((receipt) => ({ ...receipt, modelSelection })))
      : forwarding.call(
          scope,
          ProjectToolkit.tools.ec_thread_launch,
          admitted.environmentId,
          admitted.launch,
        );
    const materialize = withCurrentAdmission(commandId, admitted, (current) =>
      current.refused
        ? Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The linked admission has changed.",
            }),
          )
        : admitted.brief && lifecycle
          ? lifecycle.materialize(admitted.brief)
          : Effect.void,
    );
    const launched = yield* operation.pipe(
      Effect.provideService(PeerLinks.ExpectedGrant, admitted.grantId),
      Effect.tapError((error) => {
        if (isRetry) return Effect.void;
        const provenance = getToolRefusalProvenance(error);
        // PeerForwarding also rejects a mode above the link's access locally, before sending.
        const refusedBeforeAcceptance =
          (provenance === undefined && isModeRefusal(error)) ||
          (provenance === "confirmed" &&
            (error.code === "model_unavailable" ||
              isModeRefusal(error) ||
              error.code === "invalid_request" ||
              error.code === "capability_denied"));
        if (!refusedBeforeAcceptance) return materialize.pipe(Effect.ignoreCause({ log: true }));
        return withCurrentAdmission(commandId, admitted, (current) =>
          Effect.gen(function* () {
            const parent = yield* projections.getRun(current.threadId, current.runId);
            if (
              parent === undefined ||
              !ThreadManagement.isActiveRun(parent) ||
              (yield* projections.hasRunInterruptRequest(current.threadId, current.runId))
            ) {
              return;
            }
            // Keep the verdict committed even if file cleanup or admission deletion fails.
            yield* admissions.set(
              commandId,
              yield* Schema.encodeEffect(admissionJson)({ ...current, refused: true }),
            );
          }),
        ).pipe(
          Effect.andThen(
            finishRefusedAdmission(commandId, admitted, lifecycle?.rollback).pipe(
              Effect.ignoreCause({ log: true }),
            ),
          ),
          Effect.uninterruptible,
        );
      }),
    );
    yield* materialize;
    const link = yield* links.get(admitted.environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const remoteChild: OrchestrationV2RemoteTaskChild = {
      environmentId: admitted.environmentId,
      threadId: launched.threadId,
      label: link?.label ?? admitted.environmentId,
      title: admitted.launch.title,
      ...(launched.runId === null ? {} : { runId: launched.runId }),
    };
    const recorded = yield* threads
      .dispatch({
        type: "delegated_task.remote.request",
        commandId,
        parentThreadId: scope.thread.threadId,
        parentRunId: admitted.runId,
        parentNodeId: admitted.parentNodeId,
        ...(admitted.teamSlot === undefined ? {} : { teamSlot: admitted.teamSlot }),
        // Older reservations recover public text only from the fingerprint-checked request.
        task: admitted.publicTask ?? requestTask,
        ...(admitted.title === undefined ? {} : { title: admitted.title }),
        // The driver runs there; this side only labels the task with it.
        driver: ProviderDriverKind.make("remote"),
        modelSelection: launched.modelSelection,
        remoteChild,
        completionWake: admitted.completionWake,
      })
      .pipe(
        Effect.provideService(RecordedRemoteAdmission, {
          commandId,
          threadId: admitted.threadId,
          runId: admitted.runId,
          parentNodeId: admitted.parentNodeId,
        }),
        // The cause goes to the log; the caller learns only that recording failed.
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.record-failed", {
            parentThreadId: scope.thread.threadId,
            cause,
          }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the delegated task.",
            }),
        ),
        // Compensate only a fresh launch. A lookup may find a thread already running later work.
        Effect.tapError(() =>
          isRetry
            ? Effect.void
            : stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
                Effect.ignoreCause({ log: true }),
              ),
        ),
      );
    const taskEvent = recorded.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated",
    );
    const taskId =
      taskEvent?.event.type === "subagent.updated"
        ? taskEvent.event.payload.id
        : // A replayed request recorded the task the first time.
          yield* readTask(scope.thread.threadId, derive.delegatedTaskNode({ commandId })).pipe(
            Effect.map(({ task }) =>
              task?.remoteChild?.environmentId === admitted.environmentId &&
              task.remoteChild.threadId === launched.threadId
                ? task.id
                : undefined,
            ),
            Effect.orElseSucceed(() => undefined),
          );
    if (taskId === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The delegated task was not recorded.",
      });
    }
    yield* followOne(scope.thread.threadId, taskId).pipe(Effect.forkIn(followers));
    if (admitted.requestFingerprint !== undefined) {
      const recordedAdmission = yield* Schema.encodeEffect(admissionJson)({
        recorded: true,
        attemptId: admitted.attemptId,
        brief: admitted.brief,
        grantId: admitted.grantId,
        requestFingerprint: admitted.requestFingerprint,
      }).pipe(Effect.orDie);
      yield* withCurrentAdmission(commandId, admitted, (current) =>
        current.refused ? Effect.void : admissions.set(commandId, recordedAdmission),
      ).pipe(Effect.ignoreCause({ log: true }));
    }
    return { taskId };
  });

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input, originalRequest = input, replayOnly = false, lifecycle) {
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const commandId = remoteDelegationCommandId(scope.requestNamespace, key);
      const plannedId = derive.delegatedTaskNode({ commandId });
      const fingerprint = yield* requestFingerprint(scope, originalRequest);
      const pending = yield* readAdmission(commandId, fingerprint);
      if (replayOnly && pending === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The original linked admission is no longer pending.",
        });
      const existing = yield* readTask(scope.thread.threadId, plannedId).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to read the linked task.",
            }),
        ),
      );
      if (existing.task?.id === plannedId && existing.task.remoteChild) {
        if (replayOnly) {
          // Another retry can record the child while this caller waits for the command lock.
          const child = existing.task.remoteChild;
          if (!pending?.grantId)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "This admission cannot be reconciled with its original link.",
            });
          yield* forwarding
            .readThread(scope, child.environmentId, {
              threadId: child.threadId,
              limit: 1,
              runLimit: 1,
              maxCharsPerItem: 1,
            })
            .pipe(Effect.provideService(PeerLinks.ExpectedGrant, pending.grantId));
        }
        return { taskId: existing.task.id };
      }
      if (pending && "runId" in pending && pending.refused)
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The refused linked admission still needs cleanup.",
        });
      if (pending && "runId" in pending)
        return yield* forwardAdmitted(
          scope,
          commandId,
          pending,
          originalRequest.task,
          true,
          lifecycle,
        );
      if (pending)
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Unable to find the recorded linked task.",
        });
      const parent = yield* threads
        .getThreadRecords(scope.thread.threadId, ["runs", "providerThreads"])
        .pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "thread_not_found",
                message: "The calling thread was not found.",
              }),
          ),
        );
      const parentRun = parent.runs
        .filter(ThreadManagement.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Delegated tasks require an active run owned by this MCP provider session.",
        });
      }
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
      if (input.role === "inspector" && input.resolvedSpecialistRole !== "performance-specialist") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Leaf Inspector delegation uses the parent environment.",
        });
      }
      // A worktree there would branch from a commit this checkout has and the
      // other may not, so a remote task runs in that project's checkout.
      if (input.isolation === "worktree") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            'A task in a linked environment runs in that project\'s checkout; isolation "worktree" is not supported there. Omit isolation, or use ec_thread_launch with environmentId and a worktree workspaceStrategy.',
        });
      }
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      const inherited = parent.thread.modelSelection;
      const localSettings = Option.isSome(serverSettings)
        ? yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const localProviders = Option.isSome(providerRegistry)
        ? yield* providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const threadDriver = parent.providerThreads.findLast(
        (thread) => thread.providerInstanceId === inherited.instanceId,
      )?.driver;
      const inheritedDriver = resolveProviderBillingDriver(
        { instanceId: inherited.instanceId, driver: threadDriver },
        { providers: localProviders, settings: localSettings },
      );
      const { instanceId, driverKind: resolvedDriverKind } = yield* resolveRemoteInstance(
        scope,
        target.environmentId,
        {
          driverKind: target.driverKind,
          providerInstanceId: target.providerInstanceId,
          inheritedInstanceId: inherited.instanceId,
          inheritedDriver,
        },
      );
      const canInheritModel =
        instanceId === inherited.instanceId &&
        (!isExplicitBillingProviderDriver(resolvedDriverKind) ||
          isExplicitBillingProviderDriver(inheritedDriver));
      const model = target.model ?? (canInheritModel ? inherited.model : undefined);
      if (model === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass target.model from orchestrator_capabilities with this environmentId.",
        });
      }
      const options =
        target.options ??
        (instanceId === inherited.instanceId && model === inherited.model
          ? inherited.options
          : undefined);
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.role === "planner"
          ? plannerDelegationModes(input).interactionMode
          : input.interactionMode === undefined || input.interactionMode === "inherit"
            ? undefined
            : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      const projectId = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
      );
      const task = taskPrompt(input);
      const title = input.title ?? parent.thread.title;
      const binding = yield* AuthenticatedDelegation;
      const { admitted, retry } = yield* admitLaunch(
        commandId,
        {
          threadId: scope.thread.threadId,
          runId: parentRun.id,
          requestFingerprint: fingerprint,
          attemptId: yield* random.uuidV4(),
          registration: lifecycle?.registration,
          brief: {
            configuredRoleBrief: input.configuredRoleBrief,
            teammateId: input.teammateId,
            resolvedSpecialistRole: input.resolvedSpecialistRole,
          },
          grantId: yield* links.grantId(target.environmentId).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: cause.message,
                }),
            ),
          ),
          parentNodeId,
          ...(binding?.slot === undefined ? {} : { teamSlot: binding.slot }),
          environmentId: target.environmentId,
          publicTask: originalRequest.task,
          launch: {
            projectId,
            title,
            modelSelection: {
              instanceId,
              model,
              ...(options === undefined ? {} : { options }),
            },
            ...(runtimeMode === undefined ? {} : { runtimeMode }),
            ...(interactionMode === undefined ? {} : { interactionMode }),
            message: task,
            clientRequestId: `delegate:${scope.thread.threadId}:${key}`,
            // The thread there shows it is this thread's subagent, with a way back.
            delegatedFrom: {
              environmentId: hereId,
              threadId: parent.thread.id,
              title: parent.thread.title,
            },
          },
          ...(input.title === undefined ? {} : { title: input.title }),
          completionWake: input.mode === "wait" ? "settled_only" : "always",
        },
        binding,
        lifecycle,
      );
      return yield* forwardAdmitted(
        scope,
        commandId,
        admitted,
        originalRequest.task,
        retry,
        lifecycle,
      );
    },
    (effect, scope, input) =>
      input.clientRequestId === undefined
        ? effect
        : launches.withLock(
            remoteDelegationCommandId(scope.requestNamespace, input.clientRequestId),
            effect,
          ),
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      // A steer joins a run that is already some task's, or no one's.
      if (scope.thread === undefined || (sent.delivery !== "started" && sent.delivery !== "queued"))
        return sent;
      const parentThreadId = scope.thread.threadId;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"])
        .pipe(Effect.orElseSucceed(() => undefined));
      const isThere = (task: OrchestrationV2Subagent) =>
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const finished = parent?.subagents.find((task) => isThere(task) && task.result !== null);
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        finished?.remoteChild === undefined ||
        finished.model === null ||
        parentRun === null ||
        parentRun.rootNodeId === null
      )
        return sent;
      // The message id there is the send's, so a retry that reached the same send records once.
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}`,
      );
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task: request.message,
          ...(finished.title === null ? {} : { title: finished.title }),
          driver: finished.driver,
          modelSelection: { instanceId: finished.providerInstanceId, model: finished.model },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: finished.remoteChild.label,
            runId: sent.runId,
          },
          completionWake: "always",
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.followup-record-failed", {
              parentThreadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  request.clientRequestId === undefined
                    ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
                    : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
              }),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId)
                    ?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) return sent;
      yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
      return { ...sent, taskId };
    },
  );

  /**
   * Completes `task` here with its thread there's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    executedModel?: string,
  ) {
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(executedModel === undefined ? {} : { executedModel }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => (task?.result != null ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /**
   * Stops the task's own thread there as its Stop button does: its running turn, queued
   * messages, pull request watches and delegated tasks. `key` names the stop (the follower
   * sends one, each cancel its own), and each is recorded there once however often it is sent.
   */
  const stopThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) =>
    forwarding
      .interruptThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        stop: true,
        ...(reason === undefined ? {} : { reason }),
        clientRequestId: `${key}:${remote.threadId}`,
      })
      .pipe(Effect.asVoid);

  /**
   * A completed run's report is selected there. Older peers return a timeline page
   * instead; failed runs still prefer their own activity error over earlier replies.
   */
  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed = false,
    completed = true,
    supportsRunResult = false,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    let afterPosition: number | undefined;
    let run: OrchestratorMcpThreadRun | undefined;
    let remainingItems = 0;
    let tailProbed = false;
    while (true) {
      const resultRunId = supportsRunResult && afterPosition === undefined ? runId : null;
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        ...(resultRunId === null ? {} : { resultRunId }),
        view: failed ? "activity" : "messages",
        limit: 100,
        runLimit: resultRunId === null ? 50 : 1,
        // Keep the first and expected final activity pages whole. A result on a
        // middle page then needs an extra text read after the scan.
        maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
        ...(afterPosition === undefined ? {} : { afterPosition }),
      });
      if (resultRunId !== null && read.runResult !== undefined) {
        const result = read.runResult;
        let text = result.text;
        let textOffset = result.nextTextOffset;
        while (textOffset !== null) {
          const rest = yield* forwarding.readThread(scope, remote.environmentId, {
            threadId: remote.threadId,
            resultRunId,
            textOffset,
            limit: 1,
            runLimit: 1,
            maxCharsPerItem: 20_000,
          });
          const part = rest.runResult;
          if (
            part === undefined ||
            part.messageId !== result.messageId ||
            part.turnItemId !== result.turnItemId ||
            (part.nextTextOffset !== null && part.nextTextOffset <= textOffset)
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The linked run's report changed while it was being read.",
            });
          }
          text += part.text;
          textOffset = part.nextTextOffset;
        }
        return { text, executedModel: result.executedModel ?? undefined };
      }
      run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
      reply =
        read.items.findLast(
          (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
        ) ?? reply;
      if (failed) {
        error =
          read.items.findLast(
            (item) => item.type === "error" && (runId === null || item.runId === runId),
          ) ?? error;
      }
      if (!read.hasMore || read.nextPosition === null) break;
      if (!failed && completed && !tailProbed) {
        tailProbed = true;
        const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
        if (tailPosition > read.nextPosition) {
          const tail = yield* forwarding.readThread(scope, remote.environmentId, {
            threadId: remote.threadId,
            view: "messages",
            limit: 100,
            maxCharsPerItem: 20_000,
            afterPosition: tailPosition,
          });
          const tailReply = tail.items.findLast(
            (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
          );
          if (!tail.hasMore && tailReply !== undefined) {
            reply = tailReply;
            break;
          }
        }
      }
      afterPosition = read.nextPosition;
      remainingItems = read.thread.itemCount - afterPosition - 1;
    }
    reply = error ?? reply;
    const executedModel = run?.executedModel ?? undefined;
    if (reply === undefined) return { text: undefined, executedModel };
    let text = reply.text ?? "";
    let textOffset = reply.textTruncated ? (reply.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        itemId: reply.itemId,
        textOffset,
        maxCharsPerItem: 20_000,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return {
      text: run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel),
      executedModel,
    };
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined) return error.message;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** A task's thread there that ended without a reply. */
  const noReply = "(The thread in the linked environment ended without a reply.)";

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. A revoked, expired or forgotten link, or a thread or run gone there,
   * fails the task with nothing left to stop; repeated defects here fail it too. Anything else
   * (the other machine asleep, a dropped route) is retried with back-off, and so is completing.
   */
  const follow = (parentThreadId: ThreadId, taskId: NodeId): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId).pipe(
        Effect.tap(noDefect),
        // `false` means it is still running there: follow again straight away.
        Effect.repeat({ while: (done) => !done }),
        Effect.catchTags({
          OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
            const reason = yield* finalReason(parentThreadId, taskId, error);
            if (reason === undefined) return yield* error;
            // Gone there, or no link to reach it by: nothing left to stop there.
            const { task } = yield* readTask(parentThreadId, taskId);
            const stopCount = task?.remoteChild?.stopCount;
            yield* complete(parentThreadId, taskId, "failed", reason, "stopped", stopCount);
          }),
        }),
        Effect.tapError(() => noDefect),
        Effect.tapDefect(() =>
          Effect.sync(() => {
            defects += 1;
          }),
        ),
        failOnDefect,
        Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
        Effect.catch(
          Effect.fn("RemoteDelegation.followGaveUp")(
            function* () {
              const { task } = yield* readTask(parentThreadId, taskId);
              const remote = task?.remoteChild;
              // A task with its result keeps it; completing it again would owe another stop there.
              if (remote === undefined || task?.result !== null) return;
              const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
              yield* complete(parentThreadId, taskId, "failed", result, undefined);
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.ignoreCause({ log: true }),
      );
    });

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
        // Named for its run too: a follow-up task shares the thread there and counts its own stops.
        const key = remote.runId === undefined ? count : `${count}:${remote.runId}`;
        yield* stopThere(scope, remote, key).pipe(
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchIf(isModeRefusal, (error) =>
            Effect.logWarning("A linked environment refused to stop a delegated task", {
              taskId,
              reason: error.message,
            }),
          ),
        );
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(task.status),
          task.result,
          "stopped",
          remote.stopCount,
        );
        return yield* settled(parentThreadId, taskId);
      }
      return true;
    }
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const waited = yield* forwarding
      .waitForThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        ...(remote.runId === undefined ? {} : { runId: remote.runId }),
        timeoutMs: FOLLOW_WAIT_MS,
        // A thread there whose run ended may still be waiting on its own
        // tasks to wake it for the answer, which a task here waits for too.
        // An older peer ignores this and reports the run alone.
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    if (waited.timedOut) return false;
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      const reply = yield* lastReply(scope, remote, null);
      yield* complete(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        reply.text ?? "The thread in the linked environment has no run to follow.",
        "ran-out",
      );
      return yield* settled(parentThreadId, taskId);
    }
    if (!isTerminal(waited.status)) return false;
    // A later run's answer there may be another open follow-up's, or its restart, which no run id
    // here names; concurrent sends may record here out of their order there. Then this task's
    // answer is its own run's latest restart, the one waited on.
    const sharedThread =
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      ));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    const result = yield* lastReply(
      scope,
      remote,
      resultRun.runId,
      resultRun.status === "failed",
      resultRun.status === "completed",
      resultRun.status === "completed" && waited.supportsRunResult === true,
    );
    yield* complete(
      parentThreadId,
      taskId,
      terminalStatus(resultRun.status),
      result.text ?? noReply,
      "ran-out",
      undefined,
      result.executedModel,
    );
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<NodeId, { again: boolean }>();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (parentThreadId: ThreadId, taskId: NodeId) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        running.again = true;
        return Effect.void;
      }
      const state = { again: false };
      following.set(taskId, state);
      return follow(parentThreadId, taskId).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const { reason } = input;
      const there = followScope(scope.thread, remote);
      // A later cancel stops what started there since; a retry of this one, nothing new.
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      if (task.result !== null) {
        // Best effort: the result stands whether or not the stop gets there.
        yield* stopThere(there, remote, key, reason).pipe(
          Effect.andThen(
            complete(
              task.threadId,
              task.id,
              terminalStatus(task.status),
              task.result,
              "stopped",
              remote.stopCount,
            ),
          ),
          Effect.ignoreCause({ log: true }),
        );
        return {
          taskId: task.id,
          status:
            task.status === "completed" || task.status === "failed" || task.status === "interrupted"
              ? task.status
              : "cancelled",
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const unstopped = yield* stopThere(there, remote, key, reason).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? cancelled
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        unstopped === undefined ? "stopped" : undefined,
        remote.stopCount,
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.cancel-record-failed", { taskId: task.id, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cancellation.",
            }),
        ),
      );
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return null;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      return read.recentRuns.find((run) => run.runId === remote.runId)?.status ?? null;
    },
    Effect.orElseSucceed(() => null),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop here that owes its
        // thread there a stop starts it again. Started before the scan below;
        // a Stop that slips between the two stays owed for the next start.
        yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
          event.type === "subagent.updated" && event.payload.remoteChild?.stoppedThere === false
            ? followOne(event.threadId, event.payload.id).pipe(Effect.forkIn(followers))
            : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        const open = yield* projections.getOpenRemoteDelegatedTasks;
        yield* Effect.forEach(
          open,
          ({ parentThreadId, taskId }) => followOne(parentThreadId, taskId),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({ pendingRunId, delegate, followUp, cancel, runStatus, start });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make).pipe(
  Layer.provide(KeyValueStore.layerSql({ table: "remote_delegation_admissions" })),
);
