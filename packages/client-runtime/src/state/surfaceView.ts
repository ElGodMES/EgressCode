import {
  WS_METHODS,
  type SubscribeSurfaceSharingInput,
  type SurfaceClearInput,
  type SurfaceClearResult,
  type SurfaceReportInput,
  type SurfaceReportResult,
  type SurfaceSharingState,
  type SurfaceView,
  type ThreadId,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribeDynamicWithSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

export type SurfaceOwnershipSnapshot =
  | readonly [session: RpcSession, state: SurfaceSharingState]
  | null;

export function createSurfaceViewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
      JSON.stringify([environmentId, input.threadId]),
  };
  return {
    report: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:surface:report",
      tag: WS_METHODS.surfaceReport,
      scheduler,
      concurrency,
    }),
    clear: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:surface:clear",
      tag: WS_METHODS.surfaceClear,
      scheduler,
      concurrency,
    }),
    ownership: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:surface:ownership",
      idleTtlMs: 0,
      subscribe: (input: SubscribeSurfaceSharingInput) =>
        Stream.concat(
          Stream.make(null),
          Stream.concat(
            subscribeDynamicWithSession(WS_METHODS.subscribeSurfaceSharing, () =>
              Effect.succeed(input),
            ),
            Stream.make(null),
          ),
        ).pipe(Stream.rechunk(1)),
    }),
  };
}

export const idleSurfaceViewSnapshot = {
  generation: null as string | null,
  acknowledgedView: undefined as SurfaceView | undefined,
  releasedGeneration: null as string | null,
  pending: false,
  stopping: false,
  outputRevoking: false,
  outputTerminalId: null as string | null,
};

const retryDelays = [100, 250, 500, 1000, 2000] as const;

interface SurfaceViewControllerCommands {
  report: (input: SurfaceReportInput) => Promise<SurfaceReportResult | undefined>;
  clear: (input: SurfaceClearInput) => Promise<SurfaceClearResult | undefined>;
  watchRelease?: (observe: (ownership: SurfaceSharingState | null) => void) => () => void;
}

const controllersByRegistry = new WeakMap<
  object,
  Map<string, ReturnType<typeof createSurfaceViewController>>
>();

export function acquireSurfaceViewController(
  registry: object,
  environmentId: string,
  threadId: ThreadId,
  commands: SurfaceViewControllerCommands,
) {
  let controllers = controllersByRegistry.get(registry);
  if (!controllers) {
    controllers = new Map();
    controllersByRegistry.set(registry, controllers);
  }
  const key = JSON.stringify([environmentId, threadId]);
  const existing = controllers.get(key);
  if (existing) return existing;
  const controller = createSurfaceViewController({ threadId, ...commands }, () => {
    if (controllers.get(key) === controller) controllers.delete(key);
  });
  controllers.set(key, controller);
  return controller;
}

