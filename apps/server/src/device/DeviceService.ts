import {
  type DeviceActionInput,
  type DeviceCloseInput,
  type DeviceConfigureInput,
  type DeviceDetail,
  type DeviceDetailInput,
  type DeviceError,
  DeviceHostId,
  DeviceId,
  DeviceHostUnavailableError,
  DeviceNotFoundError,
  DeviceOperationError,
  type DeviceOpenInput,
  type DevicePlatform,
  DevicePlatformUnavailableError,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceShutdownInput,
  type DeviceSummary,
  type DeviceEasAccount,
  DeviceEasAccountError,
  type DeviceEasAccountInput,
  type DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  type DeviceSimlockIdentityInput,
  type DeviceHostConfig,
  type EasDeviceHostConfig,
  type SimlockDeviceHostConfig,
  type SshDeviceHostConfig,
  type DeviceHostSummary,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
  type ProjectId,
  type ThreadId,
} from "@egresscode/contracts";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { extractPng } from "@egresscode/shared/png";
import { SshCommandError } from "@egresscode/ssh/errors";
import * as FileSystem from "effect/FileSystem";
import {
  resolveNodeExecutable,
  nodeRuntimeUnavailableMessage,
} from "@egresscode/shared/nodeRuntime";
import * as Path from "effect/Path";
import {
  DeviceToolchainInstallError,
  ensureAgentDevice,
  ensureDeviceHub,
} from "./DeviceToolchain.ts";
import {
  agentDeviceCloseOutcome,
  bindAgentDeviceLauncher,
  ensureAgentDeviceShim,
  pruneAgentDeviceLaunchers,
} from "./AgentDeviceShim.ts";
import * as ServerConfig from "../config.ts";
import {
  agentDeviceConfigPath,
  agentDeviceSession,
  writeAgentDeviceConfig,
} from "./AgentDeviceTarget.ts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSettings from "../serverSettings.ts";
import { isLocalSshDeviceHost, remoteSshDeviceHosts } from "./localSshDeviceHost.ts";

import { readDeviceDetail, runDeviceAction } from "./DeviceActions.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SecretResolver from "@egresscode/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";
import * as EasDeviceHost from "./EasDeviceHost.ts";
import * as SimlockDeviceHost from "./SimlockDeviceHost.ts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { makeExpoApi } from "./ExpoApi.ts";
import * as Exit from "effect/Exit";
import * as LocalDeviceHost from "./LocalDeviceHost.ts";

export const DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub";

const isSshCommandError = Schema.is(SshCommandError);

const sshProbeFailureMessage = (error: DeviceHost.DeviceHostError): string => {
  if (SshDeviceHost.isSshConnectError(error.cause)) return error.cause.message;
  const windows = SshDeviceHost.isSshWindowsHostError(error.cause) ? error.cause : null;
  const cause = windows ? windows.cause : error.cause;
  if (
    !isSshCommandError(cause) ||
    cause.exitCode === null ||
    cause.exitCode < 1 ||
    (cause.exitCode > 254 && cause.exitCode !== 9009)
  )
    return "Could not connect to this host over SSH.";

  // Only the known bootstrap diagnostic is safe to expose as Node guidance.
  if (
    cause.exitCode === 1 &&
    cause.stderr
      .split(/\r?\n/u)
      .some((line) => line.trim() === "Node is missing from the non-interactive SSH PATH")
  )
    return "Connected over SSH, but Node is not on this host's PATH for non-interactive SSH commands.";
  if (windows) return windows.message;

  return `Connected over SSH, but the device host check failed (exit code ${cause.exitCode}).`;
};

const isToolchainInstallError = Schema.is(DeviceToolchainInstallError);

const actionableHostFailure = (error: DeviceHost.DeviceHostError): string | undefined => {
  if (error.step === "probe") return sshProbeFailureMessage(error);
  if (isToolchainInstallError(error.cause) && error.cause.reason === "npm_not_found")
    return error.cause.message;
  return undefined;
};

export interface DeviceScreenshot {
  readonly device: DeviceSummary;
  readonly png: Uint8Array;
}

export interface DeviceReadiness extends DeviceHost.DeviceHostReady {
  readonly hostId: DeviceHostId;
}

export interface DeviceAgentReadiness extends DeviceReadiness {
  /** Null when each device has its own daemon; see `DeviceOperations.agentEndpoint`. */
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint | null;
}

const DeviceHostName = Schema.Struct({ id: DeviceHostId, label: Schema.optional(Schema.String) });
const hostName = (host: typeof DeviceHostName.Type) => host.label ?? `host ${host.id}`;

