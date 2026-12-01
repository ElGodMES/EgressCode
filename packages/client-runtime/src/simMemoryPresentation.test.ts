import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  SimMemoryCreateInput,
  SimMemoryListInput,
  SimMemoryListResult,
  SimMemoryRecord,
  SimMemoryRecordObservationInput,
  SimMemoryReviseInput,
  SimMemorySetScopeInput,
  SimMemorySetStatusInput,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type SimModelStat,
} from "@egresscode/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "./connection/model.ts";
import * as EnvironmentRegistry from "./connection/registry.ts";
import * as EnvironmentSupervisor from "./connection/supervisor.ts";
import type { RpcSession } from "./rpc/session.ts";
import {
  collectSimMemoryFilterFacets,
  collectSimMemorySuggestedDomains,
  effectiveSimMemoryDomain,
  effectiveSimMemoryProblemGroup,
  filterSimMemoryRecords,
  findSimMemoryRecord,
  groupSimMemoryRecords,
  isCanonicalSimMemoryDomain,
  isLegacySimMemoryRecord,
  matchesSimMemorySearch,
  normalizeSimMemorySearchText,
  resolveSimMemoryLineage,
  selectLatestRevisionRecords,
  simMemoryDomainLabel,
  simMemoryPassRatioLabel,
  simMemoryRecordKeysEqual,
  simMemoryRecordSelectionKey,
  simMemoryScopeLabel,
  simMemoryStatusLabel,
  simMemoryTransferStatusLabel,
  simMemoryUncategorizedGroupLabel,
  sortSimMemoryRecords,
  summarizeSimMemoryLedger,
  summarizeSimMemoryRecordStats,
  summarizeSimModelStat,
  type SimMemoryEnvironmentRecord,
} from "./simMemoryPresentation.ts";
import {
  createSimMemoryEnvironmentAtoms,
  normalizeSimMemoryListInput,
  simMemoryListTargetKey,
} from "./state/simMemory.ts";

vi.mock("./state/session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJECT_A = ProjectId.make("proj-a");
const PROJECT_B = ProjectId.make("proj-b");
const PROVIDER_A = ProviderInstanceId.make("provider-a");
const PROVIDER_B = ProviderInstanceId.make("provider-b");

function makeSessionState(scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState {
  return {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes: [...scopes],
    permissions: [...scopes],
  };
}

function makeRecord(
  overrides: Partial<SimMemoryRecord> & { readonly id: string },
): SimMemoryRecord {
  const scope = overrides.scope ?? "project";
  return {
    lessonId: overrides.lessonId ?? overrides.id,
    ...(scope === "project" ? { projectId: overrides.projectId ?? PROJECT_A } : {}),
    scope,
    text: overrides.text ?? `Rule for ${overrides.id}`,
    date: overrides.date ?? "2026-11-20",
    updatedAt: overrides.updatedAt ?? "2026-11-20T12:00:00.000Z",
    occurrences: overrides.occurrences ?? 1,
    revision: overrides.revision ?? 1,
    status: overrides.status ?? "active",
    modelStats: overrides.modelStats ?? [],
    ...overrides,
  };
}

function makeEnvRecord(
  environmentId: EnvironmentId,
  overrides: Partial<SimMemoryRecord> & { readonly id: string },
): SimMemoryEnvironmentRecord {
  return {
    environmentId,
    record: makeRecord(overrides),
  };
}

function makeModelStat(
  overrides: Partial<SimModelStat> & { readonly model: string },
): SimModelStat {
  return {
    injections: 1,
    passes: 0,
    fails: 0,
    retries: 0,
    transferStatus: "untested",
    ...overrides,
  };
}

const makeHarness = Effect.fn("simMemoryTest.makeHarness")(function* (handlers: {
  readonly [WS_METHODS.simMemoryList]?: (
    environmentId: EnvironmentId,
    input: SimMemoryListInput,
  ) => Effect.Effect<SimMemoryListResult>;
  readonly [WS_METHODS.simMemoryCreate]?: (
    environmentId: EnvironmentId,
    input: SimMemoryCreateInput,
  ) => Effect.Effect<SimMemoryRecord>;
  readonly [WS_METHODS.simMemoryRevise]?: (
    environmentId: EnvironmentId,
    input: SimMemoryReviseInput,
  ) => Effect.Effect<SimMemoryRecord>;
  readonly [WS_METHODS.simMemorySetScope]?: (
    environmentId: EnvironmentId,
    input: SimMemorySetScopeInput,
  ) => Effect.Effect<SimMemoryRecord>;
  readonly [WS_METHODS.simMemorySetStatus]?: (
    environmentId: EnvironmentId,
    input: SimMemorySetStatusInput,
  ) => Effect.Effect<SimMemoryRecord>;
  readonly [WS_METHODS.simMemoryRecordObservation]?: (
    environmentId: EnvironmentId,
    input: SimMemoryRecordObservationInput,
  ) => Effect.Effect<SimMemoryRecord>;
}) {
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();

  for (const environmentId of [ENV_LOCAL, ENV_REMOTE]) {
    const defaultRecord = makeRecord({ id: `rec-${environmentId}` });
    const rpcSession = {
      client: {
        [WS_METHODS.simMemoryList]: (input: SimMemoryListInput) =>
          handlers[WS_METHODS.simMemoryList]?.(environmentId, input) ??
          Effect.succeed({ records: [defaultRecord] }),
        [WS_METHODS.simMemoryCreate]: (input: SimMemoryCreateInput) =>
          handlers[WS_METHODS.simMemoryCreate]?.(environmentId, input) ??
          Effect.succeed(defaultRecord),
        [WS_METHODS.simMemoryRevise]: (input: SimMemoryReviseInput) =>
          handlers[WS_METHODS.simMemoryRevise]?.(environmentId, input) ??
          Effect.succeed(defaultRecord),
        [WS_METHODS.simMemorySetScope]: (input: SimMemorySetScopeInput) =>
          handlers[WS_METHODS.simMemorySetScope]?.(environmentId, input) ??
          Effect.succeed(defaultRecord),
        [WS_METHODS.simMemorySetStatus]: (input: SimMemorySetStatusInput) =>
          handlers[WS_METHODS.simMemorySetStatus]?.(environmentId, input) ??
          Effect.succeed(defaultRecord),
        [WS_METHODS.simMemoryRecordObservation]: (input: SimMemoryRecordObservationInput) =>
          handlers[WS_METHODS.simMemoryRecordObservation]?.(environmentId, input) ??
          Effect.succeed(defaultRecord),
      },
    } as unknown as RpcSession;

    const session = yield* SubscriptionRef.make(Option.some(rpcSession));
    const state = yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    });
    supervisors.set(environmentId, {
      target: new BearerConnectionTarget({
        environmentId,
        label: `Env ${environmentId}`,
        connectionId: `conn-${environmentId}`,
      }),
      session,
      state,
    } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  }

  const environmentRegistry = {
    run: (environmentId: EnvironmentId, effect: Effect.Effect<unknown>) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      ),
    followStream: (
      environmentId: EnvironmentId,
      stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor.EnvironmentSupervisor>,
    ) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      ),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];

  const clock = yield* Clock.Clock;
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(Clock.Clock, clock),
    ),
  );
  const atoms = createSimMemoryEnvironmentAtoms(runtime);
  const registry = AtomRegistry.make();
  registry.mount(sessions(ENV_LOCAL));
  registry.mount(sessions(ENV_REMOTE));
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { atoms, registry };
});

