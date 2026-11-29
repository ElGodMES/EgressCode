import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_V2_WS_METHODS,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2ConversationExport,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadTranscript,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadUsage,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  type SupervisorConnectionState,
  RelayConnectionTarget,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { EnvironmentRpcInput, EnvironmentRpcStreamValue } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createThreadUsageAtom } from "./orchestration.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { type RemoteEnvironmentRequestError } from "../rpc/http.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import { fetchEnvironmentSessionState, sessionDeniesScope } from "./session.ts";
import { fetchEnvironmentShellSnapshot } from "./shellSnapshotHttp.ts";
import { fetchEnvironmentThreadExport } from "./threadExportHttp.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { fetchEnvironmentThreadTranscript } from "./threadTranscriptHttp.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "./boundedThreadSnapshotHttp.ts";
import * as BoundedThreadSnapshotHttp from "./boundedThreadSnapshotHttp.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";
import { v2Project, v2Projection } from "./orchestrationV2TestFixtures.ts";

const encodeBoundedSnapshot = Schema.encodeSync(OrchestrationV2ThreadBoundedSnapshot);
const encodeThreadExport = Schema.encodeSync(OrchestrationV2ConversationExport);
const encodeThreadTranscript = Schema.encodeSync(OrchestrationV2ThreadTranscript);

const TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://previous.example.test",
  socketUrl: "wss://previous.example.test/ws",
  httpAuthorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
  target: TARGET,
};
const CURRENT_ORIGIN = "https://current.example.test";
const RENEWED_ORIGIN = "https://renewed.example.test";
const DIFF = {
  projectId: ProjectId.make("project-1"),
  repository: "owner/repository",
  number: 42,
};
const DIFF_RESULT = { patch: "diff --git a/file.ts b/file.ts", truncated: false, nextCursor: null };
const AUTH = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["dpop-access-token"],
  sessionCookieName: "ec_session",
} satisfies AuthSessionState["auth"];
const SESSION = {
  authenticated: true,
  auth: AUTH,
  scopes: ["orchestration:read", "orchestration:operate"],
  sessionMethod: "dpop-access-token",
} satisfies AuthSessionState;
const UNAUTHENTICATED_SESSION = { authenticated: false, auth: AUTH } satisfies AuthSessionState;
const SHELL = {
  schemaVersion: 1,
  snapshotSequence: 1,
  projects: [],
  threads: [],
  archivedThreads: [],
} satisfies OrchestrationV2ShellSnapshot;
const THREAD = {
  snapshotSequence: 2,
  projection: v2Projection,
} satisfies OrchestrationV2ThreadDetailSnapshot;
const TRANSCRIPT = {
  threadId: v2Projection.thread.id,
  title: v2Projection.thread.title,
  updatedAt: v2Projection.updatedAt,
  items: v2Projection.visibleTurnItems,
} satisfies OrchestrationV2ThreadTranscript;
const THREAD_EXPORT = {
  schemaVersion: 1,
  exportedAt: v2Project.updatedAt,
  environmentId: TARGET.environmentId,
  thread: {
    threadId: v2Projection.thread.id,
    projectId: v2Project.id,
    title: v2Projection.thread.title,
    projectTitle: v2Project.title,
    workspaceRoot: v2Project.workspaceRoot,
    createdAt: v2Projection.thread.createdAt,
    updatedAt: v2Projection.thread.updatedAt,
    branch: v2Projection.thread.branch,
    worktreePath: v2Projection.thread.worktreePath,
    lineage: v2Projection.thread.lineage,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    runtimeMode: v2Projection.thread.runtimeMode,
    interactionMode: v2Projection.thread.interactionMode,
    turns: [],
  },
  teamWorkspace: { checklist: [], notes: "Conversation notes" },
} satisfies OrchestrationV2ConversationExport;
const BOUNDED_THREAD = {
  ...THREAD,
  historyCursor: "older-page",
  hasMoreHistory: true,
  latestLocalTurnOrdinal: 3,
} satisfies OrchestrationV2ThreadBoundedSnapshot;
const THREAD_HISTORY = {
  snapshotSequence: 2,
  items: [],
  nextCursor: null,
  hasMoreHistory: false,
} satisfies OrchestrationV2ThreadHistoryPage;

function credentialRejectedResponse(reason = "invalid_credential") {
  return Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason,
      traceId: "trace-rejected",
    },
    { status: 401 },
  );
}