export class DeviceHostAmbiguousError extends Schema.TaggedError<DeviceHostAmbiguousError>()(
  "DeviceHostAmbiguousError",
  { deviceId: DeviceId, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is on more than one host: ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceOnOtherHostError extends Schema.TaggedError<DeviceOnOtherHostError>()(
  "DeviceOnOtherHostError",
  { deviceId: DeviceId, host: DeviceHostName, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is not on ${hostName(this.host)}. It is on ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly testHost: (
      config: SshDeviceHostConfig,
    ) => Effect.Effect<DeviceHostSummary, DeviceError>;
    /** Who an Expo credential signs in as and which Expo projects it can run sessions under. */
    readonly easAccount: (
      input: DeviceEasAccountInput,
    ) => Effect.Effect<DeviceEasAccount, DeviceEasAccountError>;
    /** Who a Simlock agent token is; without a gateway or token, this machine's agent-device's. */
    readonly simlockIdentity: (
      input: DeviceSimlockIdentityInput,
    ) => Effect.Effect<DeviceSimlockIdentity, DeviceSimlockIdentityError>;
    /**
     * The agent-device flags that reach the device: its config and session,
     * and the id agent-device selects it by, which can differ from its id here.
     */
    readonly agentTarget: (input: {
      threadId: ThreadId;
      hostId: DeviceHostId;
      deviceId: DeviceId;
      projectId?: ProjectId | undefined;
    }) => Effect.Effect<
      {
        readonly agentDeviceId: string | null;
        readonly session: string;
        readonly args: ReadonlyArray<string>;
        readonly installDirectory?: string | undefined;
      },
      DeviceError
    >;
    /**
     * The command agents run for one agent-device session; it is removed when the session ends.
     * None when the session closed before it could be bound.
     */
    readonly agentLauncher: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
      readonly targetArgs: ReadonlyArray<string>;
      readonly projectId?: ProjectId | undefined;
    }) => Effect.Effect<Option.Option<string>, DeviceError>;
    readonly state: Effect.Effect<DeviceServiceState>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<DeviceServiceState>, never, Scope.Scope>;
    readonly configure: (
      input: DeviceConfigureInput,
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly list: Effect.Effect<DeviceServiceState, DeviceError>;
    readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly inspect: Effect.Effect<DeviceServiceState>;
    readonly retryHost: (hostId: DeviceHostId) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly open: (
      input: DeviceOpenInput,
      context?: DeviceHost.DeviceOpenContext & {
        readonly agentProjectId?: ProjectId;
        readonly onClaimAcquired?: (claimToken: number | null, session: DeviceSession) => void;
      },
    ) => Effect.Effect<DeviceSession, DeviceError>;
    readonly close: (
      input: DeviceCloseInput,
      options?: { readonly ownClaimsOnly?: boolean; readonly claimToken?: number },
    ) => Effect.Effect<void, DeviceError>;
    readonly shutdown: (input: DeviceShutdownInput) => Effect.Effect<void, DeviceError>;
    readonly detail: (input: DeviceDetailInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly action: (input: DeviceActionInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly screenshot: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<DeviceScreenshot, DeviceError>;
    /**
     * The device an id names in the last listing. Ids are unique per host, not across hosts (an
     * Android AVD name can exist on two), so a hostId decides, and without one the id has to be
     * on a single host.
     */
    readonly locateDevice: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSummary>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError
    >;
    /** As `locateDevice`, among the devices a thread has open. */
    readonly locateSession: (input: {
      readonly threadId: ThreadId;
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSession>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError
    >;
    readonly readiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness, DeviceError>;
    readonly readinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceReadiness | null, DeviceError>;
    readonly agentReadinessIfSupported: (
      hostId?: DeviceHostId,
      options?: { readonly projectId?: ProjectId | undefined },
    ) => Effect.Effect<DeviceAgentReadiness | null, DeviceError>;
    readonly currentReadiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness | null>;
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
  }
>()("ec/device/DeviceService") {}

interface ServiceState {
  readonly state: DeviceServiceState;
}

export interface AgentDeviceLaunchers {
  readonly bind: (input: {
    readonly session: string;
    readonly targetArgs: ReadonlyArray<string>;
  }) => Effect.Effect<string, DeviceError>;
  /** Removes every launcher whose session is not in `live`. */
  readonly prune: (live: ReadonlySet<string>) => Effect.Effect<void>;
  /** Ends the agent-device session behind a launcher, which releases its claim on the device. */
  readonly release?: (launcher: string) => Effect.Effect<void>;
}

export const makeWithHosts = Effect.fn("DeviceService.makeWithHosts")(function* (
  hosts: ReadonlyMap<DeviceHostId, DeviceHost.DeviceHost["Service"]>,
  testHost: DeviceService["Service"]["testHost"] = (host) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason: "SSH probing is unavailable in this device service.",
      }),
    ),
  configureAgent: (
    hostId: DeviceHostId,
    endpoint: DeviceHost.AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
    deviceId?: DeviceId,
  ) => Effect.Effect<string, DeviceError> = (hostId) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId,
        reason: "Agent configuration is unavailable in this device service.",
      }),
    ),
  installTool?: (tool: "hub" | "agent") => Effect.Effect<unknown, DeviceError>,
  launchers?: AgentDeviceLaunchers,
  watchSettings = true,
  reconcileHosts?: () => Effect.Effect<void, DeviceError>,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const lifecycleLock = yield* Semaphore.make(1);
  // A session object is retained until its claim retires, even when another open reuses it.
  const claimTokens = new WeakMap<DeviceSession, number>();
  const preparedClaims = new WeakSet<DeviceSession>();
  let nextClaimToken = 0;
  const hubSuspended = new Set<DeviceHostId>();
  const agentSuspended = new Set<DeviceHostId>();
  type CleanupMode = "stop" | "stopAgent";
  const pendingCleanup = new Map<
    DeviceHostId,
    { readonly host: DeviceHost.DeviceHost["Service"]; readonly mode: CleanupMode }
  >();
  const projectAccess = (
    value: Effect.Success<typeof settings.getSettings>,
    projectId?: ProjectId,
  ) => resolveProjectSettings(value, projectId ?? null).settings.enableAgentDeviceAccess;
  const readDeviceSettings = settings.getSettings.pipe(
    Effect.map((value) => ({
      enabled: value.enableDeviceSupport === true,
      agentAccessEnabled: value.enableAgentDeviceAccess,
      onboardingCompleted: value.deviceOnboardingCompleted,
      value,
    })),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({ operation: "settings", reason: "settings_failed", cause }),
    ),
  );
  const initialSettings = yield* readDeviceSettings;
  let appliedSettings = initialSettings;
  let cleanupBeforeSettings = new WeakMap<DeviceHost.DeviceHost["Service"], CleanupMode>();

  const statePubSub = yield* PubSub.unbounded<DeviceServiceState>();
  const initialHosts = initialSettings.enabled
    ? yield* Effect.forEach(hosts.values(), (host) => host.summary)
    : [];
  let publishedHosts = new Map(hosts);
  const stateRef = yield* SynchronizedRef.make<ServiceState>({
    state: {
      supportsHostRetry: true,
      supportsToolUpdate: installTool !== undefined,
      supportsToolInspection: true,
      supportsEasHosts: true,
      supportsSimlockHosts: true,
      hosts: initialHosts,
      hostStatus: initialSettings.enabled ? "idle" : "disabled",
      hostStatuses: {},
      devices: [],
      sessions: [],
      onboardingCompleted: initialSettings.onboardingCompleted,
      agentAccessEnabled: initialSettings.agentAccessEnabled,
      hubBasePath: DEVICE_HUB_ROUTE_PREFIX,
      revision: 0,
    },
  });

  const launcherLock = yield* Semaphore.make(1);
  const claimPreparationLock = yield* Semaphore.make(1);
  /** Launchers bound since startup, by agent-device session. */
  const boundLaunchers = new Map<string, { launcher: string; projectId?: ProjectId | undefined }>();
  /** Launchers on a session the host leases to every thread; the host ends it, not a retiring thread. */
  const hostSessionLaunchers = new Set<string>();
  // Binding and pruning read sessions under the lock, so neither acts on a session list the other has outdated.
  // A retired session's agent-device session ends before its launcher goes, and a reopen of the same
  // device waits for the lock, so the close cannot end the reopened session.
  const pruneLaunchersLocked = Effect.fn("DeviceService.pruneLaunchers")(function* (
    excluded?: string,
  ) {
    if (!launchers) return;
    const { state } = yield* SynchronizedRef.get(stateRef);
    const live = new Set(
      yield* Effect.forEach(state.sessions, (session) =>
        agentDeviceSession(session.threadId, session.hostId, session.deviceId),
      ).pipe(Effect.provideService(Digest.Digest, digest)),
    );
    if (excluded !== undefined) {
      live.delete(excluded);
      boundLaunchers.delete(excluded);
    }
    const configuration = yield* Effect.option(readDeviceSettings);
    const ending = [];
    for (const [session, binding] of boundLaunchers) {
      const closed = !live.has(session);
      const revoked =
        Option.isSome(configuration) &&
        (!configuration.value.enabled ||
          !projectAccess(configuration.value.value, binding.projectId));
      if (!closed && !revoked) continue;
      live.delete(session);
      boundLaunchers.delete(session);
      const hostOwned = hostSessionLaunchers.delete(session);
      if (closed && !hostOwned && !revoked) ending.push(binding.launcher);
    }
    if (launchers.release)
      yield* Effect.forEach(ending, launchers.release, {
        concurrency: "unbounded",
        discard: true,
      });
    yield* launchers.prune(excluded === undefined ? live : new Set(boundLaunchers.keys()));
  });
  const pruneLaunchers = launcherLock.withPermit(pruneLaunchersLocked());

  const releaseLaunchers = (sessions: ReadonlyArray<DeviceSession>) =>
    launcherLock.withPermit(
      Effect.forEach(
        sessions,
        (session) =>
          Effect.gen(function* () {
            const name = yield* agentDeviceSession(
              session.threadId,
              session.hostId,
              session.deviceId,
            ).pipe(Effect.provideService(Digest.Digest, digest));
            const launcher = boundLaunchers.get(name);
            if (!launcher || hostSessionLaunchers.has(name) || !launchers?.release) return;
            yield* launchers.release(launcher.launcher);
            boundLaunchers.delete(name);
          }),
        { discard: true },
      ),
    );

  const disabledState = (state: DeviceServiceState): DeviceServiceState => ({
    ...state,
    hostStatus: "disabled",
    hostStatusDetail: undefined,
    hostStatuses: {},
    devices: [],
    sessions: [],
    bootingDevices: [],
  });
  const snapshot = SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state));
  const publicState = Effect.gen(function* () {
    const state = yield* snapshot;
    const enabled = yield* readDeviceSettings.pipe(
      Effect.map((settings) => settings.enabled),
      Effect.orElseSucceed(() => false),
    );
    return enabled ? state : disabledState(state);
  });

  // Uninterruptible so a committed retirement always prunes, even if its caller is cancelled.
  const publish = (update: (state: DeviceServiceState) => DeviceServiceState) =>
    SynchronizedRef.modifyEffect(stateRef, ({ state }) => {
      const next = { ...update(state), revision: state.revision + 1 };
      const retired = state.sessions.some((session) => !next.sessions.includes(session));
      return readDeviceSettings.pipe(
        Effect.map((settings) => settings.enabled),
        Effect.orElseSucceed(() => false),
        Effect.flatMap((enabled) =>
          PubSub.publish(statePubSub, enabled ? next : disabledState(next)),
        ),
        Effect.as([{ next, retired }, { state: next }] as const),
      );
    }).pipe(
      Effect.tap(({ retired }) => (retired ? pruneLaunchers : Effect.void)),
      Effect.map(({ next }) => next),
      Effect.uninterruptible,
    );

  const resolveHost = Effect.fn("DeviceService.resolveHost")(function* (
    hostId: DeviceHostId | undefined,
  ) {
    const id = hostId ?? LOCAL_DEVICE_HOST_ID;
    const host = hosts.get(id);
    if (!host) {
      return yield* new DeviceHostUnavailableError({ hostId: id, reason: "Unknown host." });
    }
    return host;
  });

  // Readiness phases replace the shown detail; this restores an incomplete listing's cause once ready.
  const discoveryDetails = new Map<DeviceHostId, string>();

  const setHostStatus = Effect.fn("DeviceService.setHostStatus")(function* (
    hostId: DeviceHostId,
    status: DeviceServiceState["hostStatuses"][string],
  ) {
    if (
      !hosts.has(hostId) ||
      !(yield* readDeviceSettings.pipe(
        Effect.map((value) => value.enabled),
        Effect.orElseSucceed(() => false),
      ))
    )
      return yield* snapshot;
    return yield* publish((state) => {
      const previous = state.hostStatuses[hostId];
      const detail =
        status.detail ??
        (status.status === "ready" &&
        (previous?.incompletePlatforms || previous?.androidDiscoveryIncomplete)
          ? discoveryDetails.get(hostId)
          : undefined);
      return {
        ...state,
        ...(hostId === LOCAL_DEVICE_HOST_ID
          ? { hostStatus: status.status, hostStatusDetail: detail }
          : {}),
        hostStatuses: {
          ...state.hostStatuses,
          [hostId]: {
            ...(previous?.androidDiscoveryIncomplete ? { androidDiscoveryIncomplete: true } : {}),
            ...(previous?.incompletePlatforms
              ? { incompletePlatforms: previous.incompletePlatforms }
              : {}),
            ...status,
            ...(detail ? { detail } : {}),
          },
        },
      };
    });
  });

  const projectAgentAccessEnabled = (
    configuration: Effect.Success<typeof readDeviceSettings>,
    projectId?: ProjectId,
  ) => configuration.enabled && projectAccess(configuration.value, projectId);

  const agentAccessOff = (host: DeviceHost.DeviceHost["Service"]) =>
    new DeviceHostUnavailableError({
      hostId: host.id,
      hostLabel: host.label,
      reason: "Agent device access is off for this project.",
    });

  const queueCleanupLocked = (host: DeviceHost.DeviceHost["Service"], mode: CleanupMode) => {
    const previous = pendingCleanup.get(host.id);
    if (previous?.host === host && previous.mode === "stop") return;
    pendingCleanup.set(host.id, { host, mode });
  };

  const drainPendingCleanupLocked = Effect.fn("DeviceService.drainPendingCleanup")(function* (
    hostId: DeviceHostId,
    configuration: Effect.Success<typeof readDeviceSettings>,
  ) {
    const entry = pendingCleanup.get(hostId);
    if (!entry) return;
    if (entry.host !== hosts.get(hostId)) {
      pendingCleanup.delete(hostId);
      return;
    }
    const mode = !configuration.enabled
      ? "stop"
      : configuration.agentAccessEnabled
        ? undefined
        : "stopAgent";
    if (mode && mode !== entry.mode) pendingCleanup.set(hostId, { ...entry, mode });
    if (mode && (yield* snapshot).sessions.some((session) => session.hostId === hostId)) return;
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (mode) {
          yield* restore(entry.host[mode]);
          if (
            configuration.enabled !== appliedSettings.enabled ||
            configuration.agentAccessEnabled !== appliedSettings.agentAccessEnabled
          ) {
            cleanupBeforeSettings.set(entry.host, mode);
          }
        }
        pendingCleanup.delete(hostId);
        hubSuspended.delete(hostId);
        agentSuspended.delete(hostId);
      }),
    );
  });

  const readinessLocked = Effect.fn("DeviceService.readiness")(function* (
    hostId: DeviceHostId | undefined,
    options?: { readonly agentProjectId?: ProjectId },
  ) {
    const host = yield* resolveHost(hostId);
    const configuration = yield* readDeviceSettings;
    if (!configuration.enabled) {
      return yield* new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason:
          "Device support is off. Enable it in the Device panel before installing or starting device tools.",
      });
    }
    yield* drainPendingCleanupLocked(host.id, configuration);
    if (agentSuspended.has(host.id) && !configuration.agentAccessEnabled)
      return yield* new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason: "This device host is suspended while its remaining claims close.",
      });
    const projectId = options?.agentProjectId;
    if (projectId !== undefined && !projectAgentAccessEnabled(configuration, projectId))
      return yield* agentAccessOff(host);
    cleanupBeforeSettings.delete(host);
    const ready = yield* host
      .ensureReady((status, detail) =>
        setHostStatus(host.id, { status, detail }).pipe(Effect.asVoid),
      )
      .pipe(
        Effect.tapError((error) =>
          setHostStatus(host.id, {
            status: "failed",
            detail:
              (error._tag === "DeviceHostError" && actionableHostFailure(error)) || error.message,
          }),
        ),
        Effect.mapError(
          (error) =>
            new DeviceHostUnavailableError({
              hostId: host.id,
              hostLabel: host.label,
              reason:
                error._tag === "NodeRuntimeUnavailableError"
                  ? nodeRuntimeUnavailableMessage("Local device support")
                  : (actionableHostFailure(error) ?? `Device support failed during ${error.step}.`),
              cause: error,
            }),
        ),
      );
    if (hosts.get(host.id) !== host)
      return yield* new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason: "Host configuration changed. Retry the operation.",
      });
    const latest = yield* readDeviceSettings;
    if (!latest.enabled) {
      if (hubSuspended.has(host.id)) yield* host.suspendProbing ?? Effect.void;
      return yield* new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason:
          "Device support is off. Enable it in the Device panel before installing or starting device tools.",
      });
    }
    if (agentSuspended.has(host.id) && !latest.agentAccessEnabled) {
      yield* host.suspendProbing ?? Effect.void;
      return yield* new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason: "This device host is suspended while its remaining claims close.",
      });
    }
    if (projectId !== undefined && !projectAgentAccessEnabled(latest, projectId))
      return yield* agentAccessOff(host);
    hubSuspended.delete(host.id);
    if (latest.agentAccessEnabled) agentSuspended.delete(host.id);
    const { state } = yield* SynchronizedRef.get(stateRef);
    if (state.hostStatuses[host.id]?.status !== "ready") {
      yield* setHostStatus(host.id, { status: "ready" });
    }
    return { hostId: host.id, ...ready };
  }, lifecycleLock.withPermit);

  const readiness: DeviceService["Service"]["readiness"] = (hostId) =>
    syncEnabledHosts.pipe(Effect.andThen(readinessLocked(hostId)));

  const readinessIfSupported: DeviceService["Service"]["readinessIfSupported"] = Effect.fn(
    "DeviceService.readinessIfSupported",
  )(function* (hostId) {
    if (!(yield* syncEnabledHosts)) return null;
    const host = yield* resolveHost(hostId);
    const summary = yield* host.summary;
    if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
      return null;
    return yield* readinessLocked(host.id);
  });

  const hasAgentAccess = (projectId?: ProjectId) =>
    readDeviceSettings.pipe(
      Effect.map((configuration) => projectAgentAccessEnabled(configuration, projectId)),
    );

  const agentReadinessLocked: DeviceService["Service"]["agentReadinessIfSupported"] = Effect.fn(
    "DeviceService.agentReadinessIfSupported",
  )(function* (hostId, options) {
    const allowed = hasAgentAccess(options?.projectId);
    if (!(yield* allowed)) return null;
    const host = yield* resolveHost(hostId);
    const summary = yield* host.summary;
    if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
      return null;
    const configuration = yield* readDeviceSettings;
    if (!projectAgentAccessEnabled(configuration, options?.projectId)) return null;
    yield* drainPendingCleanupLocked(host.id, configuration);
    if (agentSuspended.has(host.id) && !configuration.agentAccessEnabled) return null;
    cleanupBeforeSettings.delete(host);
    const ready = yield* host
      .ensureAgentReady((phase, detail) =>
        setHostStatus(host.id, { status: phase, detail }).pipe(Effect.asVoid),
      )
      .pipe(
        Effect.tapError((error) =>
          setHostStatus(host.id, {
            status: "failed",
            detail:
              (error._tag === "DeviceHostError" && actionableHostFailure(error)) || error.message,
          }),
        ),
        Effect.mapError(
          (error) =>
            new DeviceHostUnavailableError({
              hostId: host.id,
              hostLabel: host.label,
              reason:
                error._tag === "NodeRuntimeUnavailableError"
                  ? nodeRuntimeUnavailableMessage("Local device support")
                  : error._tag === "DeviceHostTimeoutError"
                    ? `Agent tools did not start within ${error.timeoutMs} ms.`
                    : error._tag === "AgentDeviceStartError"
                      ? error.message
                      : (actionableHostFailure(error) ??
                        `Device support failed during ${error.step}.`),
              cause: error,
            }),
        ),
      );
    const latestAfter = yield* readDeviceSettings;
    if (!(yield* allowed) || (agentSuspended.has(host.id) && !latestAfter.agentAccessEnabled)) {
      if (hubSuspended.has(host.id) || agentSuspended.has(host.id))
        yield* host.suspendProbing ?? Effect.void;
      return null;
    }
    hubSuspended.delete(host.id);
    if (latestAfter.agentAccessEnabled) agentSuspended.delete(host.id);
    const hostSummaries = yield* Effect.forEach(hosts.values(), (candidate) => candidate.summary);
    yield* publish((state) => ({ ...state, hosts: hostSummaries }));
    yield* setHostStatus(host.id, { status: "ready" });
    return { hostId: host.id, ...ready };
  }, lifecycleLock.withPermit);

  const agentReadinessIfSupported: DeviceService["Service"]["agentReadinessIfSupported"] = (
    hostId,
    options,
  ) => syncEnabledHosts.pipe(Effect.andThen(agentReadinessLocked(hostId, options)));

  const currentReadiness: DeviceService["Service"]["currentReadiness"] = Effect.fn(
    "DeviceService.currentReadiness",
  )(
    function* (hostId) {
      const host = yield* resolveHost(hostId);
      const publiclyReady = readDeviceSettings.pipe(
        Effect.map(
          (current) =>
            current.enabled &&
            hosts.get(host.id) === host &&
            (current.agentAccessEnabled ||
              (!agentSuspended.has(host.id) && !appliedSettings.agentAccessEnabled)),
        ),
      );
      if (!(yield* publiclyReady)) return null;
      const ready = yield* host.current;
      return ready && (yield* publiclyReady) ? { hostId: host.id, ...ready } : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const fetchDevices = Effect.fn("DeviceService.fetchDevices")(function* (ready: DeviceReadiness) {
    const { devices, detail, androidDiscoveryIncomplete, incompletePlatforms } =
      yield* ready.devices.list;
    return {
      devices: devices.map((device): DeviceSummary => ({ ...device, hostId: ready.hostId })),
      detail,
      androidDiscoveryIncomplete,
      incompletePlatforms: incompletePlatforms ?? [],
    };
  });

  const refresh = Effect.fn("DeviceService.refresh")(function* (ready: DeviceReadiness) {
    if (!(yield* readDeviceSettings).enabled) return disabledState(yield* snapshot);
    const host = hosts.get(ready.hostId);
    // A session opened while the listing ran is on a device the listing could
    // not have seen yet; only sessions from before it can be pruned by it.
    const sessionKey = (session: DeviceSession) =>
      `${session.hostId}\u0000${session.deviceId}\u0000${session.threadId}\u0000${session.openedAt}`;
    const before = new Set((yield* SynchronizedRef.get(stateRef)).state.sessions.map(sessionKey));
    const { devices, detail, androidDiscoveryIncomplete, incompletePlatforms } =
      yield* fetchDevices(ready);
    if (!(yield* readDeviceSettings).enabled) return disabledState(yield* snapshot);
    const hostSummaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
    return yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled) return disabledState(yield* snapshot);
        if (!host || hosts.get(ready.hostId) !== host) return yield* snapshot;
        if (detail && (incompletePlatforms.length > 0 || androidDiscoveryIncomplete))
          discoveryDetails.set(ready.hostId, detail);
        else discoveryDetails.delete(ready.hostId);
        return yield* publish((state) => ({
          ...state,
          hosts: hostSummaries,
          ...(ready.hostId === LOCAL_DEVICE_HOST_ID ? { hostStatusDetail: detail } : {}),
          devices: [
            ...state.devices.filter(
              (device) =>
                device.hostId !== ready.hostId || incompletePlatforms.includes(device.platform),
            ),
            ...devices.filter((device) => !incompletePlatforms.includes(device.platform)),
          ],
          // A host that ends devices itself (Expo stops sessions at their limits)
          // leaves sessions on devices it no longer lists with nothing to stream.
          // Other hosts can miss a device for one listing, so theirs stay.
          sessions: ready.devices.endsDevices
            ? state.sessions.filter(
                (session) =>
                  session.hostId !== ready.hostId ||
                  !before.has(sessionKey(session)) ||
                  devices.some((device) => device.id === session.deviceId),
              )
            : state.sessions,
          hostStatuses: {
            ...state.hostStatuses,
            [ready.hostId]: {
              status: "ready",
              ...(detail ? { detail } : {}),
              ...(androidDiscoveryIncomplete ? { androidDiscoveryIncomplete } : {}),
              ...(incompletePlatforms.length > 0 ? { incompletePlatforms } : {}),
            },
          },
        }));
      }),
    );
  });

  const list: DeviceService["Service"]["list"] = Effect.gen(function* () {
    if (!(yield* syncEnabledHosts)) return disabledState(yield* snapshot);
    yield* Effect.forEach(
      Array.from(hosts.values()),
      (host) =>
        Effect.gen(function* () {
          const ready = yield* readinessIfSupported(host.id);
          if (ready) yield* refresh(ready);
        }).pipe(
          Effect.catch((error) =>
            setHostStatus(host.id, {
              status: "failed",
              detail: error._tag === "DeviceHostUnavailableError" ? error.reason : error.message,
            }),
          ),
        ),
      { concurrency: 4 },
    );
    return yield* publicState;
  }).pipe(Effect.withSpan("DeviceService.list"));

  const inspectHosts = Effect.fn("DeviceService.inspectHosts")(function* (explicitUpdate = false) {
    if (!explicitUpdate && !(yield* syncEnabledHosts)) return yield* publicState;
    const state = yield* publicState;
    if (state.hosts.length === 0) {
      const summaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
      yield* publish((current) => ({ ...current, hosts: summaries }));
    }
    yield* Effect.forEach(
      hosts.values(),
      (host) =>
        Effect.gen(function* () {
          if (!explicitUpdate && !(yield* readDeviceSettings).enabled) return;
          const result = yield* (host.inspect ?? host.summary).pipe(Effect.result);
          if (
            (!explicitUpdate && !(yield* readDeviceSettings).enabled) ||
            hosts.get(host.id) !== host
          )
            return;
          if (result._tag === "Failure") {
            yield* publish((state) => ({
              ...state,
              hosts: state.hosts.map((value) =>
                value.id === host.id
                  ? {
                      ...value,
                      toolInspectionError:
                        "Cannot check versions. Reconnect the host and check again. Installed tools have not been changed.",
                    }
                  : value,
              ),
            }));
            return;
          }
          yield* publish((state) => ({
            ...state,
            hosts: state.hosts.map((value) => (value.id === host.id ? result.success : value)),
          }));
        }),
      { concurrency: 4 },
    );
    return yield* publicState;
  });

  const retryHost: DeviceService["Service"]["retryHost"] = Effect.fn("DeviceService.retryHost")(
    function* (hostId) {
      if (!(yield* syncEnabledHosts)) return yield* publicState;
      yield* resolveHost(hostId);
      yield* Effect.gen(function* () {
        const ready =
          (yield* agentReadinessIfSupported(hostId)) ?? (yield* readinessIfSupported(hostId));
        if (ready) yield* refresh(ready);
      }).pipe(
        Effect.catch((error) =>
          setHostStatus(hostId, {
            status: "failed",
            detail: error._tag === "DeviceHostUnavailableError" ? error.reason : error.message,
          }),
        ),
      );
      return yield* publicState;
    },
  );

  const applySettings = Effect.gen(function* () {
    const next = yield* readDeviceSettings.pipe(Effect.orElseSucceed(() => appliedSettings));
    const enabledChanged = next.enabled !== appliedSettings.enabled;
    const agentAccessChanged = next.agentAccessEnabled !== appliedSettings.agentAccessEnabled;
    if (enabledChanged && next.enabled) hubSuspended.clear();
    if (agentAccessChanged && next.agentAccessEnabled) agentSuspended.clear();
    if ((enabledChanged && !next.enabled) || (agentAccessChanged && !next.agentAccessEnabled)) {
      const { sessions } = yield* snapshot;
      const stop = !next.enabled ? "stop" : "stopAgent";
      yield* Effect.forEach(
        hosts.values(),
        (host) => {
          if (sessions.some((session) => session.hostId === host.id)) {
            if (enabledChanged && !next.enabled) hubSuspended.add(host.id);
            if (agentAccessChanged && !next.agentAccessEnabled) agentSuspended.add(host.id);
            return host.suspendProbing ?? Effect.void;
          }
          // Close can finish teardown for these settings before the subscriber acquires the lock.
          const completed = cleanupBeforeSettings.get(host);
          if (completed !== "stop" && completed !== stop) queueCleanupLocked(host, stop);
          return Effect.void;
        },
        { discard: true },
      );
    }
    const accessChanged =
      enabledChanged ||
      agentAccessChanged ||
      [...boundLaunchers.values()].some(
        ({ projectId }) =>
          projectAccess(next.value, projectId) !== projectAccess(appliedSettings.value, projectId),
      );
    if (accessChanged) yield* pruneLaunchers;
    const onboardingChanged = next.onboardingCompleted !== appliedSettings.onboardingCompleted;
    if (enabledChanged || agentAccessChanged || onboardingChanged)
      yield* publish((state) => ({
        ...state,
        ...(enabledChanged || agentAccessChanged
          ? {
              hostStatus: next.enabled ? ("idle" as const) : ("disabled" as const),
              hostStatusDetail: undefined,
              hostStatuses: {},
            }
          : {}),
        devices: next.enabled ? state.devices : [],
        bootingDevices: next.enabled ? state.bootingDevices : [],
        agentAccessEnabled: next.agentAccessEnabled,
        onboardingCompleted: next.onboardingCompleted,
      }));
    appliedSettings = next;
    cleanupBeforeSettings = new WeakMap();
    for (const hostId of pendingCleanup.keys()) {
      yield* drainPendingCleanupLocked(hostId, next);
    }
  });

  const syncSettings = lifecycleLock.withPermit(applySettings);
  const syncEnabledHosts = Effect.gen(function* () {
    const current = yield* readDeviceSettings;
    if (
      current.enabled !== appliedSettings.enabled ||
      current.agentAccessEnabled !== appliedSettings.agentAccessEnabled ||
      current.onboardingCompleted !== appliedSettings.onboardingCompleted
    )
      yield* syncSettings;
    if (!(yield* readDeviceSettings).enabled) return false;
    // Reconciliation takes the lifecycle lock when changing the host map.
    if (reconcileHosts) yield* reconcileHosts();
    return (yield* readDeviceSettings).enabled;
  });

  const configure: DeviceService["Service"]["configure"] = Effect.fn("DeviceService.configure")(
    function* (input) {
      yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          yield* settings
            .updateSettings({
              ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
              ...(input.agentAccessEnabled === undefined
                ? {}
                : { enableAgentDeviceAccess: input.agentAccessEnabled }),
              ...(input.onboardingCompleted === undefined
                ? {}
                : { deviceOnboardingCompleted: input.onboardingCompleted }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new DeviceOperationError({
                    operation: "configure",
                    reason: "settings_failed",
                    cause,
                  }),
              ),
            );
          yield* applySettings;
        }),
      );
      if (input.enabled === true) yield* syncEnabledHosts;
      if (input.agentAccessEnabled === true) yield* agentReadinessIfSupported();
      return yield* input.agentAccessEnabled === false ? publicState : list;
    },
  );

  const findDevice = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    deviceId: DeviceId,
  ): DeviceSummary | undefined =>
    state.devices.find((device) => device.hostId === hostId && device.id === deviceId);

  const ensurePlatform = Effect.fn("DeviceService.ensurePlatform")(function* (
    host: DeviceHost.DeviceHost["Service"],
    platform: DevicePlatform,
  ) {
    const availability = yield* host.platformAvailability(platform);
    if (!availability.available) {
      return yield* new DevicePlatformUnavailableError({
        hostId: host.id,
        platform,
        reason: availability.reason ?? "Platform toolchain missing.",
      });
    }
  });

  const sameClaim = (
    a: Pick<DeviceSession, "threadId" | "hostId" | "deviceId">,
    b: Pick<DeviceSession, "threadId" | "hostId" | "deviceId">,
  ) => a.threadId === b.threadId && a.hostId === b.hostId && a.deviceId === b.deviceId;

  const open: DeviceService["Service"]["open"] = Effect.fn("DeviceService.open")(
    function* (input, context) {
      const enabled = yield* syncEnabledHosts;
      const host = yield* resolveHost(input.hostId);
      if (!enabled)
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          hostLabel: host.label,
          reason: "Device support is off.",
        });
      const agentProjectId = context?.agentProjectId;
      const ensureOpenAccess =
        agentProjectId === undefined
          ? Effect.void
          : hasAgentAccess(agentProjectId).pipe(
              Effect.filterOrFail(
                (allowed) => allowed,
                () => agentAccessOff(host),
              ),
              Effect.asVoid,
            );
      yield* ensureOpenAccess;
      yield* ensurePlatform(host, input.platform);
      const ready = yield* syncEnabledHosts.pipe(
        Effect.andThen(
          readinessLocked(host.id, agentProjectId === undefined ? undefined : { agentProjectId }),
        ),
      );
      let state = yield* refresh(ready);
      let device = findDevice(state, host.id, input.deviceId);
      if (!device) {
        return yield* new DeviceNotFoundError({ hostId: host.id, deviceId: input.deviceId });
      }
      // Hosts that route their own streams never encode emulator video with serve-emu's ffmpeg.
      if (device.platform === "android" && !device.physical && !ready.upstream) {
        // Resolve the override on the device host the way its hub does.
        const encoders = yield* ready.run(ready.nodePath, [
          "-e",
          `const { spawnSync } = require("node:child_process");
  const result = spawnSync(process.env.SERVE_EMU_FFMPEG?.trim() || "ffmpeg", ["-hide_banner", "-encoders"], {
    stdio: "inherit", timeout: 10000, killSignal: "SIGKILL",
  });
  process.exitCode = result.error ? 1 : (result.status ?? 1);`,
        ]);
        if (encoders.code !== 0) {
          return yield* new DevicePlatformUnavailableError({
            hostId: host.id,
            platform: "android",
            reason:
              "Android emulator video needs working ffmpeg with the libx264 encoder. Install it on the device host's PATH or set SERVE_EMU_FFMPEG there, then retry opening the emulator. After changing PATH or SERVE_EMU_FFMPEG, turn device support off and on for SSH hosts, or restart the local environment server.",
          });
        }
        if (!/^\s*V\S*[ \t]+libx264(?:[ \t]|$)/m.test(`${encoders.stdout}\n${encoders.stderr}`)) {
          return yield* new DevicePlatformUnavailableError({
            hostId: host.id,
            platform: "android",
            reason:
              "Android emulator video needs the libx264 encoder. Install an ffmpeg build that includes libx264 on the device host, then retry opening the emulator. After changing PATH or SERVE_EMU_FFMPEG, turn device support off and on for SSH hosts, or restart the local environment server.",
          });
        }
      }
      if (!device.booted && input.boot !== false) {
        const selectedDevice = device;
        const booting = { ...selectedDevice, threadId: input.threadId };
        yield* publish((current) => ({
          ...current,
          bootingDevices: [
            ...(current.bootingDevices ?? []).filter(
              (entry) => entry.hostId !== booting.hostId || entry.id !== booting.id,
            ),
            booting,
          ],
        }));
        const bootedId = yield* ensureOpenAccess.pipe(
          Effect.andThen(() => ready.devices.boot(selectedDevice, context)),
          Effect.ensuring(
            publish((current) => ({
              ...current,
              bootingDevices: (current.bootingDevices ?? []).filter(
                (entry) => entry.hostId !== booting.hostId || entry.id !== booting.id,
              ),
            })),
          ),
        );
        state = yield* refresh(ready);
        // Retained entries predate the boot, so only a complete listing confirms the booted device.
        device = state.hostStatuses[host.id]?.incompletePlatforms?.includes(device.platform)
          ? undefined
          : (findDevice(state, host.id, bootedId) ?? findDevice(state, host.id, device.id));
        if (!device) {
          return yield* new DeviceNotFoundError({ hostId: host.id, deviceId: bootedId });
        }
      } else if (device.booted) {
        yield* ensureOpenAccess;
        yield* ready.devices.attach(device);
      }
      if (hosts.get(host.id) !== host)
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          hostLabel: host.label,
          reason: "Host configuration changed. Retry the operation.",
        });
      const openedAt = DateTime.formatIso(yield* DateTime.now);
      const session: DeviceSession = {
        threadId: input.threadId,
        hostId: host.id,
        deviceId: device.id,
        platform: device.platform,
        openedAt,
      };
      return yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          if (!(yield* readDeviceSettings).enabled || hosts.get(host.id) !== host)
            return yield* new DeviceHostUnavailableError({
              hostId: host.id,
              hostLabel: host.label,
              reason: "Device support or host configuration changed while the device was opening.",
            });
          yield* ensureOpenAccess;
          const existing = (yield* snapshot).sessions.find((claim) => sameClaim(claim, session));
          if (existing) {
            if (agentProjectId === undefined) preparedClaims.add(existing);
            context?.onClaimAcquired?.(null, existing);
            return existing;
          }
          const token = ++nextClaimToken;
          yield* publish((current) => ({
            ...current,
            sessions: [...current.sessions, session],
          })).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                claimTokens.set(session, token);
                if (agentProjectId === undefined) preparedClaims.add(session);
                context?.onClaimAcquired?.(token, session);
              }),
            ),
            Effect.uninterruptible,
          );
          return session;
        }),
      );
    },
  );

  const refreshAfterShutdown = (ready: DeviceReadiness) =>
    refresh(ready).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Device discovery unavailable after shutdown", { cause }),
      ),
    );

  const shutdownDevice = Effect.fn("DeviceService.shutdownDevice")(function* (
    ready: DeviceReadiness,
    deviceId: DeviceId,
    platform: DevicePlatform,
  ) {
    yield* ready.devices.shutdown({ id: deviceId, platform });
    yield* publish((state) => ({
      ...state,
      devices: state.devices.map((device) =>
        device.hostId === ready.hostId && device.id === deviceId
          ? { ...device, booted: false }
          : device,
      ),
    }));
  });

  const closeClaim: DeviceService["Service"]["close"] = Effect.fn("DeviceService.close")(
    function* (input, options) {
      // Open publishes under the same lock; an old close must not release a reopened claim.
      const closing = yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          const { state } = yield* SynchronizedRef.get(stateRef);
          const closing = state.sessions.filter(
            (session) =>
              session.threadId === input.threadId &&
              (input.hostId === undefined || session.hostId === input.hostId) &&
              (input.deviceId === undefined || session.deviceId === input.deviceId) &&
              (options?.claimToken === undefined ||
                (claimTokens.get(session) === options.claimToken && !preparedClaims.has(session))),
          );
          const ending = input.shutdown
            ? state.sessions.filter((session) =>
                closing.some(
                  (closed) =>
                    closed.hostId === session.hostId && closed.deviceId === session.deviceId,
                ),
              )
            : closing;
          if (
            options?.ownClaimsOnly &&
            ending.some((session) => session.threadId !== input.threadId)
          )
            return yield* new DeviceOperationError({
              operation: "close",
              reason: "request_failed",
              cause: "Another thread has this device open. Close without shutting down the device.",
            });
          if (ending.length === 0 && pendingCleanup.size === 0) return closing;
          for (const session of ending) {
            const host = yield* resolveHost(session.hostId);
            const cached = yield* host.current;
            const ready = cached ?? (yield* host.ensureReleaseReady?.() ?? Effect.succeed(null));
            // A lost SSH tunnel does not establish that the remote daemon stopped.
            if (
              !ready &&
              state.hosts.some((summary) => summary.id === host.id && summary.kind === "ssh")
            )
              return yield* new DeviceHostUnavailableError({
                hostId: session.hostId,
                hostLabel: host.label,
                reason: "Device host is reconnecting. Retry close after it reconnects.",
              });
            if (ready?.releaseAgentSession) {
              const name = yield* agentDeviceSession(
                session.threadId,
                session.hostId,
                session.deviceId,
              ).pipe(Effect.provideService(Digest.Digest, digest));
              yield* ready.releaseAgentSession(name, session.deviceId).pipe(
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    if (!host.ensureReleaseReady) return yield* error;
                    const retryReady = cached
                      ? yield* host.ensureReleaseReady({ invalidateForRelease: cached })
                      : ((yield* host.current) ?? (yield* host.ensureReleaseReady()));
                    if (!retryReady?.releaseAgentSession) return yield* error;
                    yield* retryReady.releaseAgentSession(name, session.deviceId);
                  }),
                ),
              );
            }
          }
          if (input.shutdown) yield* releaseLaunchers(ending);
          if (input.shutdown) {
            for (const session of closing) {
              const ready = yield* currentReadiness(session.hostId);
              if (!ready)
                return yield* new DeviceHostUnavailableError({
                  hostId: session.hostId,
                  reason: "Device host is not running. Reconnect before retrying close.",
                });
              yield* shutdownDevice(ready, session.deviceId, session.platform);
            }
          }
          const affected =
            ending.length > 0
              ? new Set(ending.map((session) => session.hostId))
              : input.hostId === undefined
                ? [...pendingCleanup.keys()]
                : [input.hostId];
          const configuration = yield* readDeviceSettings;
          if (ending.length > 0) {
            yield* Effect.gen(function* () {
              const { sessions } = yield* publish((current) => ({
                ...current,
                sessions: current.sessions.filter((session) => !ending.includes(session)),
              }));
              for (const hostId of affected) {
                const host = hosts.get(hostId);
                if (!host || sessions.some((session) => session.hostId === hostId)) continue;
                if (!configuration.enabled) queueCleanupLocked(host, "stop");
                else if (agentSuspended.has(hostId) || !configuration.agentAccessEnabled)
                  queueCleanupLocked(host, "stopAgent");
              }
            }).pipe(Effect.uninterruptible);
          }
          for (const hostId of affected) {
            yield* drainPendingCleanupLocked(hostId, configuration);
          }
          return closing;
        }),
      );
      if (input.shutdown)
        yield* Effect.forEach(
          closing,
          (session) =>
            currentReadiness(session.hostId).pipe(
              Effect.flatMap((ready) => (ready ? refreshAfterShutdown(ready) : Effect.void)),
            ),
          { discard: true },
        );
    },
  );

  // A rollback cannot retire an acquisition while another open is binding its launcher.
  const close: DeviceService["Service"]["close"] = (input, options) => {
    const operation = closeClaim(input, options);
    return options?.claimToken === undefined
      ? operation
      : claimPreparationLock.withPermit(operation);
  };

  // Sessions retire before the power-off, while their agent-device sessions can still close the app;
  // agent-device keeps a claim whose app close fails.
  const shutdown: DeviceService["Service"]["shutdown"] = Effect.fn("DeviceService.shutdown")(
    function* (input) {
      const host = yield* resolveHost(input.hostId);
      yield* publish((current) => ({
        ...current,
        sessions: current.sessions.filter(
          (session) => !(session.hostId === host.id && session.deviceId === input.deviceId),
        ),
      }));
      const ready = yield* readiness(host.id);
      yield* shutdownDevice(ready, input.deviceId, input.platform);
      yield* refreshAfterShutdown(ready);
    },
  );

  const screenshot: DeviceService["Service"]["screenshot"] = Effect.fn("DeviceService.screenshot")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      const bytes = yield* ready.devices.screenshot(device);
      const png = extractPng(bytes);
      if (png === undefined) {
        return yield* new DeviceOperationError({
          operation: "screenshot",
          reason: "hub_rejected",
          cause: `The hub returned ${bytes.length} bytes without a complete PNG.`,
        });
      }
      return { device, png };
    },
  );

  const resolveDevice = Effect.fn("DeviceService.resolveDevice")(function* (
    hostId: DeviceHostId | undefined,
    deviceId: DeviceId,
  ) {
    const host = yield* resolveHost(hostId);
    const ready = yield* readiness(host.id);
    const { state } = yield* SynchronizedRef.get(stateRef);
    const device =
      findDevice(state, host.id, deviceId) ?? findDevice(yield* refresh(ready), host.id, deviceId);
    if (!device) return yield* new DeviceNotFoundError({ hostId: host.id, deviceId });
    return { ready, device };
  });

  const detail: DeviceService["Service"]["detail"] = Effect.fn("DeviceService.detail")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      const read = yield* readDeviceDetail(ready, device.platform, device.id);
      return {
        hostId: ready.hostId,
        deviceId: device.id,
        settings: read.settings,
        foregroundApp: read.foregroundApp,
        readAt: DateTime.formatIso(yield* DateTime.now),
      };
    },
  );

  const action: DeviceService["Service"]["action"] = Effect.fn("DeviceService.action")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      yield* runDeviceAction(ready, device.platform, input);
      return yield* detail({ hostId: ready.hostId, deviceId: device.id });
    },
  );

  const sessionsForThread: DeviceService["Service"]["sessionsForThread"] = (threadId) =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.map(({ state }) => state.sessions.filter((session) => session.threadId === threadId)),
    );

  const locate = <T extends { readonly hostId: DeviceHostId }>(
    state: DeviceServiceState,
    input: { readonly hostId?: DeviceHostId | undefined; readonly deviceId: DeviceId },
    matches: ReadonlyArray<T>,
  ): Effect.Effect<Option.Option<T>, DeviceHostAmbiguousError | DeviceOnOtherHostError> => {
    const named = (id: DeviceHostId) => ({
      id,
      label: state.hosts.find((host) => host.id === id)?.label,
    });
    const onHost = matches.filter(
      (match) => input.hostId === undefined || match.hostId === input.hostId,
    );
    const hostIds = [...new Set(onHost.map((match) => match.hostId))];
    if (hostIds.length === 1) return Effect.succeedSome(onHost.at(-1)!);
    if (hostIds.length > 1) {
      return Effect.fail(
        new DeviceHostAmbiguousError({ deviceId: input.deviceId, hosts: hostIds.map(named) }),
      );
    }
    const elsewhere = [...new Set(matches.map((match) => match.hostId))];
    return input.hostId !== undefined && elsewhere.length > 0
      ? Effect.fail(
          new DeviceOnOtherHostError({
            deviceId: input.deviceId,
            host: named(input.hostId),
            hosts: elsewhere.map(named),
          }),
        )
      : Effect.succeedNone;
  };

  const locateDevice: DeviceService["Service"]["locateDevice"] = Effect.fn(
    "DeviceService.locateDevice",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    return yield* locate(
      state,
      input,
      state.devices.filter((device) => device.id === input.deviceId),
    );
  });

  const locateSession: DeviceService["Service"]["locateSession"] = Effect.fn(
    "DeviceService.locateSession",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    return yield* locate(
      state,
      input,
      state.sessions.filter(
        (session) => session.threadId === input.threadId && session.deviceId === input.deviceId,
      ),
    );
  });

  // Sessions live in memory, so this removes every launcher a previous run left behind.
  yield* pruneLaunchers;
  if (watchSettings) {
    const settingsChanges = yield* settings.subscribeChanges;
    yield* settingsChanges.pipe(
      Stream.runForEach(() => syncSettings),
      Effect.forkScoped,
    );
  }

  return {
    ...DeviceService.of({
      testHost,
      updateTool: Effect.fn("DeviceService.updateTool")(function (tool) {
        return lifecycleLock.withPermit(
          Effect.gen(function* () {
            if (!installTool)
              return yield* new DeviceOperationError({
                operation: "update device tool",
                reason: "request_failed",
                cause: new Error("Tool installation is unavailable in this device service."),
              });
            yield* installTool(tool);
            return yield* inspectHosts(true);
          }),
        );
      }),
      retryHost,
      inspect: inspectHosts().pipe(Effect.catch(() => publicState)),
      easAccount: Effect.fn("DeviceService.easAccount")(function () {
        return Effect.fail(
          new DeviceEasAccountError({
            reason: "Expo accounts are unavailable in this device service.",
          }),
        );
      }),
      simlockIdentity: Effect.fn("DeviceService.simlockIdentity")(function () {
        return Effect.fail(
          new DeviceSimlockIdentityError({
            reason: "Simlock hosts are unavailable in this device service.",
          }),
        );
      }),
      agentTarget: Effect.fn("DeviceService.agentTarget")(function* (input) {
        yield* syncEnabledHosts;
        const host = yield* resolveHost(input.hostId);
        const ready = yield* agentReadinessLocked(input.hostId, {
          projectId: input.projectId,
        });
        if (!ready)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason:
              "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
          });
        const { configPath, agentDeviceId, boundSession, installDirectory } =
          yield* lifecycleLock.withPermit(
            Effect.gen(function* () {
              if (!(yield* hasAgentAccess(input.projectId)) || hosts.get(host.id) !== host)
                return yield* new DeviceHostUnavailableError({
                  hostId: host.id,
                  hostLabel: host.label,
                  reason:
                    "Agent device access or host configuration changed while preparing the device.",
                });
              if (ready.devices.agentEndpoint) {
                const endpoint = yield* ready.devices.agentEndpoint(input.deviceId);
                return {
                  configPath: yield* configureAgent(input.hostId, endpoint, input.deviceId),
                  agentDeviceId: endpoint.agentDeviceId,
                  boundSession: endpoint.session,
                  installDirectory: endpoint.installDirectory,
                };
              }
              if (!ready.agentDevice)
                return yield* new DeviceHostUnavailableError({
                  hostId: host.id,
                  hostLabel: host.label,
                  reason: "This host has no agent-device daemon.",
                });
              return {
                configPath: yield* configureAgent(input.hostId, ready.agentDevice),
                agentDeviceId: input.deviceId,
                boundSession: undefined,
                installDirectory: undefined,
              };
            }),
          );
        const ownSession = yield* agentDeviceSession(
          input.threadId,
          input.hostId,
          input.deviceId,
        ).pipe(Effect.provideService(Digest.Digest, digest));
        if (boundSession) hostSessionLaunchers.add(ownSession);
        const session = boundSession ?? ownSession;
        return {
          agentDeviceId,
          session,
          args: ["--config", configPath, "--session", session],
          installDirectory,
        };
      }),
      agentLauncher: Effect.fn("DeviceService.agentLauncher")(function* ({
        targetArgs,
        ...target
      }) {
        if (!launchers)
          return yield* new DeviceHostUnavailableError({
            hostId: target.hostId,
            reason: "Agent launchers are unavailable in this device service.",
          });
        const session = yield* agentDeviceSession(
          target.threadId,
          target.hostId,
          target.deviceId,
        ).pipe(Effect.provideService(Digest.Digest, digest));
        return yield* launcherLock
          .withPermit(
            Effect.gen(function* () {
              if (!(yield* hasAgentAccess(target.projectId))) return Option.none();
              const { state } = yield* SynchronizedRef.get(stateRef);
              if (!state.sessions.some((live) => sameClaim(live, target))) return Option.none();
              const prior = boundLaunchers.get(session);
              return yield* Effect.gen(function* () {
                // Let file writes finish before cancellation can prune the binding.
                const launcher = yield* launchers
                  .bind({ session, targetArgs })
                  .pipe(Effect.uninterruptible);
                const { state } = yield* SynchronizedRef.get(stateRef);
                const liveClaim = state.sessions.find((live) => sameClaim(live, target));
                if (!(yield* hasAgentAccess(target.projectId)) || !liveClaim) return Option.none();
                boundLaunchers.set(session, { launcher, projectId: target.projectId });
                // A successful overlapping open may have reused the original acquisition.
                preparedClaims.add(liveClaim);
                return Option.some(launcher);
              }).pipe(
                Effect.onExit((exit) =>
                  Exit.isSuccess(exit) && Option.isSome(exit.value)
                    ? Effect.void
                    : Effect.gen(function* () {
                        const keepPrior =
                          prior !== undefined &&
                          (yield* hasAgentAccess(prior.projectId).pipe(
                            Effect.orElseSucceed(() => false),
                          )) &&
                          (yield* hasAgentAccess(target.projectId).pipe(
                            Effect.orElseSucceed(() => false),
                          ));
                        yield* pruneLaunchersLocked(keepPrior ? undefined : session);
                      }),
                ),
              );
            }),
          )
          .pipe(claimPreparationLock.withPermit);
      }),
      state: publicState,
      subscribe: PubSub.subscribe(statePubSub),
      configure,
      list,
      open,
      close,
      shutdown,
      detail,
      action,
      screenshot,
      locateDevice,
      locateSession,
      readiness,
      readinessIfSupported,
      agentReadinessIfSupported,
      currentReadiness,
      sessionsForThread,
    }),
    setHostStatus,
    withLifecycleLock: lifecycleLock.withPermit,
    syncSettings,
    claimedHosts: snapshot.pipe(
      Effect.map((state) => new Set(state.sessions.map((session) => session.hostId))),
    ),
    refreshHosts: Effect.gen(function* () {
      for (const [hostId, entry] of pendingCleanup) {
        if (hosts.get(hostId) !== entry.host) pendingCleanup.delete(hostId);
      }
      if (
        !(yield* readDeviceSettings.pipe(
          Effect.map((value) => value.enabled),
          Effect.orElseSucceed(() => false),
        ))
      )
        return;
      const summaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
      const unchanged = (id: DeviceHostId) =>
        hosts.has(id) && hosts.get(id) === publishedHosts.get(id);
      for (const hostId of hubSuspended) {
        if (!unchanged(hostId)) hubSuspended.delete(hostId);
      }
      for (const hostId of agentSuspended) {
        if (!unchanged(hostId)) agentSuspended.delete(hostId);
      }
      yield* publish((state) => ({
        ...state,
        hosts: summaries,
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => unchanged(id)),
        ),
        devices: state.devices.filter((device) => unchanged(device.hostId)),
        sessions: state.sessions.filter((session) => unchanged(session.hostId)),
      }));
      publishedHosts = new Map(hosts);
    }),
  };
});

