import {
  AuthFilesystemReadScope,
  AuthTerminalReadScope,
  SurfaceView,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type OrchestrationV2StoredEvent,
  type SurfaceClearInput,
  type SurfaceClearResult,
  type SurfaceReportInput,
  type SurfaceReportResult,
  type SurfaceSharingState,
  type SurfaceStatus,
  type SurfaceViewTarget,
  type TerminalOpenInput,
  type ThreadId,
} from "@egresscode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";

export interface SurfaceConnection {
  readonly connectionId: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

type TerminalId = TerminalOpenInput["terminalId"];

export interface SurfaceTerminalGrant {
  readonly generation: string;
  readonly terminalId: TerminalId;
}

type SurfaceThread = Pick<
  OrchestrationV2AppThread,
  "projectId" | "archivedAt" | "deletedAt" | "guestShare" | "linkOrigin"
>;
type DeviceTarget = NonNullable<Extract<SurfaceViewTarget, { kind: "device" }>["target"]>;

interface Lease {
  readonly connectionId: string;
  readonly generation: string;
  readonly sequence: number;
  readonly since: number;
  readonly view: SurfaceView;
  readonly grant: SurfaceTerminalGrant | undefined;
}

const lifecycleTypes = ["thread.archived", "thread.deleted", "thread.guest-share-updated"] as const;

function invalidatesLease({ event }: OrchestrationV2StoredEvent) {
  if (event.type === "thread.archived" || event.type === "thread.deleted") return true;
  return (
    event.type === "thread.guest-share-updated" &&
    event.payload.guestShare != null &&
    Date.parse(event.payload.guestShare.expiresAt) > DateTime.toEpochMillis(event.occurredAt)
  );
}

interface Lifecycle {
  readonly sequence: Effect.Effect<number | null>;
  readonly changedSince: (threadId: ThreadId, sequence: number) => Effect.Effect<boolean>;
  readonly invalidations: (
    onSubscribed: Effect.Effect<void>,
  ) => Stream.Stream<{ readonly threadId: ThreadId; readonly sequence: number }, Error>;
}

const unavailable: SurfaceStatus = { state: "unavailable" };
const conflict: SurfaceReportResult = { status: "conflict" };
const noOwner: SurfaceSharingState = { owner: "none", generation: null };
const decodeView = Schema.decodeUnknownOption(SurfaceView);
const activeTerminal = (view: SurfaceView) =>
  view.state === "open" && view.active?.kind === "terminal" ? view.active : undefined;

function filterTarget(
  target: SurfaceViewTarget,
  thread: SurfaceThread,
  filesystem: boolean,
  terminal: boolean,
): SurfaceViewTarget {
  switch (target.kind) {
    case "file":
      return filesystem ? target : { kind: "file" };
    case "files":
      return filesystem ? target : { kind: "files" };
    case "diff":
      if (!filesystem && target.selection?.path !== undefined) {
        const { path: _path, ...selection } = target.selection;
        return { kind: "diff", selection };
      }
      return target;
    case "terminal":
      return terminal ? target : { kind: "terminal", outputShared: false };
    case "pull-request":
      return target.reference?.projectId === thread.projectId ? target : { kind: "pull-request" };
    case "issue":
      return target.reference?.projectId === thread.projectId ? target : { kind: "issue" };
    case "side-chat":
      return { kind: "side-chat" };
    default:
      return target;
  }
}

export const make = Effect.fn("SurfaceViewService.make")(function* (options: {
  readonly environmentId: EnvironmentId;
  readonly findThread: (threadId: ThreadId) => Effect.Effect<SurfaceThread | null>;
  readonly isThreadDevice: (threadId: ThreadId, target: DeviceTarget) => Effect.Effect<boolean>;
  readonly lifecycle?: Lifecycle;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const leases = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, Lease>>(new Map());

  const lock = yield* Semaphore.make(1);
  let lifecycleAvailable = options.lifecycle === undefined;
  const withoutLease = (current: ReadonlyMap<ThreadId, Lease>, threadId: ThreadId) => {
    if (!current.has(threadId)) return current;
    const next = new Map(current);
    next.delete(threadId);
    return next;
  };
  const lifecycle = options.lifecycle;
  if (lifecycle) {
    const onSubscribed = lock.withPermit(
      Effect.sync(() => {
        lifecycleAvailable = true;
      }),
    );
    const revokeLeases = lock.withPermit(
      Effect.gen(function* () {
        lifecycleAvailable = false;
        yield* SubscriptionRef.set(leases, new Map());
      }),
    );

    yield* Effect.suspend(() =>
      lifecycle.invalidations(onSubscribed).pipe(
        Stream.runForEach(({ threadId, sequence }) =>
          lock.withPermit(
            SubscriptionRef.update(leases, (current) => {
              const lease = current.get(threadId);
              return lease && lease.since < sequence ? withoutLease(current, threadId) : current;
            }),
          ),
        ),
      ),
    ).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          revokeLeases.pipe(
            Effect.andThen(Effect.logError("Surface sharing lifecycle listener failed", error)),
          ),
        onSuccess: () =>
          revokeLeases.pipe(
            Effect.andThen(Effect.logError("Surface sharing lifecycle listener ended")),
          ),
      }),
      Effect.andThen(Effect.sleep("1 second")),
      Effect.forever,
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  const liveThread = Effect.fn("SurfaceViewService.liveThread")(function* (threadId: ThreadId) {
    const thread = yield* options.findThread(threadId);
    if (
      thread === null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.linkOrigin !== undefined
    ) {
      return null;
    }
    if (
      thread.guestShare &&
      (yield* Clock.currentTimeMillis) < Date.parse(thread.guestShare.expiresAt)
    ) {
      return null;
    }
    return thread;
  });

  const checkEligibility = Effect.fn("SurfaceViewService.checkEligibility")(function* (
    threadId: ThreadId,
  ) {
    const thread = lifecycleAvailable ? yield* liveThread(threadId) : null;
    const current = yield* SubscriptionRef.get(leases);
    const lease = current.get(threadId);
    if (
      lease &&
      (thread === null ||
        (options.lifecycle !== undefined &&
          (yield* options.lifecycle.changedSince(threadId, lease.since))))
    ) {
      yield* SubscriptionRef.set(leases, withoutLease(current, threadId));
      return { thread, lease: undefined };
    }
    return { thread, lease };
  });

  const report = Effect.fn("SurfaceViewService.report")(function* (
    connection: SurfaceConnection,
    input: SurfaceReportInput,
  ) {
    const since =
      input.action === "claim" ? yield* options.lifecycle?.sequence ?? Effect.succeed(0) : 0;
    const { thread } = yield* checkEligibility(input.threadId);
    const decoded = decodeView(input.view);
    if (thread === null || since === null || Option.isNone(decoded)) return conflict;
    if (
      input.action === "claim" &&
      options.lifecycle !== undefined &&
      (yield* options.lifecycle.changedSince(input.threadId, since))
    )
      return conflict;

    const filesystem = connection.scopes.includes(AuthFilesystemReadScope);
    const terminal = connection.scopes.includes(AuthTerminalReadScope);
    let view = decoded.value;
    if (view.state === "open" && view.active !== null) {
      let active = filterTarget(view.active, thread, filesystem, terminal);
      if (
        active.kind === "device" &&
        active.target !== undefined &&
        !(yield* options.isThreadDevice(input.threadId, active.target))
      ) {
        active = { kind: "device" };
      }
      view = { state: "open", active };
    }
    const generation = input.action === "claim" ? yield* random.uuidV4() : input.generation;
    const reported = view;
    return yield* SubscriptionRef.modify(
      leases,
      (current): [SurfaceReportResult, ReadonlyMap<ThreadId, Lease>] => {
        const previous = current.get(input.threadId);
        if (input.action === "claim") {
          if ((previous?.generation ?? null) !== input.expectedGeneration)
            return [conflict, current];
        } else if (
          previous?.connectionId !== connection.connectionId ||
          previous.generation !== generation ||
          input.sequence <= previous.sequence
        ) {
          return [conflict, current];
        }

        const active = activeTerminal(reported);
        const terminalId = active?.terminalId;
        const outputShared =
          active?.outputShared === true &&
          terminalId !== undefined &&
          (input.action === "claim"
            ? previous === undefined
            : previous !== undefined && activeTerminal(previous.view)?.terminalId === terminalId);
        const grant =
          outputShared && terminalId !== undefined
            ? (previous?.grant ?? { generation, terminalId })
            : undefined;
        const effectiveView: SurfaceView =
          active === undefined ? reported : { state: "open", active: { ...active, outputShared } };
        const next = new Map(current);
        next.set(input.threadId, {
          connectionId: connection.connectionId,
          generation,
          sequence: input.action === "claim" ? 0 : input.sequence,
          since: input.action === "claim" ? since : (previous?.since ?? since),
          view: effectiveView,
          grant,
        });
        return [{ status: "accepted", generation }, next];
      },
    );
  }, lock.withPermit);

  const clear = Effect.fn("SurfaceViewService.clear")(function* (
    connection: SurfaceConnection,
    input: SurfaceClearInput,
  ) {
    yield* checkEligibility(input.threadId);
    return yield* SubscriptionRef.modify(
      leases,
      (current): [SurfaceClearResult, ReadonlyMap<ThreadId, Lease>] => {
        const previous = current.get(input.threadId);
        if (
          previous?.connectionId !== connection.connectionId ||
          previous.generation !== input.generation
        ) {
          return [{ cleared: false }, current];
        }
        const next = new Map(current);
        next.delete(input.threadId);
        return [{ cleared: true }, next];
      },
    );
  }, lock.withPermit);

  const observeOwnership = Effect.fn("SurfaceViewService.observeOwnership")(
    (connection: SurfaceConnection, threadId: ThreadId) =>
      Effect.succeed(
        Stream.unwrap(
          lock
            .withPermit(checkEligibility(threadId))
            .pipe(Effect.as(SubscriptionRef.changes(leases))),
        ).pipe(
          Stream.map((current): SurfaceSharingState => {
            const lease = current.get(threadId);
            if (!lease) return noOwner;
            return {
              owner: lease.connectionId === connection.connectionId ? "self" : "other",
              generation: lease.generation,
            };
          }),
          Stream.changesWith((a, b) => a.owner === b.owner && a.generation === b.generation),
        ),
      ),
  );

  const disconnect = Effect.fn("SurfaceViewService.disconnect")(function* (
    connection: SurfaceConnection,
  ) {
    yield* SubscriptionRef.update(leases, (current) => {
      const next = new Map(current);
      for (const [threadId, lease] of current) {
        if (lease.connectionId === connection.connectionId) next.delete(threadId);
      }
      return next.size === current.size ? current : next;
    });
  }, lock.withPermit);

  const isThreadEligible = Effect.fn("SurfaceViewService.isThreadEligible")(function* (
    threadId: ThreadId,
    environmentId: EnvironmentId,
  ) {
    if (environmentId !== options.environmentId) return false;
    const { thread } = yield* lock.withPermit(checkEligibility(threadId));
    return thread !== null;
  });

  const callerThread = Effect.fn("SurfaceViewService.callerThread")(function* (
    caller: McpInvocationScope,
  ) {
    if (
      caller.environmentId !== options.environmentId ||
      caller.thread === undefined ||
      caller.client?.linked === true ||
      !caller.capabilities.has("orchestration")
    )
      return null;
    const threadId = caller.thread.threadId;
    const { thread, lease } = yield* lock.withPermit(checkEligibility(threadId));
    return thread === null || lease === undefined ? null : { threadId, thread, lease };
  });

  const readStatus = Effect.fn("SurfaceViewService.readStatus")(
    function* (caller: McpInvocationScope) {
      const context = yield* callerThread(caller);
      if (context === null) return unavailable;
      const { view } = context.lease;
      if (view.state !== "open" || view.active === null) return view;

      const active = filterTarget(view.active, context.thread, true, true);
      switch (active.kind) {
        case "preview":
          return {
            state: "open",
            active: caller.capabilities.has("preview") ? active : { kind: "preview" },
          } satisfies SurfaceStatus;
        case "device": {
          if (!caller.capabilities.has("device") || active.target === undefined) {
            return { state: "open", active: { kind: "device" } } satisfies SurfaceStatus;
          }
          const ownsDevice = yield* options.isThreadDevice(context.threadId, active.target);
          const current = yield* callerThread(caller);
          if (current?.lease !== context.lease) return unavailable;
          return {
            state: "open",
            active: ownsDevice ? active : { kind: "device" },
          } satisfies SurfaceStatus;
        }
        case "pull-request":
          return {
            state: "open",
            active: caller.capabilities.has("pull-requests") ? active : { kind: "pull-request" },
          } satisfies SurfaceStatus;
        case "issue":
          return {
            state: "open",
            active: caller.capabilities.has("issues") ? active : { kind: "issue" },
          } satisfies SurfaceStatus;
        default:
          return { state: "open", active } satisfies SurfaceStatus;
      }
    },
    Effect.map((status) =>
      status.state === "unavailable"
        ? unavailable
        : Option.getOrElse(decodeView(status), () => unavailable),
    ),
  );

  const resolveTerminalGrant = Effect.fn("SurfaceViewService.resolveTerminalGrant")(function* (
    caller: McpInvocationScope,
    expectedTerminalId?: TerminalId,
  ) {
    const context = yield* callerThread(caller);
    if (context === null) return undefined;
    const { grant } = context.lease;
    return expectedTerminalId === undefined || expectedTerminalId === grant?.terminalId
      ? grant
      : undefined;
  });

  const isTerminalGrantCurrent = Effect.fn("SurfaceViewService.isTerminalGrantCurrent")(function* (
    caller: McpInvocationScope,
    expected: SurfaceTerminalGrant,
  ) {
    // Re-enabling output for the same terminal must not validate an earlier read.
    return (yield* resolveTerminalGrant(caller, expected.terminalId)) === expected;
  });

  return {
    report,
    clear,
    observeOwnership,
    disconnect,
    isThreadEligible,
    readStatus,
    resolveTerminalGrant,
    isTerminalGrantCurrent,
  };
});

export class SurfaceViewService extends Context.Service<
  SurfaceViewService,
  Effect.Success<ReturnType<typeof make>>
>()("ec/surface/SurfaceViewService") {}

export const layer = Layer.effect(
  SurfaceViewService,
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const projections = yield* ProjectionStoreV2;
    const devices = yield* DeviceService.DeviceService;
    const eventSink = yield* EventSinkV2;
    const events = yield* OrchestrationEventStore;
    const sequence = eventSink.latestSequence().pipe(Effect.orElseSucceed(() => null));
    return yield* make({
      lifecycle: {
        sequence,
        // A rapid archive/restore or guest open/close can outrun the live listener.
        changedSince: (threadId, afterSequence) =>
          Effect.forEach(
            lifecycleTypes,
            (eventType) =>
              events
                .readAgentEvents({ threadId, afterSequence, eventType })
                .pipe(Stream.filter(invalidatesLease), Stream.runHead, Effect.map(Option.isSome)),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.map((results) => results.some(Boolean)),
            Effect.orElseSucceed(() => true),
          ),
        invalidations: (onSubscribed) =>
          Stream.unwrap(
            Effect.map(eventSink.latestSequence(), (latest) =>
              // The sink subscribes before replaying. Replay the latest event as a readiness
              // signal, or wait for the first live event if the store is empty.
              eventSink.stream({ afterSequence: Math.max(0, latest - 1) }).pipe(
                Stream.onFirst(() => onSubscribed),
                Stream.filter(invalidatesLease),
                Stream.map(({ sequence, event }) => ({ sequence, threadId: event.threadId })),
              ),
            ),
          ).pipe(
            Stream.mapError(
              (cause) => new Error("Surface sharing lifecycle stream failed", { cause }),
            ),
          ),
      },
      environmentId: yield* environment.getEnvironmentId,
      findThread: (threadId) =>
        projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null)),
      isThreadDevice: (threadId, target) =>
        devices
          .sessionsForThread(threadId)
          .pipe(
            Effect.map((sessions) =>
              sessions.some(
                ({ hostId, deviceId }) => hostId === target.hostId && deviceId === target.deviceId,
              ),
            ),
          ),
    });
  }),
);