function makeHarness(reply: (requestNumber: number) => Response | Promise<Response>) {
  const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const authorizations: Array<
    Parameters<
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeDpopHttp"]
    >[0]
  > = [];
  const proofs: Array<ManagedRelay.ManagedRelayDpopProofInput> = [];
  const remoteAuthorization = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
    authorizeBearer: () => Effect.die("Unexpected bearer connection preparation."),
    authorizeDpop: () => Effect.die("HTTP requests must not prepare a WebSocket connection."),
    authorizeDirectDpop: () => Effect.die("HTTP requests must not prepare a WebSocket connection."),
    authorizeDirectDpopHttp: () => Effect.die("Unexpected direct DPoP authorization."),
    authorizeDpopHttp: (input) =>
      Effect.sync(() => {
        authorizations.push(input);
        const rejected = input.rejectedAccessToken !== undefined;
        return {
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          httpBaseUrl: rejected ? RENEWED_ORIGIN : CURRENT_ORIGIN,
          httpAuthorization: {
            _tag: "Dpop" as const,
            accessToken: rejected ? "renewed-token" : "current-token",
            expiresAtEpochMs: 3_600_000,
          },
        };
      }),
    rememberCheckedDescriptor: () => Effect.void,
    renewDpopBeforeExpiry: () => Effect.die("HTTP requests must not renew a socket's token."),
  });
  const signer = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("test-thumbprint"),
    createProof: (input) =>
      Effect.sync(() => {
        proofs.push(input);
        return `proof-${proofs.length}`;
      }),
  });
  const fetchFn: typeof fetch = async (request, init) => {
    calls.push({ url: String(request), init: init ?? {} });
    return reply(calls.length);
  };
  return {
    calls,
    authorizations,
    proofs,
    remoteAuthorization,
    input: {
      prepared: PREPARED,
      signer: Option.some(signer),
      remoteAuthorization: Option.some(remoteAuthorization),
    },
    httpLayer: RpcHttp.layerRemoteHttpClient(fetchFn),
  };
}

// Resolves "settled" instead of hanging when the load finishes without sending another request.
function nextRequestOrSettled(requests: Queue.Queue<number>, load: Fiber.Fiber<unknown, unknown>) {
  return Effect.raceFirst(
    Queue.take(requests).pipe(Effect.as("sent" as const)),
    Fiber.await(load).pipe(Effect.as("settled" as const)),
  );
}