/** @public */
/** @public */
export const make = Effect.gen(function* () {
  const localHost = yield* DeviceHost.DeviceHost;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const scope = yield* Scope.Scope;
  const hosts = new Map<DeviceHostId, DeviceHost.DeviceHost["Service"]>([
    [localHost.id, localHost],
  ]);
  const digest = yield* Digest.Digest;
  const configPath = (hostId: DeviceHostId, deviceId?: DeviceId) =>
    agentDeviceConfigPath(config.stateDir, hostId, path, deviceId).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
  const configureAgent = Effect.fn("DeviceService.configureAgent")(
    function* (
      hostId: DeviceHostId,
      endpoint: DeviceHost.AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
      deviceId?: DeviceId,
    ) {
      const file = yield* configPath(hostId, deviceId);
      yield* writeAgentDeviceConfig(file, endpoint);
      return file;
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({
          operation: "configure agent",
          reason: "settings_failed",
          cause,
        }),
    ),
  );
  const agentCli = resolveNodeExecutable("Device automation").pipe(
    Effect.andThen(ensureAgentDevice(config.baseDir)),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.map((tool) => tool.entryPath),
    Effect.mapError((error) =>
      error._tag === "NodeRuntimeUnavailableError"
        ? new DeviceHostUnavailableError({
            hostId: LOCAL_DEVICE_HOST_ID,
            hostLabel: LOCAL_DEVICE_HOST_LABEL,
            reason: nodeRuntimeUnavailableMessage("Device automation"),
            cause: error,
          })
        : new DeviceOperationError({
            operation: "install agent CLI",
            reason: "command_failed",
            cause: error,
          }),
    ),
  );
  const launchers: AgentDeviceLaunchers = {
    bind: Effect.fn("DeviceService.bindLauncher")(
      function* (input) {
        const entryPath = yield* agentCli;
        // The unbound launcher stays current for agents that still call it with flags.
        yield* ensureAgentDeviceShim({ entryPath, stateDir: config.stateDir });
        return yield* bindAgentDeviceLauncher({ entryPath, stateDir: config.stateDir, ...input });
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchTags({
        NodeRuntimeUnavailableError: (cause) =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              hostLabel: LOCAL_DEVICE_HOST_LABEL,
              reason: nodeRuntimeUnavailableMessage("Device automation"),
              cause,
            }),
          ),
        PlatformError: (cause) =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              hostLabel: LOCAL_DEVICE_HOST_LABEL,
              reason: "Could not prepare the agent-device launcher.",
              cause,
            }),
          ),
      }),
    ),
    prune: (live) =>
      pruneAgentDeviceLaunchers({ stateDir: config.stateDir, live }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    // Best effort: an unreachable host fails fast in the launcher's connection check, and the
    // launcher goes either way. Only a failed or timed-out close can leave the device claimed.
    release: (launcher) =>
      resolveNodeExecutable("Device automation").pipe(
        Effect.flatMap((node) =>
          runner.run({
            command: node,
            args: [path.join(path.dirname(launcher), "agent-device-launcher.mjs"), "close"],
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            timeout: "15 seconds",
            timeoutBehavior: "timedOutResult",
          }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.flatMap((result) => {
          const outcome = agentDeviceCloseOutcome(result);
          return outcome === "failed" || outcome === "timed-out"
            ? Effect.logWarning("Could not end the agent-device session", {
                launcher,
                outcome,
                stderr: result.stderr.slice(-500),
              })
            : Effect.void;
        }),
        Effect.tapError((cause) =>
          Effect.logWarning("Could not end the agent-device session", { launcher, cause }),
        ),
        Effect.ignore,
      ),
  };
  const probeContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.probe>>>();
  const localTargetContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof isLocalSshDeviceHost>>>();
  const service = yield* makeWithHosts(
    hosts,
    (host) =>
      Effect.gen(function* () {
        if (yield* isLocalSshDeviceHost(host).pipe(Effect.provide(localTargetContext))) {
          return yield* localHost.summary;
        }
        return yield* SshDeviceHost.probe(host).pipe(Effect.provide(probeContext));
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "DeviceHostError" &&
          (isSshCommandError(error.cause) ||
            SshDeviceHost.isSshConnectError(error.cause) ||
            SshDeviceHost.isSshWindowsHostError(error.cause))
            ? new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason: sshProbeFailureMessage(error),
                cause: error,
              })
            : new DeviceOperationError({
                operation: "probe host",
                reason: "request_failed",
                cause: error,
              }),
        ),
      ),
    configureAgent,
    (tool) =>
      (tool === "hub" ? ensureDeviceHub(config.baseDir) : ensureAgentDevice(config.baseDir)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "update device tool",
              reason:
                cause.reason === "npm_not_found" ? "package_manager_missing" : "command_failed",
              // npm's stderr can carry registry credentials; expose only the reason and exit code.
              ...(cause.exitCode !== undefined ? { exitCode: cause.exitCode } : {}),
              cause,
            }),
        ),
      ),
    launchers,
    false,
    (): Effect.Effect<void, DeviceError> =>
      reconcileSavedHosts.pipe(
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "configure",
              reason: "settings_failed",
              cause,
            }),
        ),
      ),
  );
  const hostContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.make>>>();
  const easContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof EasDeviceHost.make>>>();
  const simlockContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SimlockDeviceHost.make>>>();
  const simlockAgentCli = Effect.fn("DeviceService.simlockAgentCli")(
    function* (hostId: string) {
      const nodePath = yield* resolveNodeExecutable("Device automation");
      const tool = yield* ensureAgentDevice(config.baseDir).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceHost.DeviceHostError({ hostId, step: "installing agent tools", cause }),
        ),
      );
      return { nodePath, entryPath: tool.entryPath };
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
  );
  const configured = new Map<string, { config: DeviceHostConfig; scope: Scope.Closeable }>();
  const unchanged = (current: DeviceHostConfig, previous: DeviceHostConfig) =>
    current.kind === "ssh" && previous.kind === "ssh"
      ? current.label === previous.label &&
        current.target === previous.target &&
        current.port === previous.port &&
        current.identityFile === previous.identityFile
      : JSON.stringify(current) === JSON.stringify(previous);
  const reconcileLock = yield* Semaphore.make(1);
  let reconcilePending = false;
  let reconciledSignature: string | undefined;
  const hostSignature = (value: Effect.Success<typeof settings.getSettings>) =>
    value.enableDeviceSupport ? JSON.stringify(configuredHosts(value)) : undefined;
  const reconcileSnapshot = Effect.fnUntraced(function* (
    current: Effect.Success<typeof settings.getSettings>,
  ) {
    const saved = configuredHosts(current);
    const next = current.enableDeviceSupport
      ? yield* remoteSshDeviceHosts(saved).pipe(Effect.provide(localTargetContext))
      : saved;
    const removed = yield* service.withLifecycleLock(
      Effect.gen(function* () {
        const removed: Array<{ id: string; scope: Scope.Closeable }> = [];
        const claimed = yield* service.claimedHosts;
        for (const [id, previous] of configured) {
          if (!current.enableDeviceSupport && claimed.has(id)) continue;
          if (next.some((host) => host.id === id && unchanged(host, previous.config))) continue;
          hosts.delete(id);
          configured.delete(id);
          removed.push({ id, scope: previous.scope });
        }
        if (removed.length > 0) yield* service.refreshHosts;
        return removed;
      }),
    );
    // Stop old writers before deleting config files or publishing replacements, without blocking healthy hosts.
    yield* Effect.forEach(
      removed,
      ({ id, scope }) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          yield* fs.remove(yield* configPath(id), { force: true }).pipe(Effect.ignore);
        }),
      { concurrency: 4, discard: true },
    );
    reconcilePending ||= removed.length > 0;
    if (!current.enableDeviceSupport) return;
    yield* service.withLifecycleLock(
      Effect.gen(function* () {
        if (!(yield* settings.getSettings).enableDeviceSupport) return;
        let added = false;
        for (const host of next) {
          if (configured.has(host.id)) continue;
          added = true;
          const hostScope = yield* Scope.fork(scope);
          if (host.kind === "simlock") {
            // Closing this scope releases the host's leases back to the pool.
            const instance = yield* SimlockDeviceHost.make(host, simlockAgentCli(host.id)).pipe(
              Effect.provideService(Scope.Scope, hostScope),
              Effect.provide(simlockContext),
            );
            hosts.set(host.id, instance);
            configured.set(host.id, { config: host, scope: hostScope });
            // Ask the gateway now, so a refused token shows in Settings before anyone opens a device.
            if ((yield* settings.getSettings).enableDeviceSupport)
              yield* instance
                .platformAvailability("ios")
                .pipe(
                  Effect.andThen(service.withLifecycleLock(service.refreshHosts)),
                  Effect.forkIn(hostScope),
                );
            continue;
          }
          if (host.kind === "eas") {
            // Closing this scope stops the host's running sessions, so a changed
            // limit or token never leaves a billed session behind.
            const instance = yield* EasDeviceHost.make(host).pipe(
              Effect.provideService(Scope.Scope, hostScope),
              Effect.provide(easContext),
            );
            hosts.set(host.id, instance);
            configured.set(host.id, { config: host, scope: hostScope });
            continue;
          }
          const instance = yield* SshDeviceHost.make(
            host,
            (ready) =>
              (ready.agentDevice
                ? configureAgent(host.id, ready.agentDevice).pipe(Effect.asVoid)
                : Effect.void
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new DeviceHost.DeviceHostError({
                      hostId: host.id,
                      step: "configuring agent access",
                      cause: error,
                    }),
                ),
              ),
            (status, detail) =>
              service
                .setHostStatus(host.id, { status, ...(detail ? { detail } : {}) })
                .pipe(Effect.asVoid),
          ).pipe(Effect.provideService(Scope.Scope, hostScope), Effect.provide(hostContext));
          hosts.set(host.id, instance);
          configured.set(host.id, { config: host, scope: hostScope });
        }
        // Refresh again after removed scopes closed so a late status write from an old host cannot linger.
        if (added || reconcilePending) {
          yield* service.refreshHosts;
          reconcilePending = false;
        }
      }),
    );
  });
  const reconcileSavedHosts = Effect.gen(function* () {
    for (;;) {
      const current = yield* settings.getSettings;
      const signature = hostSignature(current);
      if (signature !== undefined && signature === reconciledSignature) return;
      reconciledSignature = undefined;
      yield* reconcileSnapshot(current);
      if (signature === hostSignature(yield* settings.getSettings)) {
        reconciledSignature = signature;
        return;
      }
    }
  }).pipe(reconcileLock.withPermit, Effect.withSpan("DeviceService.reconcile"));
  const changes = yield* settings.subscribeChanges;
  // Each kind has its own settings list; an id two lists share stays the first one's.
  const configuredHosts = (value: {
    readonly deviceHosts: ReadonlyArray<SshDeviceHostConfig>;
    readonly easDeviceHosts: ReadonlyArray<EasDeviceHostConfig>;
    readonly simlockDeviceHosts: ReadonlyArray<SimlockDeviceHostConfig>;
    readonly simlockDeviceHostsEnabled: boolean;
  }): ReadonlyArray<DeviceHostConfig> => {
    const hosts: Array<DeviceHostConfig> = [...value.deviceHosts];
    for (const host of [
      ...value.easDeviceHosts,
      ...(value.simlockDeviceHostsEnabled ? value.simlockDeviceHosts : []),
    ]) {
      if (!hosts.some((existing) => existing.id === host.id)) hosts.push(host);
    }
    return hosts;
  };
  yield* reconcileSavedHosts;
  yield* changes.pipe(
    Stream.runForEach(() => service.syncSettings.pipe(Effect.andThen(reconcileSavedHosts))),
    Effect.forkIn(scope),
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach(configured.values(), (value) => Scope.close(value.scope, Exit.void), {
      discard: true,
      concurrency: 4,
    }),
  );
  const easAccount: DeviceService["Service"]["easAccount"] = Effect.fn("DeviceService.easAccount")(
    function* (input) {
      const saved =
        input.hostId === undefined
          ? ""
          : ((yield* settings.getSettings).easDeviceHosts.find((host) => host.id === input.hostId)
              ?.accessToken ?? "");
      const credential = yield* EasDeviceHost.resolveSavedExpoCredential(
        secrets,
        input.accessToken ?? saved,
      );
      const viewer = yield* makeExpoApi(yield* HttpClient.HttpClient, credential).viewer;
      return { signedInAs: viewer.name, credentialSource: credential.source, apps: viewer.apps };
    },
    Effect.provide(easContext),
    // Only bounded text reaches the browser: the credential errors' own
    // guidance, or a category for what Expo answered, never Expo's text.
    Effect.mapError(
      (cause) =>
        new DeviceEasAccountError({
          reason:
            cause._tag === "ExpoApiError"
              ? cause.status === 401 || cause.status === 403
                ? `Expo rejected the credential (HTTP ${cause.status}).`
                : cause.rejected
                  ? "Expo refused the account check."
                  : "Could not complete the Expo account check."
              : cause.message,
        }),
    ),
  );

  const simlockIdentity: DeviceService["Service"]["simlockIdentity"] = Effect.fn(
    "DeviceService.simlockIdentity",
  )(
    function* (input) {
      const environment = yield* HostProcess.Environment;
      const gatewayUrl = (
        input.gatewayUrl || SimlockDeviceHost.machineSimlockToken(environment)?.gatewayUrl
      )?.replace(/\/$/, "");
      if (!gatewayUrl)
        return yield* new DeviceSimlockIdentityError({
          reason: "This machine's agent-device does not point at a Simlock gateway.",
        });
      const savedHost =
        input.hostId === undefined
          ? undefined
          : (yield* settings.getSettings).simlockDeviceHosts.find(
              (host) => host.id === input.hostId,
            );
      const token = input.agentToken
        ? {
            agentToken: yield* requireSettingsSecret(secrets, input.agentToken),
            source: "entered" as const,
          }
        : yield* SimlockDeviceHost.resolveSimlockToken(secrets, gatewayUrl, savedHost, environment);
      if (!token)
        return yield* new DeviceSimlockIdentityError({
          reason: savedHost?.agentToken
            ? "The saved token is for another gateway. Enter one for this gateway."
            : "No agent token for this gateway on this machine.",
        });
      const identity = yield* SimlockDeviceHost.simlockIdentity(gatewayUrl, token.agentToken).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceSimlockIdentityError({
              reason: SimlockDeviceHost.describeGatewayFailure(
                cause,
                gatewayUrl,
                token.source === "env" ? "this machine" : "this environment",
              ),
            }),
        ),
      );
      if (identity.role !== "agent")
        return yield* new DeviceSimlockIdentityError({
          reason: `That is a ${identity.role} token. Create one with --role agent.`,
        });
      return { gatewayUrl, signedInAs: identity.name, tokenSource: token.source };
    },
    Effect.catchTags({
      ServerSettingsError: () =>
        Effect.fail(new DeviceSimlockIdentityError({ reason: "Could not read the saved token." })),
      SettingsSecretUnresolvedError: (error) =>
        Effect.fail(new DeviceSimlockIdentityError({ reason: error.message })),
    }),
    Effect.provide(simlockContext),
  );

  return {
    ...service,
    easAccount,
    simlockIdentity,
  };
});

export const layer = Layer.effect(DeviceService, make).pipe(
  Layer.provide(LocalDeviceHost.layer),
  Layer.provide(SecretResolverLayer.layer),
);

export const stateStream = (service: DeviceService["Service"]): Stream.Stream<DeviceServiceState> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading so no change is lost.
      const subscription = yield* service.subscribe;
      const initial = yield* service.state;
      return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.scoped);