describe("createSimMemoryEnvironmentAtoms", () => {
  it("normalizes and keys list targets by environment and authorized project IDs", () => {
    expect(normalizeSimMemoryListInput({})).toEqual({});
    expect(normalizeSimMemoryListInput({ projectIds: undefined })).toEqual({});
    expect(normalizeSimMemoryListInput({ projectIds: [] })).toEqual({ projectIds: [] });
    expect(normalizeSimMemoryListInput({ projectIds: [PROJECT_B, PROJECT_A, PROJECT_B] })).toEqual({
      projectIds: [PROJECT_A, PROJECT_B],
    });

    const keyUnordered = simMemoryListTargetKey({
      environmentId: ENV_LOCAL,
      input: { projectIds: [PROJECT_B, PROJECT_A, PROJECT_B] },
    });
    const keyCanonical = simMemoryListTargetKey({
      environmentId: ENV_LOCAL,
      input: { projectIds: [PROJECT_A, PROJECT_B] },
    });
    const keyEmpty = simMemoryListTargetKey({
      environmentId: ENV_LOCAL,
      input: { projectIds: [] },
    });
    const keyOmitted = simMemoryListTargetKey({
      environmentId: ENV_LOCAL,
      input: {},
    });
    const keyOtherEnv = simMemoryListTargetKey({
      environmentId: ENV_REMOTE,
      input: { projectIds: [PROJECT_A, PROJECT_B] },
    });

    expect(keyUnordered).toBe(keyCanonical);
    expect(keyEmpty).not.toBe(keyOmitted);
    expect(keyCanonical).not.toBe(keyOtherEnv);
  });

  it.effect("exposes read and operate permissionAtoms and enforces destination grants", () =>
    Effect.gen(function* () {
      const listCalls: Array<{ environmentId: EnvironmentId; input: SimMemoryListInput }> = [];
      const { atoms, registry } = yield* makeHarness({
        [WS_METHODS.simMemoryList]: (environmentId, input) =>
          Effect.sync(() => {
            listCalls.push({ environmentId, input });
            return { records: [makeRecord({ id: `rec-${environmentId}` })] };
          }),
      });

      expect(atoms.list.requiredScopes()).toEqual([AuthOrchestrationReadScope]);
      expect(atoms.create.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
      expect(atoms.revise.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
      expect(atoms.setScope.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
      expect(atoms.setStatus.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
      expect(atoms.recordObservation.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);

      expect(registry.get(atoms.list.permissionAtom(null))).toBe(false);
      expect(registry.get(atoms.create.permissionAtom(null))).toBe(false);

      registry.set(
        sessions(ENV_LOCAL),
        AsyncResult.success(makeSessionState([AuthOrchestrationReadScope])),
      );
      registry.set(sessions(ENV_REMOTE), AsyncResult.success(makeSessionState([])));

      expect(registry.get(atoms.list.permissionAtom(ENV_LOCAL))).toBe(true);
      expect(registry.get(atoms.create.permissionAtom(ENV_LOCAL))).toBe(false);
      expect(registry.get(atoms.revise.permissionAtom(ENV_LOCAL))).toBe(false);
      expect(registry.get(atoms.setScope.permissionAtom(ENV_LOCAL))).toBe(false);
      expect(registry.get(atoms.setStatus.permissionAtom(ENV_LOCAL))).toBe(false);
      expect(registry.get(atoms.recordObservation.permissionAtom(ENV_LOCAL))).toBe(false);
      expect(registry.get(atoms.list.permissionAtom(ENV_REMOTE))).toBe(false);

      const deniedRead = yield* AtomRegistry.getResult(
        registry,
        atoms.list({ environmentId: ENV_REMOTE, input: { projectIds: [PROJECT_A] } }),
        { suspendOnWaiting: true },
      ).pipe(Effect.flip);
      expect(deniedRead).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(listCalls).toHaveLength(0);

      const deniedWrite = yield* Effect.promise(() =>
        atoms.create.run(registry, {
          environmentId: ENV_LOCAL,
          input: {
            requestId: "req-denied",
            scope: "project",
            projectId: PROJECT_A,
            fields: { text: "Should fail without operate scope" },
          },
        }),
      );
      expect(deniedWrite._tag).toBe("Failure");

      const authorizedAtomA = atoms.list({
        environmentId: ENV_LOCAL,
        input: { projectIds: [PROJECT_B, PROJECT_A, PROJECT_B] },
      });
      const authorizedAtomB = atoms.list({
        environmentId: ENV_LOCAL,
        input: { projectIds: [PROJECT_A, PROJECT_B] },
      });
      expect(authorizedAtomA).toBe(authorizedAtomB);

      const distinctProjectAtom = atoms.list({
        environmentId: ENV_LOCAL,
        input: { projectIds: [PROJECT_A] },
      });
      expect(distinctProjectAtom).not.toBe(authorizedAtomA);

      const listed = yield* AtomRegistry.getResult(registry, authorizedAtomA, {
        suspendOnWaiting: true,
      });
      expect(listed.records.map((record) => record.id)).toEqual(["rec-env-local"]);
      expect(listCalls).toEqual([
        { environmentId: ENV_LOCAL, input: { projectIds: [PROJECT_A, PROJECT_B] } },
      ]);
    }),
  );

  it.effect(
    "runs all five write commands, serializes per environment, and refreshes only the mutated environment",
    () =>
      Effect.gen(function* () {
        const listCounts: Record<string, number> = { [ENV_LOCAL]: 0, [ENV_REMOTE]: 0 };
        const writeLog: string[] = [];
        const firstGate = yield* Deferred.make<void>();
        const firstStarted = yield* Deferred.make<void>();

        const { atoms, registry } = yield* makeHarness({
          [WS_METHODS.simMemoryList]: (environmentId) =>
            Effect.sync(() => {
              listCounts[environmentId] = (listCounts[environmentId] ?? 0) + 1;
              return {
                records: [
                  makeRecord({
                    id: `rec-${environmentId}`,
                    revision: listCounts[environmentId]!,
                  }),
                ],
              };
            }),
          [WS_METHODS.simMemoryCreate]: (environmentId, input) =>
            Effect.gen(function* () {
              if (input.requestId === "req-1") {
                writeLog.push(`create:start:${environmentId}:${input.requestId}`);
                yield* Deferred.succeed(firstStarted, undefined);
                yield* Deferred.await(firstGate);
                writeLog.push(`create:end:${environmentId}:${input.requestId}`);
                return makeRecord({ id: "rec-created", text: input.fields.text });
              }
              writeLog.push(`create:${environmentId}:${input.requestId}`);
              return makeRecord({ id: "rec-created-solo", text: input.fields.text });
            }),
          [WS_METHODS.simMemoryRevise]: (environmentId, input) =>
            Effect.sync(() => {
              writeLog.push(`revise:${environmentId}:${input.id}:${input.mode}`);
              return makeRecord({
                id: input.id,
                revision: input.expectedRevision + 1,
                status: "revised",
              });
            }),
          [WS_METHODS.simMemorySetScope]: (environmentId, input) =>
            Effect.sync(() => {
              writeLog.push(`setScope:${environmentId}:${input.id}:${input.scope}`);
              return makeRecord({
                id: input.id,
                scope: input.scope,
                revision: input.expectedRevision + 1,
              });
            }),
          [WS_METHODS.simMemorySetStatus]: (environmentId, input) =>
            Effect.sync(() => {
              writeLog.push(`setStatus:${environmentId}:${input.id}:${input.status}`);
              return makeRecord({
                id: input.id,
                status: input.status,
                revision: input.expectedRevision + 1,
              });
            }),
          [WS_METHODS.simMemoryRecordObservation]: (environmentId, input) =>
            Effect.sync(() => {
              writeLog.push(`observe:${environmentId}:${input.id}:${input.result}`);
              return makeRecord({ id: input.id });
            }),
        });

        const fullGrant = makeSessionState([
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
        ]);
        registry.set(sessions(ENV_LOCAL), AsyncResult.success(fullGrant));
        registry.set(sessions(ENV_REMOTE), AsyncResult.success(fullGrant));

        expect(registry.get(atoms.create.permissionAtom(ENV_LOCAL))).toBe(true);
        expect(registry.get(atoms.revise.permissionAtom(ENV_LOCAL))).toBe(true);
        expect(registry.get(atoms.setScope.permissionAtom(ENV_LOCAL))).toBe(true);
        expect(registry.get(atoms.setStatus.permissionAtom(ENV_LOCAL))).toBe(true);
        expect(registry.get(atoms.recordObservation.permissionAtom(ENV_LOCAL))).toBe(true);

        const localAtom = atoms.list({
          environmentId: ENV_LOCAL,
          input: { projectIds: [PROJECT_A] },
        });
        const remoteAtom = atoms.list({
          environmentId: ENV_REMOTE,
          input: { projectIds: [PROJECT_A] },
        });
        yield* AtomRegistry.mount(registry, localAtom);
        yield* AtomRegistry.mount(registry, remoteAtom);

        yield* AtomRegistry.getResult(registry, localAtom, { suspendOnWaiting: true });
        yield* AtomRegistry.getResult(registry, remoteAtom, { suspendOnWaiting: true });
        expect(listCounts).toEqual({ [ENV_LOCAL]: 1, [ENV_REMOTE]: 1 });

        const pendingCreate = atoms.create.run(registry, {
          environmentId: ENV_LOCAL,
          input: {
            requestId: "req-1",
            scope: "project",
            projectId: PROJECT_A,
            fields: { text: "Serialize per env" },
          },
        });
        yield* Deferred.await(firstStarted);

        const pendingRevise = atoms.revise.run(registry, {
          environmentId: ENV_LOCAL,
          input: {
            requestId: "req-2",
            id: "rec-created",
            expectedRevision: 1,
            mode: "update_in_place",
            fields: { text: "Revised text" },
          },
        });

        // A write on a different environment is not blocked by ENV_LOCAL's serial lane.
        const remoteStatusResult = yield* Effect.promise(() =>
          atoms.setStatus.run(registry, {
            environmentId: ENV_REMOTE,
            input: {
              requestId: "req-remote",
              id: "rec-env-remote",
              expectedRevision: 1,
              status: "retired",
            },
          }),
        );
        expect(remoteStatusResult._tag).toBe("Success");
        expect(writeLog).toEqual([
          `create:start:${ENV_LOCAL}:req-1`,
          `setStatus:${ENV_REMOTE}:rec-env-remote:retired`,
        ]);

        yield* Deferred.succeed(firstGate, undefined);
        const [createResult, reviseResult] = yield* Effect.promise(() =>
          Promise.all([pendingCreate, pendingRevise]),
        );
        expect(createResult._tag).toBe("Success");
        expect(reviseResult._tag).toBe("Success");
        expect(writeLog).toEqual([
          `create:start:${ENV_LOCAL}:req-1`,
          `setStatus:${ENV_REMOTE}:rec-env-remote:retired`,
          `create:end:${ENV_LOCAL}:req-1`,
          `revise:${ENV_LOCAL}:rec-created:update_in_place`,
        ]);

        const scopeResult = yield* Effect.promise(() =>
          atoms.setScope.run(registry, {
            environmentId: ENV_LOCAL,
            input: {
              requestId: "req-3",
              id: "rec-created",
              expectedRevision: 2,
              scope: "global",
            },
          }),
        );
        expect(scopeResult._tag).toBe("Success");

        const observeResult = yield* Effect.promise(() =>
          atoms.recordObservation.run(registry, {
            environmentId: ENV_LOCAL,
            input: {
              requestId: "req-4",
              id: "rec-created",
              model: "gpt-5",
              result: "pass",
              summary: "Verified clean pass",
            },
          }),
        );
        expect(observeResult._tag).toBe("Success");

        const localAfterWrites = yield* AtomRegistry.getResult(registry, localAtom, {
          suspendOnWaiting: true,
        });
        expect(localAfterWrites.records[0]?.revision).toBeGreaterThan(1);

        const remoteCountBeforeLocalRefresh = listCounts[ENV_REMOTE]!;
        atoms.refreshEnvironment(registry, ENV_LOCAL);
        const localAfterManualRefresh = yield* AtomRegistry.getResult(registry, localAtom, {
          suspendOnWaiting: true,
        });
        expect(localAfterManualRefresh.records[0]?.revision).toBeGreaterThan(
          localAfterWrites.records[0]!.revision,
        );
        expect(listCounts[ENV_REMOTE]).toBe(remoteCountBeforeLocalRefresh);
      }),
  );
});

describe("simMemoryPresentation", () => {
  it("preserves colliding record IDs across environments and isolates lineage per environment", () => {
    const colonEnvA = EnvironmentId.make("env:a");
    const colonEnvB = EnvironmentId.make("env");
    expect(simMemoryRecordSelectionKey({ environmentId: colonEnvA, id: "b:1" })).not.toBe(
      simMemoryRecordSelectionKey({ environmentId: colonEnvB, id: "a:b:1" }),
    );

    const localV1 = makeEnvRecord(ENV_LOCAL, {
      id: "shared-id",
      text: "Local rule v1",
      status: "active",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 0, fails: 2, transferStatus: "regressed" }),
      ],
    });
    const remoteV1 = makeEnvRecord(ENV_REMOTE, {
      id: "shared-id",
      text: "Remote rule v1",
      status: "active",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 3, fails: 0, transferStatus: "confirmed" }),
      ],
    });
    const remoteV2 = makeEnvRecord(ENV_REMOTE, {
      id: "remote-v2",
      supersedesId: "shared-id",
      text: "Remote rule v2",
      revision: 2,
      status: "active",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 4, fails: 0, transferStatus: "adapted" }),
      ],
    });

    const entries = [localV1, remoteV1, remoteV2];
    expect(
      simMemoryRecordKeysEqual(
        { environmentId: ENV_LOCAL, id: "shared-id" },
        { environmentId: ENV_REMOTE, id: "shared-id" },
      ),
    ).toBe(false);
    expect(
      findSimMemoryRecord(entries, { environmentId: ENV_LOCAL, id: "shared-id" })?.record.text,
    ).toBe("Local rule v1");
    expect(
      findSimMemoryRecord(entries, { environmentId: ENV_REMOTE, id: "shared-id" })?.record.text,
    ).toBe("Remote rule v1");

    const localLineage = resolveSimMemoryLineage(entries, localV1);
    expect(localLineage.isSuperseded).toBe(false);
    expect(localLineage.supersededBy).toEqual([]);

    const remoteV1Lineage = resolveSimMemoryLineage(entries, remoteV1);
    expect(remoteV1Lineage.isSuperseded).toBe(true);
    expect(remoteV1Lineage.supersededBy.map((entry) => entry.record.id)).toEqual(["remote-v2"]);

    const remoteV2Lineage = resolveSimMemoryLineage(entries, remoteV2);
    expect(remoteV2Lineage.supersedes?.environmentId).toBe(ENV_REMOTE);
    expect(remoteV2Lineage.supersedes?.record.id).toBe("shared-id");

    const latest = selectLatestRevisionRecords(entries);
    expect(latest.map((entry) => [entry.environmentId, entry.record.id])).toEqual([
      [ENV_LOCAL, "shared-id"],
      [ENV_REMOTE, "remote-v2"],
    ]);
  });

  it("handles Unicode normalization, diacritics, fullwidth forms, CJK/dakuten, Cyrillic, and emoji search", () => {
    expect(normalizeSimMemorySearchText("CAFÉ\u3000ﬁle")).toBe("cafe file");
    expect(normalizeSimMemorySearchText("cafe\u0301")).toBe("cafe");
    // Japanese dakuten (`が` vs `か`) must remain distinct while NFD `か\u3099` equals NFC `が`.
    expect(normalizeSimMemorySearchText("か\u3099")).toBe(normalizeSimMemorySearchText("が"));
    expect(normalizeSimMemorySearchText("が")).not.toBe(normalizeSimMemorySearchText("か"));

    const frenchEntry = makeEnvRecord(ENV_LOCAL, {
      id: "unicode-fr",
      text: "Éviter les requêtes naïves sur café",
      rootCause: "Encodage UTF-8 manquant dans ﬁle.ts",
      domain: "i18n/écritures",
    });
    const japaneseEntry = makeEnvRecord(ENV_LOCAL, {
      id: "unicode-ja",
      text: "画面のレンダリング確認 🚀",
      problemGroup: "日本語UI",
      modelStats: [
        makeModelStat({
          model: "claude-sonnet",
          lastObservedSummary: "Ошибка исправлена",
        }),
      ],
    });
    const japaneseNoDakuten = makeEnvRecord(ENV_LOCAL, {
      id: "unicode-ka",
      text: "かえるのテスト",
    });
    const japaneseWithDakuten = makeEnvRecord(ENV_LOCAL, {
      id: "unicode-ga",
      text: "がめんのテスト",
    });

    expect(matchesSimMemorySearch(frenchEntry.record, "cafe\u0301 NAIVE file.ts")).toBe(true);
    expect(matchesSimMemorySearch(frenchEntry.record, "  \u00a0\u3000 ")).toBe(true);
    expect(matchesSimMemorySearch(japaneseEntry.record, "日本語 🚀 ошибка")).toBe(true);
    expect(matchesSimMemorySearch(japaneseWithDakuten.record, "か\u3099めん")).toBe(true);
    expect(matchesSimMemorySearch(japaneseNoDakuten.record, "が")).toBe(false);

    const filtered = filterSimMemoryRecords(
      [frenchEntry, japaneseEntry, japaneseNoDakuten, japaneseWithDakuten],
      { query: "ＥＮＣＯＤＡＧＥ  cafe" },
    );
    expect(filtered.map((entry) => entry.record.id)).toEqual(["unicode-fr"]);
  });

  it("preserves custom domains while defaulting absent legacy domains to general", () => {
    const legacyRecord = makeEnvRecord(ENV_LOCAL, {
      id: "legacy-1",
      text: "Legacy rule without domain",
    });
    const customDomainRecord = makeEnvRecord(ENV_LOCAL, {
      id: "custom-1",
      text: "Stripe webhook verification",
      domain: "billing/stripe",
      rootCause: "Missing raw body digest",
    });
    const unicodeCustomDomain = makeEnvRecord(ENV_REMOTE, {
      id: "custom-2",
      text: "Security policy check",
      domain: "セキュリティ",
    });
    const canonicalRecord = makeEnvRecord(ENV_LOCAL, {
      id: "canonical-1",
      text: "Run scoped tests",
      domain: "testing",
    });

    expect(effectiveSimMemoryDomain(legacyRecord.record)).toBe("general");
    expect(effectiveSimMemoryDomain(customDomainRecord.record)).toBe("billing/stripe");
    expect(isCanonicalSimMemoryDomain("testing")).toBe(true);
    expect(isCanonicalSimMemoryDomain("billing/stripe")).toBe(false);
    expect(simMemoryDomainLabel(undefined)).toBe("General");
    expect(simMemoryDomainLabel("ui")).toBe("UI");
    expect(simMemoryDomainLabel("billing/stripe")).toBe("billing/stripe");
    expect(isLegacySimMemoryRecord(legacyRecord.record)).toBe(true);
    expect(isLegacySimMemoryRecord(customDomainRecord.record)).toBe(false);

    const entries = [legacyRecord, customDomainRecord, unicodeCustomDomain, canonicalRecord];
    expect(
      filterSimMemoryRecords(entries, { domain: "general" }).map((entry) => entry.record.id),
    ).toEqual(["legacy-1"]);
    expect(
      filterSimMemoryRecords(entries, { domain: "BILLING/STRIPE" }).map((entry) => entry.record.id),
    ).toEqual(["custom-1"]);

    const facets = collectSimMemoryFilterFacets(entries);
    expect(facets.domains).toEqual(["testing", "general", "billing/stripe", "セキュリティ"]);
    expect(collectSimMemorySuggestedDomains(entries)).toEqual([
      "coding",
      "review",
      "planning",
      "testing",
      "ui",
      "ops",
      "general",
      "billing/stripe",
      "セキュリティ",
    ]);

    // Domain facet creation and domain selection share the same accent-preserving identity rule,
    // while free-text search retains Latin accent folding.
    const plainResume = makeEnvRecord(ENV_LOCAL, {
      id: "dom-resume",
      text: "Job resume handling",
      domain: "resume",
    });
    const accentedResume = makeEnvRecord(ENV_LOCAL, {
      id: "dom-accented",
      text: "Résumé formatting rule",
      domain: "résumé",
    });
    const nfdAccentedResume = makeEnvRecord(ENV_LOCAL, {
      id: "dom-accented-nfd",
      text: "NFD résumé formatting rule",
      domain: "re\u0301sume\u0301",
    });
    const upperBilling = makeEnvRecord(ENV_LOCAL, {
      id: "custom-1-upper",
      text: "Stripe retry policy",
      domain: "BILLING/STRIPE",
    });
    const domainEntries = [
      customDomainRecord,
      upperBilling,
      plainResume,
      accentedResume,
      nfdAccentedResume,
    ];
    const domainFacets = collectSimMemoryFilterFacets(domainEntries);
    expect(domainFacets.domains).toEqual(["billing/stripe", "resume", "résumé"]);
    expect(
      filterSimMemoryRecords(domainEntries, { domain: "résumé" }).map((entry) => entry.record.id),
    ).toEqual(["dom-accented", "dom-accented-nfd"]);
    expect(
      filterSimMemoryRecords(domainEntries, { domain: "resume" }).map((entry) => entry.record.id),
    ).toEqual(["dom-resume"]);
    expect(
      filterSimMemoryRecords(domainEntries, { query: "resume" }).map((entry) => entry.record.id),
    ).toEqual(["dom-resume", "dom-accented", "dom-accented-nfd"]);
  });

  it("computes KPI and transfer stats strictly from latest active/revised revisions", () => {
    const duplicateOlderSnapshot = makeEnvRecord(ENV_LOCAL, {
      id: "rule-inplace",
      revision: 1,
      status: "active",
      scope: "global",
      updatedAt: "2026-11-20T09:00:00.000Z",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 0, fails: 4, transferStatus: "regressed" }),
      ],
    });
    const duplicateNewerSnapshot = makeEnvRecord(ENV_LOCAL, {
      id: "rule-inplace",
      revision: 2,
      status: "revised",
      scope: "global",
      updatedAt: "2026-11-20T10:00:00.000Z",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 3, fails: 0, transferStatus: "adapted" }),
      ],
    });
    const supersededAncestor = makeEnvRecord(ENV_LOCAL, {
      id: "rule-v1",
      revision: 1,
      status: "superseded",
      scope: "project",
      modelStats: [
        makeModelStat({ model: "claude-sonnet", passes: 0, fails: 5, transferStatus: "regressed" }),
      ],
    });
    const activeSuccessor = makeEnvRecord(ENV_LOCAL, {
      id: "rule-v2",
      supersedesId: "rule-v1",
      revision: 2,
      status: "active",
      scope: "project",
      modelStats: [
        makeModelStat({ model: "claude-sonnet", passes: 2, fails: 0, transferStatus: "confirmed" }),
      ],
    });
    const retiredRule = makeEnvRecord(ENV_LOCAL, {
      id: "rule-retired",
      revision: 1,
      status: "retired",
      scope: "global",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 0, fails: 3, transferStatus: "regressed" }),
      ],
    });

    const summary = summarizeSimMemoryLedger([
      duplicateOlderSnapshot,
      duplicateNewerSnapshot,
      supersededAncestor,
      activeSuccessor,
      retiredRule,
    ]);

    expect(summary.totalRecords).toBe(5);
    expect(summary.latestRevisionCount).toBe(3);
    expect(summary.activeRules).toBe(2);
    expect(summary.globalRules).toBe(1);
    expect(summary.projectRules).toBe(1);
    expect(summary.retiredRules).toBe(1);
    expect(summary.supersededRules).toBe(1);
    expect(summary.confirmedTransferRules).toBe(2);
    expect(summary.regressedRules).toBe(0);
    expect(summary.totalPasses).toBe(5);
    expect(summary.totalFails).toBe(0);
    expect(summary.verdictCount).toBe(5);
    expect(summary.passRate).toBe(1);
    expect(summary.modelTransferRate).toBe(1);

    // Two snapshots of one in-place edit must report zero superseded rules.
    const inPlaceOnly = summarizeSimMemoryLedger([duplicateOlderSnapshot, duplicateNewerSnapshot]);
    expect(inPlaceOnly.totalRecords).toBe(2);
    expect(inPlaceOnly.latestRevisionCount).toBe(1);
    expect(inPlaceOnly.activeRules).toBe(1);
    expect(inPlaceOnly.supersededRules).toBe(0);

    // Duplicate snapshots of a superseded ancestor count once as superseded.
    const supersededAncestorRev2 = makeEnvRecord(ENV_LOCAL, {
      id: "rule-v1",
      revision: 2,
      status: "superseded",
      scope: "project",
      updatedAt: "2026-11-20T10:30:00.000Z",
    });
    const dedupSuperseded = summarizeSimMemoryLedger([
      supersededAncestor,
      supersededAncestorRev2,
      activeSuccessor,
    ]);
    expect(dedupSuperseded.supersededRules).toBe(1);
    expect(dedupSuperseded.activeRules).toBe(1);
  });

  it("excludes untested models and zero-verdict rows from denominators instead of reporting 0% or NaN", () => {
    const untestedStat = makeModelStat({
      model: "gemini-pro",
      providerInstanceId: PROVIDER_A,
      injections: 7,
      passes: 0,
      fails: 0,
      retries: 3,
      transferStatus: "untested",
    });
    const failedStat = makeModelStat({
      model: "gpt-5",
      providerInstanceId: PROVIDER_A,
      injections: 2,
      passes: 0,
      fails: 2,
      retries: 1,
      transferStatus: "regressed",
    });
    const confirmedStat = makeModelStat({
      model: "gpt-5",
      providerInstanceId: PROVIDER_B,
      injections: 4,
      passes: 3,
      fails: 1,
      retries: 0,
      transferStatus: "confirmed",
    });

    const untestedSummary = summarizeSimModelStat(untestedStat);
    expect(untestedSummary.verdictCount).toBe(0);
    expect(untestedSummary.passRate).toBeNull();
    expect(untestedSummary.isUntested).toBe(true);
    expect(untestedSummary.hasEvidence).toBe(false);
    expect(
      simMemoryPassRatioLabel({
        passes: untestedStat.passes,
        verdictCount: untestedSummary.verdictCount,
        passRate: untestedSummary.passRate,
      }),
    ).toBe("Untested");

    const failedSummary = summarizeSimModelStat(failedStat);
    expect(failedSummary.verdictCount).toBe(2);
    expect(failedSummary.passRate).toBe(0);
    expect(failedSummary.hasEvidence).toBe(true);
    expect(
      simMemoryPassRatioLabel({
        passes: failedStat.passes,
        verdictCount: failedSummary.verdictCount,
        passRate: failedSummary.passRate,
      }),
    ).toBe("0/2 (0%)");

    const untestedOnlyRecord = makeEnvRecord(ENV_LOCAL, {
      id: "untested-only",
      rootCause: "Needs validation",
      modelStats: [untestedStat],
    });
    const untestedOnlyStats = summarizeSimMemoryRecordStats(untestedOnlyRecord.record);
    expect(untestedOnlyStats.verdictCount).toBe(0);
    expect(untestedOnlyStats.passRate).toBeNull();
    expect(untestedOnlyStats.testedModelCount).toBe(0);
    expect(untestedOnlyStats.untestedModelCount).toBe(1);
    expect(untestedOnlyStats.transferSuccessRate).toBeNull();
    expect(untestedOnlyStats.overallTransferStatus).toBe("untested");
    expect(untestedOnlyStats.hasEvidence).toBe(false);

    const untestedLedger = summarizeSimMemoryLedger([untestedOnlyRecord]);
    expect(untestedLedger.testedRules).toBe(0);
    expect(untestedLedger.untestedRules).toBe(1);
    expect(untestedLedger.transferCoverageRate).toBeNull();
    expect(untestedLedger.verdictCount).toBe(0);
    expect(untestedLedger.passRate).toBeNull();
    expect(untestedLedger.modelTransferRate).toBeNull();

    // One confirmed model + two untested models => 1/1 (100%) of tested models, not 1/3.
    const mixedRecord = makeEnvRecord(ENV_LOCAL, {
      id: "mixed-tested",
      rootCause: "Validated on one provider",
      modelStats: [
        confirmedStat,
        untestedStat,
        makeModelStat({ model: "claude-sonnet", injections: 2, transferStatus: "untested" }),
      ],
    });
    const mixedStats = summarizeSimMemoryRecordStats(mixedRecord.record);
    expect(mixedStats.testedModelCount).toBe(1);
    expect(mixedStats.untestedModelCount).toBe(2);
    expect(mixedStats.transferSuccessRate).toBe(1);
    expect(mixedStats.verdictCount).toBe(4);
    expect(mixedStats.passRate).toBe(0.75);
  });

  it("isolates uncategorized groups from literal 'Uncategorized' problemGroup names and orders them last", () => {
    const uncategorizedA = makeEnvRecord(ENV_LOCAL, {
      id: "uncat-1",
      text: "No problem group",
    });
    const uncategorizedBlank = makeEnvRecord(ENV_LOCAL, {
      id: "uncat-2",
      text: "Blank problem group",
      problemGroup: "   ",
    });
    const literalUncategorized = makeEnvRecord(ENV_LOCAL, {
      id: "literal-uncat",
      text: "Literally named Uncategorized",
      problemGroup: "Uncategorized",
    });
    const authGroup = makeEnvRecord(ENV_LOCAL, {
      id: "auth-1",
      text: "Auth check",
      problemGroup: "Auth",
    });
    const zebraGroup = makeEnvRecord(ENV_LOCAL, {
      id: "zebra-1",
      text: "Zebra check",
      problemGroup: "Zebra",
    });

    const entries = [
      uncategorizedA,
      uncategorizedBlank,
      literalUncategorized,
      zebraGroup,
      authGroup,
    ];
    expect(effectiveSimMemoryProblemGroup(uncategorizedA.record)).toBeNull();
    expect(effectiveSimMemoryProblemGroup(uncategorizedBlank.record)).toBeNull();
    expect(effectiveSimMemoryProblemGroup(literalUncategorized.record)).toBe("Uncategorized");

    const groups = groupSimMemoryRecords(entries);
    expect(
      groups.map((group) => ({
        key: group.key,
        problemGroup: group.problemGroup,
        isUncategorized: group.isUncategorized,
        ids: group.entries.map((entry) => entry.record.id),
      })),
    ).toEqual([
      { key: "group:Auth", problemGroup: "Auth", isUncategorized: false, ids: ["auth-1"] },
      {
        key: "group:Uncategorized",
        problemGroup: "Uncategorized",
        isUncategorized: false,
        ids: ["literal-uncat"],
      },
      { key: "group:Zebra", problemGroup: "Zebra", isUncategorized: false, ids: ["zebra-1"] },
      {
        key: "uncategorized",
        problemGroup: null,
        isUncategorized: true,
        ids: ["uncat-1", "uncat-2"],
      },
    ]);

    expect(
      filterSimMemoryRecords(entries, { problemGroup: null }).map((entry) => entry.record.id),
    ).toEqual(["uncat-1", "uncat-2"]);
    expect(
      filterSimMemoryRecords(entries, { problemGroup: "Uncategorized" }).map(
        (entry) => entry.record.id,
      ),
    ).toEqual(["literal-uncat"]);

    const nfcGroup = makeEnvRecord(ENV_LOCAL, { id: "grp-nfc", problemGroup: "Café" });
    const nfdGroup = makeEnvRecord(ENV_LOCAL, { id: "grp-nfd", problemGroup: "Cafe\u0301" });
    expect(groupSimMemoryRecords([nfcGroup, nfdGroup])).toHaveLength(1);
    expect(
      filterSimMemoryRecords([nfcGroup, nfdGroup], { problemGroup: "Cafe\u0301" }).map(
        (entry) => entry.record.id,
      ),
    ).toEqual(["grp-nfc", "grp-nfd"]);

    const facets = collectSimMemoryFilterFacets(entries);
    expect(facets.problemGroups).toEqual(["Auth", "Uncategorized", "Zebra"]);
    expect(facets.hasUncategorized).toBe(true);
    expect(simMemoryUncategorizedGroupLabel()).toBe("Uncategorized");
    expect(simMemoryScopeLabel("global")).toBe("Global");
    expect(simMemoryStatusLabel("revised")).toBe("Revised");
    expect(simMemoryTransferStatusLabel("adapted")).toBe("Adapted");
  });

  it("resolves latest records across the environment before allocating group statistics", () => {
    const movedBetweenGroupsRev1 = makeEnvRecord(ENV_LOCAL, {
      id: "move-ab",
      revision: 1,
      status: "active",
      problemGroup: "Group A",
      updatedAt: "2026-11-20T09:00:00.000Z",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 0, fails: 2, transferStatus: "regressed" }),
      ],
    });
    const movedBetweenGroupsRev2 = makeEnvRecord(ENV_LOCAL, {
      id: "move-ab",
      revision: 2,
      status: "revised",
      problemGroup: "Group B",
      updatedAt: "2026-11-20T10:00:00.000Z",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 3, fails: 0, transferStatus: "confirmed" }),
      ],
    });
    const movedBetweenEntries = [movedBetweenGroupsRev1, movedBetweenGroupsRev2];
    const movedBetweenGroups = groupSimMemoryRecords(movedBetweenEntries);
    const movedBetweenLedger = summarizeSimMemoryLedger(movedBetweenEntries);
    expect(movedBetweenLedger.activeRules).toBe(1);
    expect(movedBetweenLedger.supersededRules).toBe(0);
    expect(
      movedBetweenGroups.map((group) => ({
        key: group.key,
        activeRules: group.summary.activeRules,
        latestRevisionCount: group.summary.latestRevisionCount,
        supersededRules: group.summary.supersededRules,
        totalPasses: group.summary.totalPasses,
        totalFails: group.summary.totalFails,
      })),
    ).toEqual([
      {
        key: "group:Group A",
        activeRules: 0,
        latestRevisionCount: 0,
        supersededRules: 0,
        totalPasses: 0,
        totalFails: 0,
      },
      {
        key: "group:Group B",
        activeRules: 1,
        latestRevisionCount: 1,
        supersededRules: 0,
        totalPasses: 3,
        totalFails: 0,
      },
    ]);
    expect(movedBetweenGroups.reduce((sum, group) => sum + group.summary.activeRules, 0)).toBe(
      movedBetweenLedger.activeRules,
    );

    // Move into uncategorized (Group A -> uncategorized).
    const intoUncatEntries = [
      makeEnvRecord(ENV_LOCAL, {
        id: "move-into-uncat",
        revision: 1,
        status: "active",
        problemGroup: "Group A",
        updatedAt: "2026-11-20T09:00:00.000Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "move-into-uncat",
        revision: 2,
        status: "revised",
        updatedAt: "2026-11-20T10:00:00.000Z",
      }),
    ];
    const intoUncatGroups = groupSimMemoryRecords(intoUncatEntries);
    expect(
      intoUncatGroups.map((group) => ({
        key: group.key,
        activeRules: group.summary.activeRules,
        latestRevisionCount: group.summary.latestRevisionCount,
      })),
    ).toEqual([
      { key: "group:Group A", activeRules: 0, latestRevisionCount: 0 },
      { key: "uncategorized", activeRules: 1, latestRevisionCount: 1 },
    ]);

    // Move out of uncategorized (uncategorized -> Group B).
    const outOfUncatEntries = [
      makeEnvRecord(ENV_LOCAL, {
        id: "move-out-uncat",
        revision: 1,
        status: "active",
        updatedAt: "2026-11-20T09:00:00.000Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "move-out-uncat",
        revision: 2,
        status: "revised",
        problemGroup: "Group B",
        updatedAt: "2026-11-20T10:00:00.000Z",
      }),
    ];
    const outOfUncatGroups = groupSimMemoryRecords(outOfUncatEntries);
    expect(
      outOfUncatGroups.map((group) => ({
        key: group.key,
        activeRules: group.summary.activeRules,
        latestRevisionCount: group.summary.latestRevisionCount,
      })),
    ).toEqual([
      { key: "group:Group B", activeRules: 1, latestRevisionCount: 1 },
      { key: "uncategorized", activeRules: 0, latestRevisionCount: 0 },
    ]);

    // Cross-group supersession marks ancestor group superseded rather than active.
    const crossGroupSupersededEntries = [
      makeEnvRecord(ENV_LOCAL, {
        id: "sup-a",
        revision: 1,
        status: "active",
        problemGroup: "Group A",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "sup-b",
        supersedesId: "sup-a",
        revision: 1,
        status: "active",
        problemGroup: "Group B",
      }),
    ];
    const crossGroupSuperseded = groupSimMemoryRecords(crossGroupSupersededEntries);
    expect(
      crossGroupSuperseded.map((group) => ({
        key: group.key,
        activeRules: group.summary.activeRules,
        supersededRules: group.summary.supersededRules,
      })),
    ).toEqual([
      { key: "group:Group A", activeRules: 0, supersededRules: 1 },
      { key: "group:Group B", activeRules: 1, supersededRules: 0 },
    ]);
  });

  it("orders sub-millisecond and timezone-variant timestamps consistently across selection, sorting, and grouping", () => {
    const olderSnapshot = makeEnvRecord(ENV_LOCAL, {
      id: "subms-rec",
      revision: 1,
      status: "active",
      problemGroup: "Group A",
      text: "Older millisecond snapshot",
      updatedAt: "2026-11-20T10:00:00.123Z",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 0, fails: 2, transferStatus: "regressed" }),
      ],
    });
    const newerSnapshot = makeEnvRecord(ENV_LOCAL, {
      id: "subms-rec",
      revision: 1,
      status: "active",
      problemGroup: "Group B",
      text: "Newer microsecond snapshot",
      updatedAt: "2026-11-20T10:00:00.123900Z",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 3, fails: 0, transferStatus: "confirmed" }),
      ],
    });
    const successor = makeEnvRecord(ENV_LOCAL, {
      id: "subms-successor",
      supersedesId: "subms-rec",
      revision: 1,
      status: "active",
      problemGroup: "Group C",
      updatedAt: "2026-11-20T10:00:01.000Z",
    });

    for (const ordered of [
      [olderSnapshot, newerSnapshot],
      [newerSnapshot, olderSnapshot],
    ]) {
      expect(
        findSimMemoryRecord(ordered, { environmentId: ENV_LOCAL, id: "subms-rec" })?.record,
      ).toMatchObject({
        text: "Newer microsecond snapshot",
        updatedAt: "2026-11-20T10:00:00.123900Z",
      });

      expect(
        selectLatestRevisionRecords(ordered).map((entry) => ({
          id: entry.record.id,
          updatedAt: entry.record.updatedAt,
          problemGroup: entry.record.problemGroup,
        })),
      ).toEqual([
        {
          id: "subms-rec",
          updatedAt: "2026-11-20T10:00:00.123900Z",
          problemGroup: "Group B",
        },
      ]);

      expect(
        resolveSimMemoryLineage([...ordered, successor], successor).supersedes?.record.updatedAt,
      ).toBe("2026-11-20T10:00:00.123900Z");

      expect(sortSimMemoryRecords(ordered).map((entry) => entry.record.updatedAt)).toEqual([
        "2026-11-20T10:00:00.123900Z",
        "2026-11-20T10:00:00.123Z",
      ]);

      const grouped = groupSimMemoryRecords(ordered);
      expect(
        grouped.map((group) => ({
          key: group.key,
          activeRules: group.summary.activeRules,
          latestRevisionCount: group.summary.latestRevisionCount,
          totalPasses: group.summary.totalPasses,
          totalFails: group.summary.totalFails,
        })),
      ).toEqual([
        {
          key: "group:Group A",
          activeRules: 0,
          latestRevisionCount: 0,
          totalPasses: 0,
          totalFails: 0,
        },
        {
          key: "group:Group B",
          activeRules: 1,
          latestRevisionCount: 1,
          totalPasses: 3,
          totalFails: 0,
        },
      ]);
    }

    // Distinct records spanning whole-second, sub-ms, nanosecond, and timezone offsets.
    const precisionSeries = [
      makeEnvRecord(ENV_LOCAL, { id: "t0-sec", updatedAt: "2026-11-20T10:00:00Z" }),
      makeEnvRecord(ENV_LOCAL, { id: "t1-12", updatedAt: "2026-11-20T10:00:00.12Z" }),
      makeEnvRecord(ENV_LOCAL, { id: "t2-123", updatedAt: "2026-11-20T10:00:00.123Z" }),
      makeEnvRecord(ENV_LOCAL, { id: "t3-1235-tz", updatedAt: "2026-11-20T12:00:00.123500+02:00" }),
      makeEnvRecord(ENV_LOCAL, { id: "t4-1239", updatedAt: "2026-11-20T10:00:00.123900Z" }),
      makeEnvRecord(ENV_LOCAL, {
        id: "t5-123900001-tz",
        updatedAt: "2026-11-20T05:00:00.123900001-05:00",
      }),
    ];
    const expectedDescIds = [
      "t5-123900001-tz",
      "t4-1239",
      "t3-1235-tz",
      "t2-123",
      "t1-12",
      "t0-sec",
    ];
    expect(sortSimMemoryRecords(precisionSeries).map((entry) => entry.record.id)).toEqual(
      expectedDescIds,
    );
    expect(
      sortSimMemoryRecords([...precisionSeries].reverse()).map((entry) => entry.record.id),
    ).toEqual(expectedDescIds);

    // Equivalent instants with differing trailing-zero / timezone spellings tie on timestamp
    // and fall back deterministically to (environmentId, id).
    const equalInstantRecords = [
      makeEnvRecord(ENV_LOCAL, { id: "eq-c", updatedAt: "2026-11-20T12:00:00.123+02:00" }),
      makeEnvRecord(ENV_LOCAL, { id: "eq-a", updatedAt: "2026-11-20T10:00:00.123000Z" }),
      makeEnvRecord(ENV_LOCAL, { id: "eq-b", updatedAt: "2026-11-20T10:00:00.123Z" }),
    ];
    expect(sortSimMemoryRecords(equalInstantRecords).map((entry) => entry.record.id)).toEqual([
      "eq-a",
      "eq-b",
      "eq-c",
    ]);
  });

  it("interprets timezone-free timestamps as UTC and orders unsupported strings without global Date", () => {
    const utcLater = makeEnvRecord(ENV_LOCAL, {
      id: "tz-utc-later",
      updatedAt: "2024-03-01T03:00:00Z",
    });
    const naiveFraction = makeEnvRecord(ENV_LOCAL, {
      id: "tz-naive-frac",
      updatedAt: "2024-03-01T00:00:00.5",
    });
    const naiveMidnight = makeEnvRecord(ENV_LOCAL, {
      id: "tz-naive-midnight",
      updatedAt: "2024-03-01T00:00:00",
    });
    const offsetEarlier = makeEnvRecord(ENV_LOCAL, {
      id: "tz-offset-earlier",
      updatedAt: "2024-03-01T01:00:00+02:00",
    });
    const invalidA = makeEnvRecord(ENV_LOCAL, {
      id: "tz-invalid-a",
      updatedAt: "not-a-timestamp",
    });
    const invalidB = makeEnvRecord(ENV_LOCAL, {
      id: "tz-invalid-b",
      updatedAt: "invalid",
    });
    const invalidCalendar = makeEnvRecord(ENV_LOCAL, {
      id: "tz-invalid-cal",
      updatedAt: "2024-02-30T00:00:00Z",
    });
    const blankTs = makeEnvRecord(ENV_LOCAL, {
      id: "tz-invalid-blank",
      updatedAt: "",
    });

    const mixedSeries = [
      blankTs,
      invalidB,
      offsetEarlier,
      naiveMidnight,
      utcLater,
      invalidCalendar,
      naiveFraction,
      invalidA,
    ];
    const expectedIds = [
      "tz-utc-later",
      "tz-naive-frac",
      "tz-naive-midnight",
      "tz-offset-earlier",
      "tz-invalid-a",
      "tz-invalid-b",
      "tz-invalid-cal",
      "tz-invalid-blank",
    ];

    const sameIdNaive = makeEnvRecord(ENV_LOCAL, {
      id: "tz-same-id",
      revision: 1,
      status: "active",
      problemGroup: "Group A",
      updatedAt: "2024-03-01T00:00:00",
    });
    const sameIdUtc = makeEnvRecord(ENV_LOCAL, {
      id: "tz-same-id",
      revision: 1,
      status: "active",
      problemGroup: "Group B",
      updatedAt: "2024-03-01T03:00:00Z",
    });
    const sameIdInvalid = makeEnvRecord(ENV_LOCAL, {
      id: "tz-same-id",
      revision: 1,
      status: "active",
      problemGroup: "Group C",
      updatedAt: "invalid",
    });

    const originalDate = globalThis.Date;
    let forwardIds: ReadonlyArray<string>;
    let reverseIds: ReadonlyArray<string>;
    let pickedForward: string | undefined;
    let pickedReverse: string | undefined;
    let latestReverse: string | undefined;
    try {
      (globalThis as { Date: unknown }).Date = undefined;
      forwardIds = sortSimMemoryRecords(mixedSeries).map((entry) => entry.record.id);
      reverseIds = sortSimMemoryRecords([...mixedSeries].reverse()).map((entry) => entry.record.id);
      pickedForward = findSimMemoryRecord([sameIdInvalid, sameIdNaive, sameIdUtc], {
        environmentId: ENV_LOCAL,
        id: "tz-same-id",
      })?.record.updatedAt;
      pickedReverse = findSimMemoryRecord([sameIdUtc, sameIdNaive, sameIdInvalid], {
        environmentId: ENV_LOCAL,
        id: "tz-same-id",
      })?.record.updatedAt;
      latestReverse = selectLatestRevisionRecords([sameIdNaive, sameIdInvalid, sameIdUtc])[0]
        ?.record.updatedAt;
    } finally {
      globalThis.Date = originalDate;
    }

    expect(forwardIds).toEqual(expectedIds);
    expect(reverseIds).toEqual(expectedIds);
    expect(pickedForward).toBe("2024-03-01T03:00:00Z");
    expect(pickedReverse).toBe("2024-03-01T03:00:00Z");
    expect(latestReverse).toBe("2024-03-01T03:00:00Z");
  });

  it("resolves conflicting same-ID snapshots tied on revision and instant deterministically in both input orders", () => {
    const snapA = makeEnvRecord(ENV_LOCAL, {
      id: "tie-rec",
      revision: 1,
      status: "active",
      problemGroup: "Group A",
      text: "Snapshot A",
      updatedAt: "2026-11-20T10:00:00.123Z",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 0, fails: 1, transferStatus: "regressed" }),
      ],
    });
    const snapB = makeEnvRecord(ENV_LOCAL, {
      id: "tie-rec",
      revision: 1,
      status: "active",
      problemGroup: "Group B",
      text: "Snapshot B",
      updatedAt: "2026-11-20T11:00:00.123000+01:00",
      modelStats: [
        makeModelStat({ model: "gpt-5", passes: 2, fails: 0, transferStatus: "confirmed" }),
      ],
    });
    const successor = makeEnvRecord(ENV_LOCAL, {
      id: "tie-successor",
      supersedesId: "tie-rec",
      revision: 1,
      status: "active",
      problemGroup: "Group C",
      updatedAt: "2026-11-20T10:00:01.000Z",
    });

    const results = [
      [snapA, snapB],
      [snapB, snapA],
    ].map((ordered) => ({
      selected: findSimMemoryRecord(ordered, { environmentId: ENV_LOCAL, id: "tie-rec" })?.record,
      latest: selectLatestRevisionRecords(ordered).map((entry) => entry.record),
      lineageFromSuccessor: resolveSimMemoryLineage([...ordered, successor], successor).supersedes
        ?.record,
      lineageFromSnapB: resolveSimMemoryLineage(ordered, snapB).isSuperseded,
      sorted: sortSimMemoryRecords(ordered).map((entry) => ({
        updatedAt: entry.record.updatedAt,
        problemGroup: entry.record.problemGroup,
      })),
      grouped: groupSimMemoryRecords(ordered).map((group) => ({
        key: group.key,
        activeRules: group.summary.activeRules,
        latestRevisionCount: group.summary.latestRevisionCount,
        totalPasses: group.summary.totalPasses,
        totalFails: group.summary.totalFails,
      })),
      ledger: summarizeSimMemoryLedger(ordered),
    }));

    // Canonical sorted-key JSON compares "modelStats" ({"fails":0,...} < {"fails":1,...}) before "problemGroup",
    // so snapB deterministically wins across selection, lineage, sorting, grouping, and KPIs in both input orders.
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.selected?.updatedAt).toBe("2026-11-20T11:00:00.123000+01:00");
    expect(results[0]?.selected?.problemGroup).toBe("Group B");
    expect(results[0]?.lineageFromSuccessor?.problemGroup).toBe("Group B");
    expect(results[0]?.sorted).toEqual([
      { updatedAt: "2026-11-20T11:00:00.123000+01:00", problemGroup: "Group B" },
      { updatedAt: "2026-11-20T10:00:00.123Z", problemGroup: "Group A" },
    ]);
    expect(results[0]?.grouped).toEqual([
      {
        key: "group:Group A",
        activeRules: 0,
        latestRevisionCount: 0,
        totalPasses: 0,
        totalFails: 0,
      },
      {
        key: "group:Group B",
        activeRules: 1,
        latestRevisionCount: 1,
        totalPasses: 2,
        totalFails: 0,
      },
    ]);

    // Reordering JS object keys on a snapshot must not alter its canonical tie-break rank.
    const snapBReorderedKeys: SimMemoryEnvironmentRecord = {
      environmentId: snapB.environmentId,
      record: Object.fromEntries(
        Object.entries(snapB.record).reverse(),
      ) as SimMemoryEnvironmentRecord["record"],
    };
    expect(
      findSimMemoryRecord([snapA, snapBReorderedKeys], {
        environmentId: ENV_LOCAL,
        id: "tie-rec",
      })?.record.problemGroup,
    ).toBe("Group B");
    expect(
      findSimMemoryRecord([snapBReorderedKeys, snapA], {
        environmentId: ENV_LOCAL,
        id: "tie-rec",
      })?.record.problemGroup,
    ).toBe("Group B");

    // Conflicting snapshots inside the same group differing only in timezone spelling stay order-independent.
    const sameGroupUtc = makeEnvRecord(ENV_LOCAL, {
      id: "tie-spelling",
      revision: 1,
      status: "active",
      problemGroup: "Group A",
      updatedAt: "2026-11-20T10:00:00.123Z",
    });
    const sameGroupOffset = makeEnvRecord(ENV_LOCAL, {
      id: "tie-spelling",
      revision: 1,
      status: "active",
      problemGroup: "Group A",
      updatedAt: "2026-11-20T11:00:00.123000+01:00",
    });
    expect(
      groupSimMemoryRecords([sameGroupUtc, sameGroupOffset])[0]?.entries.map(
        (entry) => entry.record.updatedAt,
      ),
    ).toEqual(["2026-11-20T10:00:00.123Z", "2026-11-20T11:00:00.123000+01:00"]);
    expect(
      groupSimMemoryRecords([sameGroupOffset, sameGroupUtc])[0]?.entries.map(
        (entry) => entry.record.updatedAt,
      ),
    ).toEqual(["2026-11-20T10:00:00.123Z", "2026-11-20T11:00:00.123000+01:00"]);

    // Conflicting status at equal revision and instant follows STATUS_SORT_RANK consistently across all surfaces.
    const retiredGroupA = makeEnvRecord(ENV_LOCAL, {
      id: "tie-status",
      revision: 1,
      status: "retired",
      problemGroup: "Group A",
      updatedAt: "2026-11-20T10:00:00.123Z",
    });
    const activeGroupB = makeEnvRecord(ENV_LOCAL, {
      id: "tie-status",
      revision: 1,
      status: "active",
      problemGroup: "Group B",
      updatedAt: "2026-11-20T11:00:00.123000+01:00",
    });
    for (const ordered of [
      [retiredGroupA, activeGroupB],
      [activeGroupB, retiredGroupA],
    ]) {
      expect(
        findSimMemoryRecord(ordered, { environmentId: ENV_LOCAL, id: "tie-status" })?.record.status,
      ).toBe("active");
      expect(sortSimMemoryRecords(ordered).map((entry) => entry.record.status)).toEqual([
        "active",
        "retired",
      ]);
      expect(
        groupSimMemoryRecords(ordered).map((group) => ({
          key: group.key,
          activeRules: group.summary.activeRules,
          retiredRules: group.summary.retiredRules,
        })),
      ).toEqual([
        { key: "group:Group A", activeRules: 0, retiredRules: 0 },
        { key: "group:Group B", activeRules: 1, retiredRules: 0 },
      ]);
    }
  });

  it("normalizes valid hour-24 midnight timestamps before applying offsets and rejects invalid hour-24 variants in both input orders", () => {
    const leapSecondBefore = makeEnvRecord(ENV_LOCAL, {
      id: "hour24-leap",
      revision: 1,
      status: "active",
      text: "Before midnight",
      updatedAt: "2024-02-29T23:59:59Z",
      modelStats: [makeModelStat({ model: "gpt-5", passes: 0, fails: 1 })],
    });
    const leapEndOfDay = makeEnvRecord(ENV_LOCAL, {
      id: "hour24-leap",
      revision: 1,
      status: "active",
      text: "Leap end of day midnight",
      updatedAt: "2024-02-29T24:00:00Z",
      modelStats: [makeModelStat({ model: "gpt-5", passes: 3, fails: 0 })],
    });

    for (const ordered of [
      [leapSecondBefore, leapEndOfDay],
      [leapEndOfDay, leapSecondBefore],
    ]) {
      expect(
        findSimMemoryRecord(ordered, { environmentId: ENV_LOCAL, id: "hour24-leap" })?.record
          .updatedAt,
      ).toBe("2024-02-29T24:00:00Z");
      expect(selectLatestRevisionRecords(ordered).map((entry) => entry.record.updatedAt)).toEqual([
        "2024-02-29T24:00:00Z",
      ]);
      expect(sortSimMemoryRecords(ordered).map((entry) => entry.record.updatedAt)).toEqual([
        "2024-02-29T24:00:00Z",
        "2024-02-29T23:59:59Z",
      ]);
      expect(summarizeSimMemoryLedger(ordered).totalPasses).toBe(3);
      expect(summarizeSimMemoryLedger(ordered).totalFails).toBe(0);
    }

    // Valid hour-24 variants across offsets, zero fractions, minute-only form, and year rollover.
    const offsetAndRolloverEntries = [
      makeEnvRecord(ENV_LOCAL, {
        id: "after-neg-offset",
        revision: 1,
        updatedAt: "2024-03-01T02:00:01Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "hour24-neg-offset",
        revision: 1,
        // 2024-03-01T00:00:00-02:00 => 2024-03-01T02:00:00Z
        updatedAt: "2024-02-29T24:00:00-02:00",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "after-midnight-frac",
        revision: 1,
        updatedAt: "2024-03-01T00:00:00.000001Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "hour24-minute-only",
        revision: 1,
        // Equivalent to 2024-03-01T00:00:00Z (timezone-free interpreted as UTC)
        updatedAt: "2024-02-29T24:00",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "before-midnight",
        revision: 1,
        updatedAt: "2024-02-29T23:59:59.999999Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "hour24-pos-offset",
        revision: 1,
        // 2024-03-01T00:00:00+02:00 => 2024-02-29T22:00:00Z
        updatedAt: "2024-02-29T24:00:00+02:00",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "before-pos-offset",
        revision: 1,
        updatedAt: "2024-02-29T21:59:59Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "year-rollover-after",
        revision: 1,
        updatedAt: "2025-01-01T00:00:01Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "year-rollover-hour24",
        revision: 1,
        // 2025-01-01T00:00:00Z
        updatedAt: "2024-12-31T24:00:00Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "year-rollover-before",
        revision: 1,
        updatedAt: "2024-12-31T23:59:59Z",
      }),
    ];
    const expectedOrder = [
      "year-rollover-after",
      "year-rollover-hour24",
      "year-rollover-before",
      "after-neg-offset",
      "hour24-neg-offset",
      "after-midnight-frac",
      "hour24-minute-only",
      "before-midnight",
      "hour24-pos-offset",
      "before-pos-offset",
    ];
    expect(sortSimMemoryRecords(offsetAndRolloverEntries).map((entry) => entry.record.id)).toEqual(
      expectedOrder,
    );
    expect(
      sortSimMemoryRecords([...offsetAndRolloverEntries].reverse()).map((entry) => entry.record.id),
    ).toEqual(expectedOrder);

    // Invalid hour-24 variants must fall back behind valid timestamps in both input orders.
    const validOlder = makeEnvRecord(ENV_LOCAL, {
      id: "hour24-invalid-check",
      revision: 1,
      updatedAt: "2020-01-01T00:00:00Z",
    });
    const invalidHour24Timestamps = [
      "2024-02-29T24:01:00Z",
      "2024-02-29T24:00:01Z",
      "2024-02-29T24:00:00.1Z",
      "2024-02-29T24:00:00.000001Z",
      "2024-02-29T24:00:00,000000Z",
      "2023-02-29T24:00:00Z",
      "2024-02-29T25:00:00Z",
      "2024-02-29T24:00:00+24:00",
    ];
    for (const invalidTimestamp of invalidHour24Timestamps) {
      const invalidEntry = makeEnvRecord(ENV_LOCAL, {
        id: "hour24-invalid-check",
        revision: 1,
        updatedAt: invalidTimestamp,
      });
      for (const ordered of [
        [validOlder, invalidEntry],
        [invalidEntry, validOlder],
      ]) {
        expect(
          findSimMemoryRecord(ordered, {
            environmentId: ENV_LOCAL,
            id: "hour24-invalid-check",
          })?.record.updatedAt,
        ).toBe("2020-01-01T00:00:00Z");
        expect(sortSimMemoryRecords(ordered).map((entry) => entry.record.updatedAt)).toEqual([
          "2020-01-01T00:00:00Z",
          invalidTimestamp,
        ]);
      }
    }
  });

  it("preserves arbitrary fractional precision with and without trailing zeros on very long fractions", () => {
    const zeros16k = "0".repeat(16_000);
    const zeros32k = "0".repeat(32_000);

    const entries = [
      makeEnvRecord(ENV_LOCAL, {
        id: "frac-16k-2",
        revision: 1,
        updatedAt: `2024-03-01T00:00:00.${zeros16k}2Z`,
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "frac-16k-1-trimmed",
        revision: 1,
        updatedAt: `2024-03-01T00:00:00.${zeros16k}1${zeros16k}Z`,
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "frac-32k-2",
        revision: 1,
        updatedAt: `2024-03-01T00:00:00.${zeros32k}2Z`,
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "frac-32k-1",
        revision: 1,
        updatedAt: `2024-03-01T00:00:00.${zeros32k}1Z`,
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "frac-32k-zeros-only",
        revision: 1,
        updatedAt: `2024-03-01T00:00:00.${zeros32k}Z`,
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "valid-older-baseline",
        revision: 1,
        updatedAt: "2020-01-01T00:00:00Z",
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "frac-hour24-long-zeros-invalid",
        revision: 1,
        updatedAt: `2024-02-29T24:00:00.${zeros32k}Z`,
      }),
      makeEnvRecord(ENV_LOCAL, {
        id: "frac-hour24-long-nonzero-invalid",
        revision: 1,
        updatedAt: `2024-02-29T24:00:00.${zeros32k}1Z`,
      }),
    ];

    const expectedOrder = [
      "frac-16k-2",
      "frac-16k-1-trimmed",
      "frac-32k-2",
      "frac-32k-1",
      "frac-32k-zeros-only",
      "valid-older-baseline",
      "frac-hour24-long-zeros-invalid",
      "frac-hour24-long-nonzero-invalid",
    ];
    expect(sortSimMemoryRecords(entries).map((entry) => entry.record.id)).toEqual(expectedOrder);
    expect(sortSimMemoryRecords([...entries].reverse()).map((entry) => entry.record.id)).toEqual(
      expectedOrder,
    );

    // Identical instant with 16k trailing zeros vs no trailing zeros ties deterministically in both orders.
    const withTrailing = makeEnvRecord(ENV_LOCAL, {
      id: "frac-tie",
      revision: 1,
      problemGroup: "Group A",
      updatedAt: `2024-03-01T00:00:00.${zeros16k}1${zeros16k}Z`,
    });
    const withoutTrailing = makeEnvRecord(ENV_LOCAL, {
      id: "frac-tie",
      revision: 1,
      problemGroup: "Group B",
      updatedAt: `2024-03-01T00:00:00.${zeros16k}1Z`,
    });
    expect(
      findSimMemoryRecord([withTrailing, withoutTrailing], {
        environmentId: ENV_LOCAL,
        id: "frac-tie",
      })?.record.problemGroup,
    ).toBe(
      findSimMemoryRecord([withoutTrailing, withTrailing], {
        environmentId: ENV_LOCAL,
        id: "frac-tie",
      })?.record.problemGroup,
    );
  });
});