type HttpInput = ReturnType<typeof makeHarness>["input"];
const LOADERS: ReadonlyArray<{
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly response: unknown;
  readonly expected: unknown;
  readonly load: (
    input: HttpInput,
  ) => Effect.Effect<
    unknown,
    RemoteEnvironmentRequestError | PullRequestDiffLoader.PullRequestDiffCredentialRejectedError,
    HttpClient.HttpClient
  >;
}> = [
  {
    name: "PR diff",
    method: "POST",
    path: "/api/pull-requests/diff",
    response: DIFF_RESULT,
    expected: DIFF_RESULT,
    load: (input: HttpInput) =>
      PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({ ...input, diff: DIFF }),
  },
  {
    name: "session permissions",
    method: "GET",
    path: "/api/auth/session",
    response: SESSION,
    expected: SESSION,
    load: fetchEnvironmentSessionState,
  },
  {
    name: "shell snapshot",
    method: "GET",
    path: "/api/orchestration/shell",
    response: SHELL,
    expected: SHELL,
    load: (input: HttpInput) =>
      fetchEnvironmentShellSnapshot(input).pipe(
        Effect.map((answer) => {
          if ("resumable" in answer) return answer;
          const { loadPullRequests: _links, ...snapshot } = answer;
          return snapshot;
        }),
      ),
  },
  {
    name: "thread transcript",
    method: "GET",
    path: `/api/orchestration/threads/${TRANSCRIPT.threadId}/transcript`,
    response: encodeThreadTranscript(TRANSCRIPT),
    expected: TRANSCRIPT,
    load: (input: HttpInput) =>
      fetchEnvironmentThreadTranscript({ ...input, threadId: TRANSCRIPT.threadId }),
  },
  {
    name: "thread export",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD_EXPORT.thread.threadId}/export`,
    response: encodeThreadExport(THREAD_EXPORT),
    expected: THREAD_EXPORT,
    load: (input: HttpInput) =>
      fetchEnvironmentThreadExport({ ...input, threadId: THREAD_EXPORT.thread.threadId }),
  },
  {
    name: "bounded thread snapshot",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/bounded`,
    response: encodeBoundedSnapshot(BOUNDED_THREAD),
    expected: BOUNDED_THREAD,
    load: (input: HttpInput) =>
      fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: THREAD.projection.thread.id }),
  },
  {
    name: "older thread history",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/history`,
    response: THREAD_HISTORY,
    expected: THREAD_HISTORY,
    load: (input: HttpInput) =>
      fetchEnvironmentThreadHistoryPage({
        ...input,
        threadId: THREAD.projection.thread.id,
        cursor: "older-page",
      }),
  },
];

const usage = {
  turnCount: 2,
  countedTurns: 1,
  timedTurns: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  reasoningTokens: 0,
  otherTokens: 0,
  durationMs: null,
  costAmount: null,
  costCurrency: null,
} satisfies OrchestrationV2ThreadUsage;

const usageChanges = ORCHESTRATION_V2_WS_METHODS.subscribeThreadUsageChanges;

function usageSession(
  subscribe?: (
    input: EnvironmentRpcInput<typeof usageChanges>,
  ) => Stream.Stream<EnvironmentRpcStreamValue<typeof usageChanges>>,
): RpcSession {
  return {
    initialConfig: Effect.succeed(subscribe === undefined ? {} : { threadUsageChanges: true }),
    client: subscribe === undefined ? {} : { [usageChanges]: subscribe },
  } as unknown as RpcSession;
}

const makeUsageHarness = Effect.fn("test.makeUsageHarness")(function* (
  initialSession: RpcSession,
  other?: { environmentId: EnvironmentId; session: RpcSession },
) {
  const requests = yield* Queue.unbounded<(response: Response) => void>();
  const harness = makeHarness(
    () =>
      new Promise<Response>((resolve) => {
        Queue.offerUnsafe(requests, resolve);
      }),
  );
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
    network: "online",
  });
  const session = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
    Option.some(initialSession),
  );
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.some(PREPARED)),
    state,
    session,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const supervisors = new Map([[TARGET.environmentId, supervisor]]);
  if (other) {
    const target = new RelayConnectionTarget({
      environmentId: other.environmentId,
      label: "Other",
    });
    supervisors.set(other.environmentId, {
      ...supervisor,
      target,
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some({ ...PREPARED, target, environmentId: other.environmentId }),
      ),
      session: yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.some(other.session)),
    });
  }
  const resolve = (id: EnvironmentId) =>
    supervisors.get(id) ?? expect.unreachable("Unknown environment");
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, resolve(id));
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    id,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, resolve(id));
  const runtime = Atom.runtime(
    Layer.mergeAll(
      harness.httpLayer,
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
      Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, Option.getOrThrow(harness.input.signer)),
      Layer.succeed(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
        harness.remoteAuthorization,
      ),
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run,
        followStream,
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { runtime, registry, requests, harness, state, session };
});

describe("authenticated environment HTTP requests", () => {
  it.effect("refreshes legacy thread usage on local turn changes and reconnect", () =>
    Effect.gen(function* () {
      const { runtime, registry, requests, harness, state, session } =
        yield* makeUsageHarness(usageSession());
      const thread = { environmentId: TARGET.environmentId, projection: v2Projection };
      const detail = Atom.make(thread);
      const ref = { environmentId: TARGET.environmentId, threadId: v2Projection.thread.id };
      const family = createThreadUsageAtom(runtime, () => detail);
      const atom = family(ref);
      expect(family({ ...ref })).toBe(atom);
      expect(family({ ...ref, threadId: ThreadId.make("other") })).not.toBe(atom);
      expect(family({ ...ref, environmentId: EnvironmentId.make("other") })).not.toBe(atom);
      const unmount = registry.mount(atom);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));
      const read = AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
      const firstRequest = yield* Effect.raceFirst(
        Queue.take(requests),
        read.pipe(Effect.andThen(Effect.die("Usage resolved before sending a request."))),
      );
      firstRequest(Response.json(usage));
      expect(yield* read).toEqual(usage);
      expect(harness.calls[0]?.url).toBe(
        `${CURRENT_ORIGIN}/api/orchestration/threads/${ref.threadId}/usage`,
      );
      const headers = new Headers(harness.calls[0]?.init.headers);
      expect(headers.get("authorization")).toBe("DPoP current-token");
      expect(headers.get("dpop")).toBe("proof-1");
      expect(headers.get(ORCHESTRATION_PROTOCOL_HEADER)).toBe(ORCHESTRATION_PROTOCOL_VERSION_TEXT);
      registry.set(detail, { ...thread, projection: { ...v2Projection, visibleTurnItems: [] } });
      expect(registry.get(atom).waiting).toBe(false);
      registry.set(detail, { ...thread, projection: { ...v2Projection, providerTurns: [] } });
      const stale = yield* Queue.take(requests);
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        generation: current.generation + 1,
      }));
      const latest = yield* Queue.take(requests);
      latest(Response.json({ ...usage, inputTokens: 42 }));
      expect((yield* read).inputTokens).toBe(42);
      expect(harness.calls[1]?.init.signal?.aborted).toBe(true);
      stale(Response.json(usage));
      registry.set(detail, thread);
      (yield* Queue.take(requests))(new Response(null, { status: 404 }));
      expect(yield* Effect.isFailure(read)).toBe(true);
      const opened = yield* Deferred.make<void>();
      const revision = yield* Deferred.make<{ sequence: number }>();
      yield* SubscriptionRef.set(
        session,
        Option.some(
          usageSession(() =>
            Stream.fromEffect(
              Deferred.succeed(opened, undefined).pipe(Effect.andThen(Deferred.await(revision))),
            ),
          ),
        ),
      );
      yield* Deferred.await(opened);
      expect(harness.calls).toHaveLength(4);
      yield* Deferred.succeed(revision, { sequence: 1 });
      (yield* Queue.take(requests))(Response.json(usage));
      expect(yield* read).toEqual(usage);
    }),
  );

  it.effect("coalesces subtree revisions and cancels the old GET on reconnect and unmount", () =>
    Effect.gen(function* () {
      const root = { environmentId: TARGET.environmentId, threadId: v2Projection.thread.id };
      const child = { ...root, threadId: ThreadId.make("child") };
      const opened = yield* Queue.unbounded<ThreadId>();
      const closed = yield* Queue.unbounded<ThreadId>();
      const makeSession = Effect.gen(function* () {
        const batches = yield* Queue.unbounded<Stream.Stream<{ sequence: number }>>();
        const session = usageSession(({ threadId }) =>
          Stream.fromEffect(Queue.offer(opened, threadId)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromQueue(batches).pipe(Stream.flatten())),
            Stream.ensuring(Queue.offer(closed, threadId)),
          ),
        );
        const publish = Effect.fn("test.publishUsageRevisions")(function* (...sequences: number[]) {
          const delivered = yield* Deferred.make<void>();
          yield* Queue.offer(
            batches,
            Stream.fromIterable(sequences.map((sequence) => ({ sequence }))).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
              ),
            ),
          );
          yield* Deferred.await(delivered);
        });
        return { publish, session };
      });
      const first = yield* makeSession;
      const { runtime, registry, session, requests, harness } = yield* makeUsageHarness(
        first.session,
      );
      const family = createThreadUsageAtom(runtime, () => {
        return expect.unreachable("A revision-capable card opened thread detail.");
      });
      const parent = family(root);
      const unmount = registry.mount(parent);
      const unmountSecond = registry.mount(family({ ...root }));
      expect(yield* Queue.take(opened)).toBe(root.threadId);
      expect(harness.calls).toHaveLength(0);
      yield* first.publish(1);
      const initial = yield* Queue.take(requests);
      yield* first.publish(1, 2, 3, 4, 4);
      expect(harness.calls).toHaveLength(1);
      expect(harness.calls[0]?.init.signal?.aborted).toBe(false);
      initial(Response.json(usage));
      const correction = yield* Queue.take(requests);
      correction(Response.json({ ...usage, inputTokens: 42 }));
      const answer = (tokens: number) =>
        AtomRegistry.toStream(registry, parent).pipe(
          Stream.filter(
            (result) => AsyncResult.isSuccess(result) && result.value.inputTokens === tokens,
          ),
          Stream.runHead,
        );
      yield* answer(42);
      yield* first.publish(4);
      yield* TestClock.adjust("10 minutes");
      expect(harness.calls).toHaveLength(2);
      expect(new Headers(harness.calls[1]?.init.headers).get("authorization")).toBe(
        "DPoP current-token",
      );
      unmountSecond();
      yield* first.publish(5);
      const stale = yield* Queue.take(requests);
      const second = yield* makeSession;
      yield* SubscriptionRef.set(session, Option.none());
      expect(yield* Queue.take(closed)).toBe(root.threadId);
      yield* SubscriptionRef.set(session, Option.some(second.session));
      expect(yield* Queue.take(opened)).toBe(root.threadId);
      yield* second.publish(5);
      const latest = yield* Queue.take(requests);
      latest(Response.json({ ...usage, inputTokens: 99 }));
      yield* answer(99);
      expect(harness.calls[2]?.init.signal?.aborted).toBe(true);
      stale(Response.json(usage));
      yield* second.publish(6);
      const abandoned = yield* Queue.take(requests);
      unmount();
      expect(yield* Queue.take(closed)).toBe(root.threadId);
      expect(harness.calls[4]?.init.signal?.aborted).toBe(true);
      const childAtom = family(child);
      const closeChild = registry.mount(childAtom);
      expect(yield* Queue.take(opened)).toBe(child.threadId);
      yield* second.publish(7);
      (yield* Queue.take(requests))(Response.json({ ...usage, inputTokens: 7 }));
      abandoned(Response.json(usage));
      expect((yield* AtomRegistry.getResult(registry, childAtom)).inputTokens).toBe(7);
      expect(harness.calls[5]?.url).toBe(
        `${CURRENT_ORIGIN}/api/orchestration/threads/${child.threadId}/usage`,
      );
      closeChild();
      expect(yield* Queue.take(closed)).toBe(child.threadId);
      expect(harness.calls).toHaveLength(6);
      expect(Queue.sizeUnsafe(opened)).toBe(0);
    }),
  );

  it.effect(
    "switches environments for the same thread ID and recovers from a failed usage read",
    () =>
      Effect.gen(function* () {
        const otherId = EnvironmentId.make("usage-other");
        const makeSession = Effect.gen(function* () {
          const revisions = yield* Queue.unbounded<{ sequence: number }>();
          const session = usageSession(() => Stream.fromQueue(revisions));
          return { revisions, session };
        });
        const first = yield* makeSession;
        const second = yield* makeSession;
        const { runtime, registry, requests, harness } = yield* makeUsageHarness(first.session, {
          environmentId: otherId,
          session: second.session,
        });
        const family = createThreadUsageAtom(runtime, () =>
          expect.unreachable("Opened thread detail"),
        );
        const ref = { environmentId: TARGET.environmentId, threadId: v2Projection.thread.id };
        const closeFirst = registry.mount(family(ref));
        yield* Queue.offer(first.revisions, { sequence: 10 });
        const late = yield* Queue.take(requests);
        const next = family({ ...ref, environmentId: otherId });
        const closeSecond = registry.mount(next);
        closeFirst();
        yield* Queue.offer(second.revisions, { sequence: 1 });
        (yield* Queue.take(requests))(new Response(null, { status: 404 }));
        expect(yield* Effect.isFailure(AtomRegistry.getResult(registry, next))).toBe(true);
        expect(harness.calls[0]?.init.signal?.aborted).toBe(true);
        late(Response.json({ ...usage, inputTokens: 500 }));
        yield* Queue.offer(second.revisions, { sequence: 2 });
        (yield* Queue.take(requests))(Response.json({ ...usage, inputTokens: 8 }));
        const recovered = yield* AtomRegistry.toStream(registry, next).pipe(
          Stream.filter(AsyncResult.isSuccess),
          Stream.runHead,
        );
        expect(Option.getOrThrow(recovered).value.inputTokens).toBe(8);
        expect(harness.authorizations.map((auth) => auth.expectedEnvironmentId)).toEqual([
          TARGET.environmentId,
          otherId,
          otherId,
        ]);
        closeSecond();
      }),
  );

  it.effect.each(LOADERS)("rejects an invalid $name response", (loader) =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json({}));
      const result = yield* loader
        .load(harness.input)
        .pipe(Effect.provide(harness.httpLayer), Effect.asVoid, Effect.flip);
      expect(result._tag).toBe("RemoteEnvironmentAuthInvalidJsonError");
      expect(harness.calls).toHaveLength(1);
    }),
  );

  it.effect("keeps the status of a shell snapshot error that is not a declared error", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json({ error: "bad_gateway" }, { status: 502 }));
      const error = yield* fetchEnvironmentShellSnapshot(harness.input).pipe(
        Effect.provide(harness.httpLayer),
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
        status: 502,
      });
    }),
  );

  it.effect.each(LOADERS)("uses current relay authorization and endpoint for $name", (loader) =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(loader.response));
      const result = yield* loader.load(harness.input).pipe(Effect.provide(harness.httpLayer));

      expect(result).toEqual(loader.expected);
      expect(harness.calls).toHaveLength(1);
      const call = harness.calls[0]!;
      const url = new URL(call.url);
      expect(url.origin).toBe(CURRENT_ORIGIN);
      expect(url.pathname).toBe(loader.path);
      expect(call.init.method).toBe(loader.method);
      expect(new Headers(call.init.headers).get("authorization")).toBe("DPoP current-token");
      expect(new Headers(call.init.headers).get("dpop")).toBe("proof-1");
      expect(call.init.credentials).toBeUndefined();
      if (loader.path.startsWith("/api/orchestration/")) {
        expect(new Headers(call.init.headers).get(ORCHESTRATION_PROTOCOL_HEADER)).toBe(
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        );
      }
      expect(harness.authorizations).toEqual([{ expectedEnvironmentId: TARGET.environmentId }]);
      // The proof signs exactly the URL sent; signers drop the query for `htu`.
      expect(harness.proofs).toEqual([
        { method: loader.method, url: call.url, accessToken: "current-token" },
      ]);
      if (loader.name === "older thread history") {
        expect(url.searchParams.get("cursor")).toBe("older-page");
      }
      expect(PREPARED.httpAuthorization).toMatchObject({ accessToken: "expired-token" });
    }),
  );

  // MCP-created thread ids contain ":", which the request path percent-encodes.
  // The DPoP proof must sign the URL that is actually sent, or the environment
  // rejects it as a URL mismatch.
  const MCP_THREAD_ID = ThreadId.make("mcp:3534bc83-1c17-4a1e-9118-601c2766d355");
  const MCP_THREAD_LOADERS: ReadonlyArray<
    Pick<(typeof LOADERS)[number], "name" | "response" | "load">
  > = [
    {
      name: "thread transcript",
      response: encodeThreadTranscript(TRANSCRIPT),
      load: (input: HttpInput) =>
        fetchEnvironmentThreadTranscript({ ...input, threadId: MCP_THREAD_ID }),
    },
    {
      name: "thread export",
      response: encodeThreadExport(THREAD_EXPORT),
      load: (input: HttpInput) =>
        fetchEnvironmentThreadExport({ ...input, threadId: MCP_THREAD_ID }),
    },
    {
      name: "bounded thread snapshot",
      response: encodeBoundedSnapshot(BOUNDED_THREAD),
      load: (input: HttpInput) =>
        fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: MCP_THREAD_ID }),
    },
    {
      name: "older thread history",
      response: THREAD_HISTORY,
      load: (input: HttpInput) =>
        fetchEnvironmentThreadHistoryPage({
          ...input,
          threadId: MCP_THREAD_ID,
          cursor: "older-page",
        }),
    },
  ];
  it.effect.each(MCP_THREAD_LOADERS)(
    "signs the sent URL for a $name of a thread id that needs encoding",
    (loader) =>
      Effect.gen(function* () {
        const harness = makeHarness(() => Response.json(loader.response));
        yield* loader.load(harness.input).pipe(Effect.provide(harness.httpLayer));

        const sent = harness.calls[0]!.url;
        expect(new URL(sent).pathname).toContain("/mcp%3A3534bc83-");
        expect(harness.proofs.map((proof) => proof.url)).toEqual([sent]);
      }),
  );

  it.effect.each([
    { name: "cookie", authorization: null },
    { name: "bearer", authorization: { _tag: "Bearer", token: "bearer-token" } },
  ] satisfies ReadonlyArray<{ name: string; authorization: PreparedHttpAuthorization | null }>)(
    "fetches the thread export with $name authorization",
    ({ authorization }) =>
      Effect.gen(function* () {
        const harness = makeHarness(() => Response.json(encodeThreadExport(THREAD_EXPORT)));
        const result = yield* fetchEnvironmentThreadExport({
          prepared: { ...PREPARED, httpAuthorization: authorization },
          signer: Option.none(),
          threadId: THREAD_EXPORT.thread.threadId,
        }).pipe(Effect.provide(harness.httpLayer));

        expect(result).toEqual(THREAD_EXPORT);
        expect(harness.calls).toHaveLength(1);
        const call = harness.calls[0]!;
        expect(call.url).toBe(
          `${PREPARED.httpBaseUrl}/api/orchestration/threads/${THREAD_EXPORT.thread.threadId}/export`,
        );
        expect(call.init.method).toBe("GET");
        const headers = new Headers(call.init.headers);
        expect(headers.get(ORCHESTRATION_PROTOCOL_HEADER)).toBe(
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        );
        expect(headers.get("authorization")).toBe(
          authorization === null ? null : "Bearer bearer-token",
        );
        expect(headers.get("dpop")).toBeNull();
        expect(call.init.credentials).toBe(authorization === null ? "include" : undefined);
      }),
  );

  it.effect("retries a rejected diff once with a new token, endpoint, and proof", () =>
    Effect.gen(function* () {
      const harness = makeHarness((requestNumber) =>
        requestNumber === 1 ? credentialRejectedResponse() : Response.json(DIFF_RESULT),
      );
      const result = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer));

      expect(result).toEqual(DIFF_RESULT);
      expect(harness.authorizations).toEqual([
        { expectedEnvironmentId: TARGET.environmentId },
        { expectedEnvironmentId: TARGET.environmentId, rejectedAccessToken: "current-token" },
      ]);
      expect(harness.calls.map((call) => call.url)).toEqual([
        `${CURRENT_ORIGIN}/api/pull-requests/diff`,
        `${RENEWED_ORIGIN}/api/pull-requests/diff`,
      ]);
      expect(
        harness.calls.map((call) => new Headers(call.init.headers).get("authorization")),
      ).toEqual(["DPoP current-token", "DPoP renewed-token"]);
      expect(harness.calls.map((call) => new Headers(call.init.headers).get("dpop"))).toEqual([
        "proof-1",
        "proof-2",
      ]);
      expect(harness.proofs[1]).toEqual({
        method: "POST",
        url: `${RENEWED_ORIGIN}/api/pull-requests/diff`,
        accessToken: "renewed-token",
      });
      expect(harness.calls[1]!.init.body).toEqual(harness.calls[0]!.init.body);
    }),
  );

  it.effect("renews credentials captured by the bounded snapshot loader", () =>
    Effect.gen(function* () {
      const harness = makeHarness((requestNumber) =>
        requestNumber === 1
          ? credentialRejectedResponse()
          : Response.json(encodeBoundedSnapshot(BOUNDED_THREAD)),
      );
      const layerLoader = BoundedThreadSnapshotHttp.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            harness.httpLayer,
            Layer.succeed(
              ManagedRelay.ManagedRelayDpopSigner,
              Option.getOrThrow(harness.input.signer),
            ),
            Layer.succeed(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
              harness.remoteAuthorization,
            ),
          ),
        ),
      );
      const loader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader.pipe(
        Effect.provide(layerLoader),
      );
      const result = yield* loader.load(PREPARED, THREAD.projection.thread.id);
      expect(result).toEqual({
        _tag: "present",
        snapshot: { ...THREAD, latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal },
        history: {
          historyCursor: BOUNDED_THREAD.historyCursor,
          hasMoreHistory: true,
          latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal,
        },
      });
      expect(harness.calls).toHaveLength(2);
      expect(new Headers(harness.calls[1]!.init.headers).get("authorization")).toBe(
        "DPoP renewed-token",
      );
    }),
  );

  it.effect("preserves the credential rejection after the one recovery attempt fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => credentialRejectedResponse());
      const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error).toMatchObject({
        _tag: "PullRequestDiffCredentialRejectedError",
        traceId: "trace-rejected",
      });
      expect(harness.calls).toHaveLength(2);
      expect(harness.authorizations).toHaveLength(2);
    }),
  );

  it.effect.each([
    {
      name: "insufficient scope",
      reply: () =>
        Response.json(
          {
            _tag: "EnvironmentScopeRequiredError",
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          },
          { status: 403 },
        ),
      errorTag: "EnvironmentScopeRequiredError",
    },
    {
      name: "missing credential",
      reply: () => credentialRejectedResponse("missing_credential"),
      errorTag: "EnvironmentAuthInvalidError",
    },
    {
      name: "Cloudflare 530",
      reply: () => new Response("error code: 1033", { status: 530 }),
      errorTag: "RemoteEnvironmentAuthUndeclaredStatusError",
    },
    {
      name: "network failure",
      reply: () => Promise.reject(new Error("Network unreachable")),
      errorTag: "RemoteEnvironmentAuthFetchError",
    },
  ])("does not renew or retry on $name", ({ reply, errorTag }) =>
    Effect.gen(function* () {
      const harness = makeHarness(reply);
      const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error._tag).toBe(errorTag);
      expect(harness.calls).toHaveLength(1);
      expect(harness.authorizations).toEqual([{ expectedEnvironmentId: TARGET.environmentId }]);
    }),
  );

  it.effect("recovers a session's unauthenticated 200 response before checking permissions", () =>
    Effect.gen(function* () {
      const harness = makeHarness((requestNumber) =>
        Response.json(requestNumber === 1 ? UNAUTHENTICATED_SESSION : SESSION),
      );
      const result = yield* fetchEnvironmentSessionState(harness.input).pipe(
        Effect.provide(harness.httpLayer),
      );

      expect(result).toEqual(SESSION);
      expect(harness.authorizations[1]).toEqual({
        expectedEnvironmentId: TARGET.environmentId,
        rejectedAccessToken: "current-token",
      });
      expect(harness.calls).toHaveLength(2);
    }),
  );

  it.effect(
    "waits longer for session permissions after the environment is too slow to answer",
    () =>
      Effect.gen(function* () {
        const requests = yield* Queue.unbounded<number>();
        let answer: () => void = () => {};
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        const harness = makeHarness((requestNumber) => {
          Queue.offerUnsafe(requests, requestNumber);
          return requestNumber === 1
            ? new Promise<Response>(() => {})
            : answered.then(() => Response.json(SESSION));
        });
        const load = yield* fetchEnvironmentSessionState({
          prepared: { ...PREPARED, httpAuthorization: { _tag: "Bearer", token: "bearer-token" } },
          signer: Option.none(),
          timeoutMs: 1_000,
        }).pipe(Effect.provide(harness.httpLayer), Effect.forkChild({ startImmediately: true }));

        yield* Queue.take(requests);
        yield* TestClock.adjust("1 second");
        expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
        yield* TestClock.adjust("1500 millis");
        answer();

        expect(yield* Fiber.await(load)).toStrictEqual(Exit.succeed(SESSION));
        expect(harness.calls).toHaveLength(2);
      }),
  );

  it.effect("gives up on session permissions once a 60 second wait also times out", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<number>();
      const harness = makeHarness((requestNumber) => {
        Queue.offerUnsafe(requests, requestNumber);
        return new Promise<Response>(() => {});
      });
      const load = yield* fetchEnvironmentSessionState({
        prepared: { ...PREPARED, httpAuthorization: { _tag: "Bearer", token: "bearer-token" } },
        signer: Option.none(),
        timeoutMs: 15_000,
      }).pipe(Effect.provide(harness.httpLayer), Effect.forkChild({ startImmediately: true }));

      yield* Queue.take(requests);
      yield* TestClock.adjust("15 seconds");
      expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
      yield* TestClock.adjust("30 seconds");
      expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
      yield* TestClock.adjust("60 seconds");
      const exit = yield* Fiber.await(load);

      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [{ error: { _tag: "RemoteEnvironmentAuthTimeoutError", timeoutMs: 60_000 } }],
        },
      });
      expect(harness.calls).toHaveLength(3);
    }),
  );

  it.effect("reports persistent session rejection instead of showing missing permissions", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(UNAUTHENTICATED_SESSION));
      const error = yield* fetchEnvironmentSessionState(harness.input).pipe(
        Effect.provide(harness.httpLayer),
        Effect.flip,
      );

      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthFetchError",
        message: "The environment rejected the renewed session authorization.",
      });
      expect(harness.calls).toHaveLength(2);
      const rejectedLookup = AsyncResult.failure<AuthSessionState, typeof error>(Cause.fail(error));
      expect(sessionDeniesScope(rejectedLookup, "orchestration:read")).toBe(true);
    }),
  );

  it.effect.each([
    { name: "cookie", authorization: null },
    { name: "bearer", authorization: { _tag: "Bearer", token: "bearer-token" } },
  ] satisfies ReadonlyArray<{ name: string; authorization: PreparedHttpAuthorization | null }>)(
    "leaves $name sessions unchanged without relay services",
    ({ authorization }) =>
      Effect.gen(function* () {
        const harness = makeHarness(() => Response.json(UNAUTHENTICATED_SESSION));
        const result = yield* fetchEnvironmentSessionState({
          prepared: { ...PREPARED, httpAuthorization: authorization },
          signer: Option.none(),
        }).pipe(Effect.provide(harness.httpLayer));

        expect(result).toEqual(UNAUTHENTICATED_SESSION);
        expect(harness.calls).toHaveLength(1);
        expect(harness.authorizations).toEqual([]);
        expect(new Headers(harness.calls[0]!.init.headers).get("authorization")).toBe(
          authorization === null ? null : "Bearer bearer-token",
        );
        expect(harness.calls[0]!.init.credentials).toBe(
          authorization === null ? "include" : undefined,
        );
      }),
  );

  it.effect("reports renewal failure without sending the expired prepared token", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(SESSION));
      const failure = new ConnectionTransientError({
        reason: "transport",
        detail: "Relay unavailable",
      });
      const remoteAuthorization = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
        ...harness.remoteAuthorization,
        authorizeDpopHttp: () => Effect.fail(failure),
      });
      const error = yield* fetchEnvironmentSessionState({
        ...harness.input,
        remoteAuthorization: Option.some(remoteAuthorization),
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthFetchError",
        message: "Could not authorize the environment request.",
        cause: failure,
      });
      expect(harness.calls).toEqual([]);
      expect(harness.proofs).toEqual([]);
    }),
  );

  it.effect("does not fall back to a captured DPoP token when authorization is unavailable", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(SESSION));
      const error = yield* fetchEnvironmentSessionState({
        prepared: PREPARED,
        signer: harness.input.signer,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthFetchError",
        message: "No relay authorization service is available for the environment request.",
      });
      expect(harness.calls).toEqual([]);
    }),
  );
});