export function createSurfaceViewController(
  { threadId, ...commands }: SurfaceViewControllerCommands & { threadId: ThreadId },
  onIdleDetach?: () => void,
) {
  let mounted = false;
  let unresolvedClaim: { expectedGeneration: string | null } | undefined;
  let state = idleSurfaceViewSnapshot;
  const listeners = new Set<() => void>();
  let ownership: SurfaceSharingState | null | undefined;
  let observation = 0;
  let sequence = 0;
  let lastKey: string | undefined;
  let desired: { view: SurfaceView; key: string; retry: boolean; attempts: number } | undefined;
  let updateBlocked = false;
  let outputMayBeShared = false;
  let retryTimer: ReturnType<typeof Effect.runFork> | undefined;
  let unwatchRelease: (() => void) | undefined;
  let release:
    | {
        generation: string | null;
        attempts: number;
        recover: boolean;
        awaitingAmbiguousClaim: boolean;
        ambiguousExpectedGeneration: string | null;
        completion: ReturnType<typeof Promise.withResolvers<void>>;
      }
    | undefined;
  let busy = false;

  const publish = (next: Partial<typeof state>) => {
    const snapshot = { ...state, ...next };
    const acknowledged = snapshot.acknowledgedView;
    const ackActive = acknowledged?.state === "open" ? acknowledged.active : null;
    const desiredActive = desired?.view.state === "open" ? desired.view.active : null;
    const desiredSharesOutput =
      !updateBlocked && desiredActive?.kind === "terminal" && desiredActive.outputShared;
    const ackSharesOutput = ackActive?.kind === "terminal" && ackActive.outputShared;
    snapshot.outputRevoking =
      outputMayBeShared && snapshot.generation !== null && !ackSharesOutput && !desiredSharesOutput;
    snapshot.outputTerminalId = null;
    if (snapshot.generation !== null && !release) {
      if (desiredSharesOutput) snapshot.outputTerminalId = desiredActive.terminalId ?? null;
      else if (!desired && ackSharesOutput)
        snapshot.outputTerminalId = ackActive.terminalId ?? null;
    }
    if (
      snapshot.generation === state.generation &&
      snapshot.acknowledgedView === state.acknowledgedView &&
      snapshot.releasedGeneration === state.releasedGeneration &&
      snapshot.pending === state.pending &&
      snapshot.stopping === state.stopping &&
      snapshot.outputRevoking === state.outputRevoking &&
      snapshot.outputTerminalId === state.outputTerminalId
    )
      return;
    state = snapshot;
    listeners.forEach((listener) => listener());
  };

  const cancelRetry = () => {
    retryTimer?.interruptUnsafe();
    retryTimer = undefined;
  };

  const forget = () => {
    cancelRetry();
    desired = undefined;
    lastKey = undefined;
    updateBlocked = false;
    outputMayBeShared = false;
    publish({ generation: null, acknowledgedView: undefined });
  };

  const evictIfDetached = () => {
    if (!mounted && !busy && !release && !unresolvedClaim) onIdleDetach?.();
  };

  const finishRelease = () => {
    const request = release;
    release = undefined;
    cancelRetry();
    unwatchRelease?.();
    unwatchRelease = undefined;
    request?.completion.resolve();
    evictIfDetached();
  };

  const scheduleRetry = (delay: number) => {
    retryTimer = Effect.runFork(
      Effect.sleep(delay).pipe(
        Effect.map(() => {
          retryTimer = undefined;
          startDrain();
        }),
      ),
    );
  };

  const drain = async () => {
    try {
      while (true) {
        if (release) {
          const request = release;
          request.generation ??= ownership?.owner === "self" ? ownership.generation : null;
          const generation = request.generation;
          if (generation === null && request.awaitingAmbiguousClaim) return;
          const result =
            generation === null
              ? undefined
              : await commands.clear({ threadId, generation }).catch(() => undefined);
          if (release !== request) continue;
          if (result !== undefined && generation !== null) {
            if (state.generation === generation) forget();
            publish({ releasedGeneration: generation });
          } else if (request.recover && generation !== null) {
            scheduleRetry(retryDelays[request.attempts] ?? retryDelays[4]);
            request.attempts = Math.min(request.attempts + 1, retryDelays.length - 1);
            return;
          }
          finishRelease();
          continue;
        }

        const generation = state.generation;
        const request = desired;
        if (!request || generation === null || request.key === lastKey || updateBlocked) return;
        let { view, key } = request;
        const acknowledged = state.acknowledgedView;
        const previous = acknowledged?.state === "open" ? acknowledged.active : null;
        const active = view.state === "open" ? view.active : null;
        if (
          active?.kind === "terminal" &&
          active.outputShared &&
          (previous?.kind !== "terminal" || previous.terminalId !== active.terminalId)
        ) {
          // The destination grants output only after it knows which pane is active.
          view = { state: "open", active: { ...active, outputShared: false } };
          key = JSON.stringify(view);
        }
        const reported = view.state === "open" ? view.active : null;
        const sharesOutput = reported?.kind === "terminal" && reported.outputShared;
        const hadOutputGrant = outputMayBeShared;
        if (sharesOutput) outputMayBeShared = true;
        publish({ pending: true });
        const result = await commands
          .report({
            threadId,
            action: "update",
            generation,
            sequence: ++sequence,
            view,
          })
          .catch(() => undefined);
        if (state.generation !== generation) continue;
        if (result?.status === "accepted") {
          lastKey = key;
          outputMayBeShared = sharesOutput;
          publish({ acknowledgedView: view });
          continue;
        }
        if (result?.status === "conflict") outputMayBeShared = hadOutputGrant;
        else lastKey = undefined;
        if (release || desired !== request) continue;
        if (result === undefined && sharesOutput && reported?.kind === "terminal") {
          const revoked: SurfaceView = {
            state: "open",
            active: { ...reported, outputShared: false },
          };
          desired = { view: revoked, key: JSON.stringify(revoked), retry: true, attempts: 0 };
          publish({ pending: true });
          continue;
        }
        const delay = retryDelays[request.attempts++];
        if (result?.status === "conflict" || !request.retry || delay === undefined) {
          if (request.retry && outputMayBeShared && !sharesOutput) {
            void stop(generation, true);
            continue;
          }
          updateBlocked = true;
        } else {
          scheduleRetry(delay);
        }
        return;
      }
    } finally {
      busy = false;
      publish({ pending: retryTimer !== undefined, stopping: release !== undefined });
      evictIfDetached();
    }
  };

  const startDrain = () => {
    if (busy || retryTimer !== undefined) return;
    busy = true;
    void drain();
  };

  const stop = (expectedGeneration?: string, recover = false) => {
    if (release) {
      release.recover ||= recover;
      return release.completion.promise;
    }
    const generation =
      expectedGeneration ??
      state.generation ??
      (ownership?.owner === "self" ? ownership.generation : null);
    const awaitingAmbiguousClaim = recover && unresolvedClaim !== undefined && generation === null;
    if (
      (generation === null || generation === state.releasedGeneration) &&
      !busy &&
      !awaitingAmbiguousClaim
    )
      return Promise.resolve();
    const completion = Promise.withResolvers<void>();
    const active = desired?.view.state === "open" ? desired.view.active : null;
    const pendingAutoRevocation =
      outputMayBeShared &&
      desired?.retry === true &&
      !(active?.kind === "terminal" && active.outputShared);
    release = {
      generation,
      completion,
      attempts: 0,
      recover: recover || pendingAutoRevocation,
      awaitingAmbiguousClaim,
      ambiguousExpectedGeneration: unresolvedClaim?.expectedGeneration ?? null,
    };
    updateBlocked = true;
    cancelRetry();
    publish({ pending: true, stopping: true });
    startDrain();
    return completion.promise;
  };

  const queue = (view: SurfaceView, key: string, retry: boolean) => {
    if (state.generation === null || release) return;
    desired = { view, key, retry, attempts: 0 };
    updateBlocked = false;
    cancelRetry();
    if (busy) publish({});
    startDrain();
  };

  const supersedesUnresolvedClaim = (next: SurfaceSharingState | null) =>
    unresolvedClaim !== undefined &&
    (next === null ||
      next.owner === "self" ||
      (next.owner === "other" && next.generation !== unresolvedClaim.expectedGeneration));

  const observe = (next: SurfaceSharingState | null) => {
    const isSameOwnership =
      ownership === next ||
      (ownership != null &&
        next !== null &&
        ownership.owner === next.owner &&
        ownership.generation === next.generation);
    if (isSameOwnership && !(release !== undefined && next === null)) return;
    const endsRelease =
      release !== undefined &&
      (next === null ||
        (release.awaitingAmbiguousClaim &&
          next.owner === "other" &&
          next.generation !== release.ambiguousExpectedGeneration));
    ownership = next;
    observation++;
    if (supersedesUnresolvedClaim(next)) unresolvedClaim = undefined;
    if (
      state.generation !== null &&
      (next?.owner !== "self" || next.generation !== state.generation)
    )
      forget();
    if (
      release &&
      (endsRelease ||
        (release.generation !== null &&
          (next?.owner !== "self" || next.generation !== release.generation)))
    ) {
      finishRelease();
    } else if (release?.generation === null && next?.owner === "self") {
      release.generation = next.generation;
      release.awaitingAmbiguousClaim = false;
      startDrain();
    }
    if (!busy) publish({ pending: retryTimer !== undefined, stopping: release !== undefined });
  };

  return {
    bindLifetime(node: object | null, nextCommands = commands) {
      if (!node) return;
      const wasMounted = mounted;
      mounted = true;
      commands = nextCommands;
      if (!wasMounted && (release?.awaitingAmbiguousClaim || (unresolvedClaim && !release))) {
        unresolvedClaim = undefined;
        finishRelease();
        publish({ pending: false, stopping: false });
      }
      return () => {
        mounted = false;
        void stop(undefined, true);
        if (release && !unwatchRelease) {
          const unwatch = commands.watchRelease?.(observe);
          if (release) unwatchRelease = unwatch;
          else unwatch?.();
        }
        evictIfDetached();
      };
    },
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async claim(expectedGeneration: string | null, view: SurfaceView) {
      if (busy || state.stopping || state.generation !== null) return;
      busy = true;
      const submittedObservation = observation;
      publish({ pending: true });
      try {
        let result: SurfaceReportResult | undefined;
        try {
          result = await commands.report({ threadId, action: "claim", expectedGeneration, view });
        } catch {
          result = undefined;
        }
        const resolvedDuringClaim =
          submittedObservation !== observation &&
          (ownership === null ||
            ownership?.owner === "self" ||
            (ownership?.owner === "other" && ownership.generation !== expectedGeneration));
        unresolvedClaim =
          result === undefined && !resolvedDuringClaim ? { expectedGeneration } : undefined;
        if (result?.status !== "accepted") {
          if (!mounted && unresolvedClaim && release?.recover && release.generation === null) {
            release.awaitingAmbiguousClaim = true;
            release.ambiguousExpectedGeneration = expectedGeneration;
          }
          return;
        }
        if (release) release.generation = result.generation;
        if (
          submittedObservation !== observation &&
          (ownership?.owner !== "self" || ownership.generation !== result.generation)
        )
          return;
        sequence = 0;
        lastKey = JSON.stringify(view);
        const active = view.state === "open" ? view.active : null;
        outputMayBeShared = active?.kind === "terminal" && active.outputShared;
        publish({
          generation: result.generation,
          acknowledgedView: view,
          releasedGeneration: null,
        });
      } finally {
        await drain();
      }
    },
    update(view: SurfaceView, key = JSON.stringify(view)) {
      queue(view, key, false);
    },
    syncView(view: SurfaceView, key: string) {
      if (key !== desired?.key) queue(view, key, true);
    },
    stop: (expectedGeneration?: string) => stop(expectedGeneration),
    observe,
  };
}
