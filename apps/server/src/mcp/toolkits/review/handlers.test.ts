import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CANDIDATE_EVIDENCE_PAGE_BYTES,
  CandidateEvidencePage,
  CandidateSelector,
  type CandidateReceipt,
  EnvironmentId,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestratorMcpTaskRole,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ReviewVerificationError,
  type ReviewVerifyDiffInput,
  ReviewVerifyDiffResult,
  type ScopedVerifyInput,
  ScopedVerifyResult,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@egresscode/shared/HostProcess";

import * as ServerConfig from "../../../config.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { candidatePolicyHash, candidateSha256 } from "../../../review/candidateReceiptStore.ts";
import * as ReviewVerificationService from "../../../review/ReviewVerificationService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  mutateTeamChecklist,
  readTeamChecklist,
  recordTeamDelegatedTaskContext,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../../../workspace/KnownWorkspaces.ts";
import { linkWorktreeNodeModules } from "../../../workspace/worktreeNodeModules.ts";
import { ACP_INLINE_CAP_BYTES, ACP_REGISTRY_INLINE_CAP_BYTES } from "../../acpCallers.ts";
import { taskPrompt } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { assertVerificationAccess } from "../../threadAccess.ts";
import * as ReviewHandlers from "./handlers.ts";
import { ReviewToolkit } from "./tools.ts";

const orchestratorThreadId = ThreadId.make("thread:orchestrator");
const otherTeamThreadId = ThreadId.make("thread:other-team");
const coderThreadId = ThreadId.make("thread:coder");
const designerThreadId = ThreadId.make("thread:designer");
const reviewerThreadId = ThreadId.make("thread:reviewer");
const plannerThreadId = ThreadId.make("thread:planner");
const inspectorThreadId = ThreadId.make("thread:inspector");
const deletedWorkerThreadId = ThreadId.make("thread:deleted-worker");
const projectId = ProjectId.make("project-verify");
const decodeReviewVerifyDiffResult = Schema.decodeUnknownEffect(ReviewVerifyDiffResult);
const decodeReviewVerifyDiffResultSync = Schema.decodeUnknownSync(ReviewVerifyDiffResult);
const decodeCandidateEvidencePage = Schema.decodeUnknownEffect(CandidateEvidencePage);
const decodeScopedVerifyResult = Schema.decodeUnknownEffect(ScopedVerifyResult);

const delegatedRoles: ReadonlyArray<{
  readonly childThreadId: ThreadId;
  readonly role: OrchestratorMcpTaskRole;
}> = [
  { childThreadId: coderThreadId, role: "implementation" },
  { childThreadId: designerThreadId, role: "design" },
  { childThreadId: reviewerThreadId, role: "review" },
  { childThreadId: plannerThreadId, role: "planner" },
  { childThreadId: inspectorThreadId, role: "inspector" },
];

const shellFor = (threadId: ThreadId) => {
  const base = liveThreadShell(threadId);
  if (threadId === orchestratorThreadId || threadId === otherTeamThreadId) {
    return { ...base, projectId };
  }
  return {
    ...base,
    projectId,
    lineage: {
      rootThreadId: orchestratorThreadId,
      parentThreadId: orchestratorThreadId,
      relationshipToParent: "subagent" as const,
    },
  };
};

const scopeFor = (
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId = ProviderInstanceId.make("codex"),
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const providerInstances = {
  [ProviderInstanceId.make("devin")]: {
    driver: ProviderDriverKind.make("acpRegistry"),
    displayName: "Devin",
    enabled: true,
  },
};
const mockSettings = ServerSettings.ServerSettingsService.layerTest({ providerInstances });

const delegatedSubagentRecords = delegatedRoles.map(
  ({ childThreadId, role }, index) =>
    ({
      id: NodeId.make(`task-${index}`),
      threadId: orchestratorThreadId,
      childThreadId,
      origin: "app_owned",
      prompt: taskPrompt({ role, task: "Verify changes." }),
    }) as OrchestrationV2Subagent,
);

const threadManagementFor = (
  providerInstanceId = ProviderInstanceId.make("codex"),
  leaderRoot?: string,
) => {
  const shell = (threadId: ThreadId) => ({
    ...shellFor(threadId),
    providerInstanceId,
    ...(threadId === orchestratorThreadId && leaderRoot !== undefined
      ? { worktreePath: leaderRoot }
      : {}),
  });
  return Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed(shell(threadId)),
    getThreadRecords: (threadId, _fields, filter) =>
      Effect.succeed({
        ...idleThreadProjection(shell(threadId)),
        subagents:
          threadId === orchestratorThreadId
            ? delegatedSubagentRecords.filter(
                (task) =>
                  task.childThreadId !== null &&
                  filter?.subagentChildThreadIds?.includes(task.childThreadId) === true,
              )
            : [],
      }),
    getProjectThreadRecords: (input) =>
      Effect.succeed({
        ...idleThreadProjection(shell(input.threadId)),
        subagents: input.threadId === orchestratorThreadId ? delegatedSubagentRecords : [],
      }),
  });
};
const mockThreadManagement = threadManagementFor();

const mockProject = Layer.mock(ProjectService.ProjectService)({
  getById: (id) =>
    id === projectId
      ? Effect.succeedSome({
          id: projectId,
          title: "Verify Project",
          workspaceRoot: "/workspace/verify-repo",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-23T00:00:00.000Z",
          updatedAt: "2026-10-23T00:00:00.000Z",
          deletedAt: null,
        })
      : Effect.succeedNone,
});

it.effect.each([
  [orchestratorThreadId, true],
  [coderThreadId, true],
  [designerThreadId, true],
  [reviewerThreadId, true],
  [plannerThreadId, false],
  [inspectorThreadId, false],
] as const)(
  "ec_verify_diff role gate for %s allows=%s and defaults cwd to thread workspaceRoot",
  ([callerThreadId, allowed]) =>
    Effect.gen(function* () {
      const seen: Array<ReviewVerifyDiffInput> = [];
      const layer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
        mockThreadManagement,
        mockProject,
        mockSettings,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          verifyDiff: (input) =>
            Effect.sync(() => {
              seen.push(input);
              return {
                runId: input.runId,
                cwd: input.cwd,
                status: "passed" as const,
                startedAt: "2026-11-22T00:00:00.000Z",
                completedAt: "2026-11-22T00:00:01.000Z",
                checks: [],
                diagnostics: [],
                truncated: false,
              };
            }),
        }),
      );

      const outcome = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", {
            paths: [TrimmedNonEmptyString.make("apps/server/src/ws.ts")],
            scopedOnly: true,
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerThreadId)),
      );

      if (!allowed) {
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome)) {
          expect(outcome.failure).toMatchObject({ code: "capability_denied" });
        }
        expect(seen).toHaveLength(0);
      } else {
        expect(Result.isSuccess(outcome)).toBe(true);
        if (Result.isSuccess(outcome)) {
          expect(seen).toHaveLength(1);
          expect(seen[0]).toMatchObject({
            cwd: "/workspace/verify-repo",
            threadId: callerThreadId,
            paths: ["apps/server/src/ws.ts"],
            scopedOnly: true,
          });
          expect(outcome.success.result).toMatchObject({
            cwd: "/workspace/verify-repo",
            status: "passed",
          });
        }
      }
    }),
);

const verifyDiffResult = (logRepeats: number, diagnosticCount: number): ReviewVerifyDiffResult => {
  const text = '🧪"\\\n\u0001';
  return {
    runId: TrimmedNonEmptyString.make("verify-run"),
    cwd: TrimmedNonEmptyString.make("/workspace/verify-repo"),
    status: "failed",
    startedAt: "2026-11-22T00:00:00.000Z",
    completedAt: "2026-11-22T00:00:01.000Z",
    checks: [
      {
        source: "test",
        status: "failed",
        exitCode: 7,
        durationMs: 19,
        errorCount: diagnosticCount,
        warningCount: 1,
        outOfScopeErrorCount: 2,
        logTail: text.repeat(logRepeats) + "final line",
      },
      {
        source: "lint",
        status: "skipped",
        exitCode: null,
        durationMs: 0,
        errorCount: 0,
        warningCount: 0,
      },
    ],
    diagnostics: Array.from({ length: diagnosticCount }, (_, i) => ({
      id: TrimmedNonEmptyString.make("diagnostic-" + i),
      source: "test",
      severity: "error",
      file: "src/verify.ts",
      line: i + 1,
      message: text.repeat(12),
    })),
    truncated: false,
  };
};

const verifyDiffCallerLimits = [
  ["codex", 16_384],
  ["unregistered-instance", 16_384],
  ["antigravity", ACP_INLINE_CAP_BYTES],
  ["devin", ACP_REGISTRY_INLINE_CAP_BYTES],
] as const;

const runLiveVerifyDiff = (
  result: ReviewVerifyDiffResult,
  instance: string,
  options?: {
    readonly serverConfig?: Pick<
      ServerConfig.ServerConfig["Service"],
      "stateDir" | "serverTracePath"
    >;
    readonly env?: Readonly<Record<string, string>>;
  },
) => {
  const providerInstanceId = ProviderInstanceId.make(instance);
  const baseLayer = Layer.mergeAll(
    McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
    threadManagementFor(providerInstanceId),
    mockProject,
    mockSettings,
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.mock(ReviewVerificationService.ReviewVerificationService)({
      verifyDiff: () => Effect.succeed(result),
    }),
    ...(options?.serverConfig !== undefined
      ? [
          Layer.mock(ServerConfig.ServerConfig)(
            options.serverConfig as ServerConfig.ServerConfig["Service"],
          ),
        ]
      : []),
  );
  const layer =
    options?.env !== undefined
      ? baseLayer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.env }))),
        )
      : baseLayer;
  return Effect.gen(function* () {
    const built = yield* ReviewToolkit;
    return yield* built
      .handle("ec_verify_diff", {})
      .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(
      McpInvocationContext.McpInvocationContext,
      scopeFor(orchestratorThreadId, providerInstanceId),
    ),
  );
};

const safeTraceServerConfig = {
  stateDir: "/home/alice/.ec/userdata",
  serverTracePath: "/home/alice/.ec/userdata/logs/server.trace.ndjson",
} satisfies Pick<ServerConfig.ServerConfig["Service"], "stateDir" | "serverTracePath">;

const expectFittedEvidence = (
  wireResult: unknown,
  original: ReviewVerifyDiffResult,
  capBytes: number,
) => {
  const bytes = Buffer.byteLength(JSON.stringify(wireResult), "utf8");
  expect(bytes).toBeLessThanOrEqual(capBytes);
  const value = decodeReviewVerifyDiffResultSync(wireResult);
  expect(value.status).toBe(original.status);
  expect(value.truncated).toBe(true);
  expect(value.checks.map(({ logTail: _, ...summary }) => summary)).toEqual(
    original.checks.map(({ logTail: _, ...summary }) => summary),
  );
  const tail = value.checks[0]?.logTail ?? "";
  expect(tail).toMatch(/final line$/u);
  expect(tail.isWellFormed()).toBe(true);
  expect(original.checks[0]?.logTail?.endsWith(tail)).toBe(true);
  expect(value.diagnostics.length).toBeGreaterThan(0);
  expect(value.diagnostics.length).toBeLessThan(original.diagnostics.length);
  expect(value.diagnostics).toEqual(original.diagnostics.slice(0, value.diagnostics.length));
  return value;
};

it.effect.each(verifyDiffCallerLimits)(
  "ec_verify_diff fits serialized live evidence for %s",
  ([instance, capBytes]) =>
    Effect.gen(function* () {
      const result = verifyDiffResult(4_000, 60);
      const original = JSON.stringify(result);
      const response = yield* runLiveVerifyDiff(result, instance, {
        serverConfig: safeTraceServerConfig,
      });
      expectFittedEvidence(response.result, result, capBytes);
      expect(JSON.stringify(result)).toBe(original);

      const small = verifyDiffResult(1, 1);
      const row = small.diagnostics[0]!;
      const padding = capBytes - Buffer.byteLength(JSON.stringify(small));
      const atLimit = {
        ...small,
        diagnostics: [{ ...row, message: row.message + "x".repeat(padding) }],
      };
      expect(
        (yield* runLiveVerifyDiff(atLimit, instance, { serverConfig: safeTraceServerConfig }))
          .result,
      ).toEqual(atLimit);

      const roomForSimOnly = {
        ...small,
        diagnostics: [{ ...row, message: row.message + "x".repeat(padding - 30) }],
      };
      const simOnlyResponse = yield* runLiveVerifyDiff(roomForSimOnly, instance, {
        serverConfig: safeTraceServerConfig,
      });
      expect(Buffer.byteLength(JSON.stringify(simOnlyResponse.result), "utf8")).toBeLessThanOrEqual(
        capBytes,
      );
      expect(yield* decodeReviewVerifyDiffResult(simOnlyResponse.result)).toEqual({
        ...roomForSimOnly,
        simMemoryMode: "shadow",
      });
    }),
);

it.effect(
  "ec_verify_diff preserves small results and fails when required metadata cannot fit",
  () =>
    Effect.gen(function* () {
      const small = { ...verifyDiffResult(1, 1), truncated: true };
      const response = yield* runLiveVerifyDiff(small, "devin");
      expect(yield* decodeReviewVerifyDiffResult(response.result)).toEqual({
        ...small,
        simMemoryMode: "shadow",
      });

      const oversized = { ...small, cwd: TrimmedNonEmptyString.make("界".repeat(3_000)) };
      const failure = yield* runLiveVerifyDiff(oversized, "devin").pipe(Effect.flip);
      expect(failure).toMatchObject({ code: "orchestration_error" });
      expect(Buffer.byteLength(JSON.stringify(failure))).toBeLessThanOrEqual(
        ACP_REGISTRY_INLINE_CAP_BYTES,
      );
    }),
);

it.effect(
  "ec_verify_diff attaches simMemoryMode and private-safe state-relative traceRef while preserving checks[].durationMs",
  () =>
    Effect.gen(function* () {
      const small = verifyDiffResult(1, 1);

      const withSafeTrace = yield* runLiveVerifyDiff(small, "codex", {
        serverConfig: safeTraceServerConfig,
        env: { ECCODE_SIM_MEMORY_MODE: "strict" },
      });
      const decodedSafe = yield* decodeReviewVerifyDiffResult(withSafeTrace.result);
      expect(decodedSafe.simMemoryMode).toBe("strict");
      expect(decodedSafe.traceRef).toBe("logs/server.trace.ndjson");
      expect(decodedSafe.traceRef).not.toContain("alice");
      expect(decodedSafe.traceRef).not.toContain("userdata");
      expect(decodedSafe.checks.map((check) => check.durationMs)).toEqual([19, 0]);

      for (const unsafeConfig of [
        {
          stateDir: "/home/alice/.ec/userdata",
          serverTracePath: "/home/alice/outside/server.trace.ndjson",
        },
        {
          stateDir: "C:\\Users\\alice\\.ec\\userdata",
          serverTracePath: "D:\\logs\\server.trace.ndjson",
        },
        {
          stateDir: "/home/alice/.ec/userdata",
          serverTracePath: "/home/alice/.ec/userdata",
        },
      ]) {
        const unsafeResponse = yield* runLiveVerifyDiff(small, "codex", {
          serverConfig: unsafeConfig,
        });
        const decodedUnsafe = yield* decodeReviewVerifyDiffResult(unsafeResponse.result);
        expect(decodedUnsafe.simMemoryMode).toBe("shadow");
        expect(decodedUnsafe.traceRef).toBeUndefined();
        expect(decodedUnsafe.checks.map((check) => check.durationMs)).toEqual([19, 0]);
      }
    }),
);

it.effect.each([
  ["short", "Workspace root is not registered."],
  ["oversized", "Rejected path: " + '"'.repeat(12_000)],
] as const)("ec_verify_diff bounds the %s typed service failure", ([size, detail]) =>
  Effect.gen(function* () {
    const layer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      mockThreadManagement,
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verifyDiff: () =>
          Effect.fail(
            new ReviewVerificationError({
              operation: "ReviewVerificationService.verifyDiff",
              detail,
            }),
          ),
      }),
    );

    const outcome = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify_diff", { cwd: TrimmedNonEmptyString.make("/workspace/verify-repo") })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(reviewerThreadId)),
    );

    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(Buffer.byteLength(JSON.stringify(outcome.failure))).toBeLessThanOrEqual(16_384);
      expect(outcome.failure).toMatchObject({
        code: "orchestration_error",
        message:
          size === "short"
            ? detail
            : "Verification failed. Error details exceed the inline response limit.",
      });
    }
  }),
);

it.effect.each([
  [
    "approval-required thread",
    { runtimeMode: "approval-required" as const, interactionMode: "default" as const },
    "capability_denied",
  ],
  [
    "auto-accept-edits thread",
    { runtimeMode: "auto-accept-edits" as const, interactionMode: "default" as const },
    "capability_denied",
  ],
  [
    "plan interactionMode thread",
    { runtimeMode: "full-access" as const, interactionMode: "plan" as const },
    "capability_denied",
  ],
  [
    "settled thread without active run",
    {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      activeRunId: null,
    },
    "parent_not_active",
  ],
] as const)("ec_verify_diff refuses %s", ([_label, shellOverrides, expectedCode]) =>
  Effect.gen(function* () {
    const seen: Array<ReviewVerifyDiffInput> = [];
    const layer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed({ ...shellFor(threadId), ...shellOverrides }),
        getThreadRecords: (threadId) =>
          Effect.succeed(idleThreadProjection({ ...shellFor(threadId), ...shellOverrides })),
        getProjectThreadRecords: (input) =>
          Effect.succeed(idleThreadProjection({ ...shellFor(input.threadId), ...shellOverrides })),
      }),
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verifyDiff: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return {
              runId: input.runId,
              cwd: input.cwd,
              status: "passed" as const,
              startedAt: "2026-11-22T00:00:00.000Z",
              completedAt: "2026-11-22T00:00:01.000Z",
              checks: [],
              diagnostics: [],
              truncated: false,
            };
          }),
      }),
    );

    const outcome = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify_diff", {})
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        scopeFor(orchestratorThreadId),
      ),
    );

    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toMatchObject({ code: expectedCode });
    }
    expect(seen).toHaveLength(0);
  }),
);

it.effect("ec_verify_diff enforces thread-bound workspace containment for explicit cwd", () =>
  Effect.gen(function* () {
    const seen: Array<ReviewVerifyDiffInput> = [];
    const layer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      mockThreadManagement,
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verifyDiff: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return {
              runId: input.runId,
              cwd: input.cwd,
              status: "passed" as const,
              startedAt: "2026-11-22T00:00:00.000Z",
              completedAt: "2026-11-22T00:00:01.000Z",
              checks: [],
              diagnostics: [],
              truncated: false,
            };
          }),
      }),
    );

    const run = (cwd: string) =>
      Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", { cwd: TrimmedNonEmptyString.make(cwd) })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
      );

    for (const escaped of ["/untrusted/path", "../other-repo"]) {
      const denied = yield* run(escaped);
      expect(Result.isFailure(denied)).toBe(true);
      if (Result.isFailure(denied)) {
        expect(denied.failure).toMatchObject({ code: "capability_denied" });
      }
    }
    expect(seen).toHaveLength(0);

    const allowed = yield* run("apps/server");
    expect(Result.isSuccess(allowed)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.cwd).toMatch(/verify-repo[\\/]apps[\\/]server$/);
  }),
);

it.effect.each([
  [orchestratorThreadId, true],
  [coderThreadId, true],
  [designerThreadId, true],
  [reviewerThreadId, true],
  [plannerThreadId, false],
  [inspectorThreadId, false],
] as const)(
  "ec_verify role gate for %s allows=%s and defaults cwd to thread workspaceRoot",
  ([callerThreadId, allowed]) =>
    Effect.gen(function* () {
      const seen: Array<ScopedVerifyInput> = [];
      const layer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
        mockThreadManagement,
        mockProject,
        mockSettings,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          verify: (input) =>
            Effect.sync(() => {
              seen.push(input);
              return {
                passed: true,
                exitCode: 0,
                durationMs: 12,
                command: "vp test run apps/server/src/ws.test.ts",
                counts: { total: 1, passed: 1, failed: 0, skipped: 0, errors: 0, warnings: 0 },
                failures: [],
                truncated: false,
              };
            }),
        }),
      );

      const outcome = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", {
            mode: "test",
            files: [TrimmedNonEmptyString.make("apps/server/src/ws.test.ts")],
            testName: TrimmedNonEmptyString.make("handles ping"),
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerThreadId)),
      );

      if (!allowed) {
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome)) {
          expect(outcome.failure).toMatchObject({ code: "capability_denied" });
        }
        expect(seen).toHaveLength(0);
      } else {
        expect(Result.isSuccess(outcome)).toBe(true);
        if (Result.isSuccess(outcome)) {
          expect(seen).toHaveLength(1);
          expect(seen[0]).toMatchObject({
            mode: "test",
            cwd: "/workspace/verify-repo",
            files: ["apps/server/src/ws.test.ts"],
            testName: "handles ping",
          });
          expect(seen[0]?.maxBytes).toBe(16_384);
          expect(outcome.success.result).toMatchObject({ passed: true, exitCode: 0 });
        }
      }
    }),
);

it.effect("ec_verify applies ACP_INLINE_CAP_BYTES for ACP callers and maps errors", () =>
  Effect.gen(function* () {
    const seen: Array<ScopedVerifyInput> = [];

    const runWith = (
      providerInstanceId: ProviderInstanceId,
      params: { readonly mode: "lint"; readonly cursor?: typeof TrimmedNonEmptyString.Type },
    ) => {
      const layer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
        threadManagementFor(providerInstanceId),
        mockProject,
        mockSettings,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          verify: (input) =>
            input.cursor === "bad"
              ? Effect.fail(
                  new ReviewVerificationError({
                    operation: "ReviewVerificationService.verify.invalidInput",
                    detail: 'Invalid pagination cursor "bad".',
                  }),
                )
              : Effect.sync(() => {
                  seen.push(input);
                  return {
                    passed: true,
                    exitCode: 0,
                    durationMs: 5,
                    command: "vp lint --format json",
                    counts: { total: 0, passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 },
                    failures: [],
                    truncated: false,
                  };
                }),
        }),
      );
      return Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", params)
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(coderThreadId, providerInstanceId),
        ),
      );
    };

    const acpDirect = yield* runWith(ProviderInstanceId.make("antigravity"), { mode: "lint" });
    const acpConfigured = yield* runWith(ProviderInstanceId.make("devin"), { mode: "lint" });
    const invalid = yield* runWith(ProviderInstanceId.make("codex"), {
      mode: "lint",
      cursor: TrimmedNonEmptyString.make("bad"),
    });

    expect(Result.isSuccess(acpDirect)).toBe(true);
    expect(Result.isSuccess(acpConfigured)).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.maxBytes).toBe(ACP_INLINE_CAP_BYTES);
    expect(seen[1]?.maxBytes).toBe(ACP_REGISTRY_INLINE_CAP_BYTES);
    expect(Result.isFailure(invalid)).toBe(true);
    if (Result.isFailure(invalid)) {
      expect(invalid.failure).toMatchObject({
        code: "invalid_request",
        message: 'Invalid pagination cursor "bad".',
      });
    }
  }),
);

it.effect.each(
  verifyDiffCallerLimits.flatMap(([instance, capBytes]) => [
    [instance, capBytes, Math.floor(ACP_REGISTRY_INLINE_CAP_BYTES * 1.2)] as const,
    [instance, capBytes, 20_000] as const,
  ]),
)(
  "ec_verify bounds a %s typed failure to %d bytes (detail %d bytes)",
  ([instance, capBytes, size]) =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make(instance);
      const detail = "Rejected path: " + "x".repeat(size);
      const outcome = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", { mode: "lint" })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
            threadManagementFor(providerInstanceId),
            mockProject,
            mockSettings,
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ReviewVerificationService.ReviewVerificationService)({
              verify: () =>
                Effect.fail(
                  new ReviewVerificationError({
                    operation: "ReviewVerificationService.verify.invalidInput",
                    detail,
                  }),
                ),
            }),
          ),
        ),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(coderThreadId, providerInstanceId),
        ),
      );

      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) {
        const bytes = Buffer.byteLength(JSON.stringify(outcome.failure), "utf8");
        expect(bytes).toBeLessThanOrEqual(capBytes);
        const fits = size + 200 < capBytes;
        expect(outcome.failure).toMatchObject({
          code: "invalid_request",
          message: fits
            ? detail
            : "Verification failed. Error details exceed the inline response limit.",
        });
      }
    }),
);

it.effect("ec_verify enforces full-access mode and workspace cwd containment", () =>
  Effect.gen(function* () {
    const seen: Array<ScopedVerifyInput> = [];
    const baseLayer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      mockThreadManagement,
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verify: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return {
              passed: true,
              exitCode: 0,
              durationMs: 1,
              command: "vp run typecheck",
              counts: { total: 0, passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 },
              failures: [],
              truncated: false,
            };
          }),
      }),
    );

    const escaped = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify", {
          mode: "typecheck",
          cwd: TrimmedNonEmptyString.make("../outside"),
        })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(baseLayer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
    );
    expect(Result.isFailure(escaped)).toBe(true);
    if (Result.isFailure(escaped)) {
      expect(escaped.failure).toMatchObject({ code: "capability_denied" });
    }

    const planLayer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed({ ...shellFor(threadId), interactionMode: "plan" as const }),
        getThreadRecords: (threadId) =>
          Effect.succeed(
            idleThreadProjection({ ...shellFor(threadId), interactionMode: "plan" as const }),
          ),
        getProjectThreadRecords: (input) =>
          Effect.succeed(
            idleThreadProjection({
              ...shellFor(input.threadId),
              interactionMode: "plan" as const,
            }),
          ),
      }),
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({}),
    );
    const planDenied = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify", { mode: "typecheck" })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(planLayer),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        scopeFor(orchestratorThreadId),
      ),
    );
    expect(Result.isFailure(planDenied)).toBe(true);
    if (Result.isFailure(planDenied)) {
      expect(planDenied.failure).toMatchObject({ code: "capability_denied" });
    }
    expect(seen).toHaveLength(0);
  }),
);

it.effect("ec_verify and ec_verify_diff admit delegated worktree cwds only", () =>
  Effect.gen(function* () {
    const worktreeCwd = "/workspace/verify-worktree-coder";
    const deletedCwd = "/workspace/verify-worktree-deleted";
    const worktreeShellFor = (threadId: ThreadId) => {
      const base = shellFor(threadId);
      if (threadId === coderThreadId) return { ...base, worktreePath: worktreeCwd };
      if (threadId === deletedWorkerThreadId) {
        return {
          ...base,
          worktreePath: deletedCwd,
          deletedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        };
      }
      return base;
    };
    const worktreeSubagents: ReadonlyArray<OrchestrationV2Subagent> = [
      ...delegatedSubagentRecords,
      {
        id: NodeId.make("task-deleted"),
        threadId: orchestratorThreadId,
        childThreadId: deletedWorkerThreadId,
        origin: "app_owned",
        prompt: taskPrompt({ role: "implementation", task: "Verify changes." }),
      } as OrchestrationV2Subagent,
    ];

    const seenDiffs: Array<ReviewVerifyDiffInput> = [];
    const seenVerifies: Array<ScopedVerifyInput> = [];
    const layer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed(worktreeShellFor(threadId)),
        getThreadRecords: (threadId, _fields, filter) =>
          Effect.succeed({
            ...idleThreadProjection(worktreeShellFor(threadId)),
            subagents:
              threadId === orchestratorThreadId
                ? worktreeSubagents.filter(
                    (task) =>
                      task.childThreadId !== null &&
                      filter?.subagentChildThreadIds?.includes(task.childThreadId) === true,
                  )
                : [],
          }),
        getProjectThreadRecords: (input) =>
          Effect.succeed({
            ...idleThreadProjection(worktreeShellFor(input.threadId)),
            subagents: input.threadId === orchestratorThreadId ? worktreeSubagents : [],
          }),
      }),
      mockProject,
      mockSettings,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ReviewVerificationService.ReviewVerificationService)({
        verifyDiff: (input) =>
          Effect.sync(() => {
            seenDiffs.push(input);
            return {
              runId: input.runId,
              cwd: input.cwd,
              status: "passed" as const,
              startedAt: "2026-11-22T00:00:00.000Z",
              completedAt: "2026-11-22T00:00:01.000Z",
              checks: [],
              diagnostics: [],
              truncated: false,
            };
          }),
        verify: (input) =>
          Effect.sync(() => {
            seenVerifies.push(input);
            return {
              passed: true,
              exitCode: 0,
              durationMs: 1,
              command: "vp test run file.test.ts",
              counts: { total: 1, passed: 1, failed: 0, skipped: 0, errors: 0, warnings: 0 },
              failures: [],
              truncated: false,
            };
          }),
      }),
    );

    const runDiff = (cwd: string) =>
      Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", { cwd: TrimmedNonEmptyString.make(cwd) })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );

    // A reviewer reaches the coder's delegated worktree, but not deleted
    // worktrees or unrelated paths.
    const allowed = yield* runDiff(worktreeCwd);
    expect(Result.isSuccess(allowed)).toBe(true);
    expect(seenDiffs).toHaveLength(1);
    expect(seenDiffs[0]?.cwd).toMatch(/verify-worktree-coder$/);

    for (const deniedCwd of [deletedCwd, "/untrusted/path"]) {
      const denied = yield* runDiff(deniedCwd);
      expect(Result.isFailure(denied)).toBe(true);
      if (Result.isFailure(denied)) {
        expect(denied.failure).toMatchObject({ code: "capability_denied" });
      }
    }
    expect(seenDiffs).toHaveLength(1);

    const verified = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify", {
          mode: "test",
          cwd: TrimmedNonEmptyString.make(worktreeCwd),
        })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(reviewerThreadId)),
    );
    expect(Result.isSuccess(verified)).toBe(true);
    expect(seenVerifies).toHaveLength(1);
    expect(seenVerifies[0]?.cwd).toMatch(/verify-worktree-coder$/);

    const coderMainCheckoutDenied = yield* Effect.gen(function* () {
      const built = yield* ReviewToolkit;
      return yield* built
        .handle("ec_verify", {
          mode: "test",
          cwd: TrimmedNonEmptyString.make("/workspace/verify-repo"),
        })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.result,
        );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
    );
    expect(Result.isFailure(coderMainCheckoutDenied)).toBe(true);
    if (Result.isFailure(coderMainCheckoutDenied)) {
      expect(coderMainCheckoutDenied.failure).toMatchObject({ code: "capability_denied" });
    }
    expect(seenVerifies).toHaveLength(1);
  }),
);

it.effect(
  "assertVerificationAccess and review handlers allow live read-only independentReviewer while denying inspector and non-reviewer read-only threads",
  () =>
    Effect.gen(function* () {
      const seenDiffOptions: Array<
        ReviewVerificationService.VerificationProtocolOptions | undefined
      > = [];
      const seenVerifyOptions: Array<
        ReviewVerificationService.VerificationProtocolOptions | undefined
      > = [];

      const modeShellFor = (
        threadId: ThreadId,
        overrides?: Partial<ReturnType<typeof shellFor>>,
      ) => ({
        ...shellFor(threadId),
        ...overrides,
      });

      const makeModeLayer = (
        shellOverrideByThread: ReadonlyMap<ThreadId, Partial<ReturnType<typeof shellFor>>>,
      ) => {
        const getShell = (threadId: ThreadId) =>
          modeShellFor(threadId, shellOverrideByThread.get(threadId));
        return Layer.mergeAll(
          McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) => Effect.succeed(getShell(threadId)),
            getThreadRecords: (threadId, _fields, filter) =>
              Effect.succeed({
                ...idleThreadProjection(getShell(threadId)),
                subagents:
                  threadId === orchestratorThreadId
                    ? delegatedSubagentRecords.filter(
                        (task) =>
                          task.childThreadId !== null &&
                          filter?.subagentChildThreadIds?.includes(task.childThreadId) === true,
                      )
                    : [],
              }),
            getProjectThreadRecords: (input) =>
              Effect.succeed({
                ...idleThreadProjection(getShell(input.threadId)),
                subagents: input.threadId === orchestratorThreadId ? delegatedSubagentRecords : [],
              }),
          }),
          mockProject,
          mockSettings,
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ReviewVerificationService.ReviewVerificationService)({
            verifyDiff: (input, options) =>
              Effect.sync(() => {
                seenDiffOptions.push(options);
                return {
                  runId: input.runId,
                  cwd: input.cwd,
                  status: "passed" as const,
                  startedAt: "2026-11-22T00:00:00.000Z",
                  completedAt: "2026-11-22T00:00:01.000Z",
                  checks: [],
                  diagnostics: [],
                  truncated: false,
                };
              }),
            verify: (_input, options) =>
              Effect.sync(() => {
                seenVerifyOptions.push(options);
                return {
                  passed: true,
                  exitCode: 0,
                  durationMs: 1,
                  command: "vp test run apps/server/src/ok.test.ts",
                  counts: { total: 1, passed: 1, failed: 0, skipped: 0, errors: 0, warnings: 0 },
                  failures: [],
                  truncated: false,
                };
              }),
          }),
        );
      };

      const readOnlyLayer = makeModeLayer(
        new Map([
          [reviewerThreadId, { runtimeMode: "approval-required", interactionMode: "plan" }],
          [coderThreadId, { runtimeMode: "approval-required", interactionMode: "default" }],
          [inspectorThreadId, { runtimeMode: "full-access", interactionMode: "default" }],
        ]),
      );

      // Read-only independentReviewer succeeds on both ec_verify_diff and ec_verify
      const reviewerDiff = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", {})
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(readOnlyLayer),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );
      expect(Result.isSuccess(reviewerDiff)).toBe(true);
      expect(seenDiffOptions[0]?.isIndependentReviewer).toBe(true);

      const reviewerVerify = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", { mode: "lint" })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(readOnlyLayer),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );
      expect(Result.isSuccess(reviewerVerify)).toBe(true);
      expect(seenVerifyOptions[0]?.isIndependentReviewer).toBe(true);

      // Non-reviewer read-only Coder thread is still denied
      const readOnlyCoder = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", { mode: "lint" })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(readOnlyLayer),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
      );
      expect(Result.isFailure(readOnlyCoder)).toBe(true);
      if (Result.isFailure(readOnlyCoder)) {
        expect(readOnlyCoder.failure).toMatchObject({ code: "capability_denied" });
      }

      // Leaf Inspector is denied directly by assertVerificationAccess even in full-access/default
      const inspectorDirect = yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const shell = yield* threads.getThreadShell(inspectorThreadId);
        return yield* assertVerificationAccess(
          {
            scope: scopeFor(inspectorThreadId),
            threads,
            caller: shell ?? undefined,
            limits: { runtimeMode: "full-access", interactionMode: "default" },
          },
          "Verification denied.",
        ).pipe(Effect.result);
      }).pipe(Effect.provide(readOnlyLayer));
      expect(Result.isFailure(inspectorDirect)).toBe(true);
      if (Result.isFailure(inspectorDirect)) {
        expect(inspectorDirect.failure).toMatchObject({ code: "capability_denied" });
      }

      // Settled independentReviewer without active run is denied with parent_not_active
      const settledReviewerLayer = makeModeLayer(
        new Map([
          [
            reviewerThreadId,
            { runtimeMode: "approval-required", interactionMode: "plan", activeRunId: null },
          ],
        ]),
      );
      const settledReviewer = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", { mode: "lint" })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(settledReviewerLayer),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );
      expect(Result.isFailure(settledReviewer)).toBe(true);
      if (Result.isFailure(settledReviewer)) {
        expect(settledReviewer.failure).toMatchObject({ code: "parent_not_active" });
      }
    }),
);

it.effect(
  "ec_verify_diff allows custom verifyCmd overrides and does not mutate Coder retries for independentReviewer while keeping non-reviewers and candidate mode pinned",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-review-handler-base-" });
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-review-handler-ws-" });
      const workspaceRoot = path.join(workspaceDir, "node_modules");
      const original = path.join(workspaceDir, "original");
      const replacement = path.join(workspaceDir, "replacement");
      const originalRoot = path.join(original, "node_modules");
      const replacementRoot = path.join(replacement, "node_modules");
      yield* fs.makeDirectory(originalRoot, { recursive: true });
      yield* fs.makeDirectory(replacementRoot, { recursive: true });
      const originalCanonicalRoot = yield* fs.realPath(originalRoot);
      const replacementCanonicalRoot = yield* fs.realPath(replacementRoot);
      const linkCheckout = (sourceRoot: string) =>
        linkWorktreeNodeModules({ sourceRoot, worktreePath: workspaceDir }).pipe(
          Effect.provideService(HostProcess.Platform, HostProcess.Platform.defaultValue()),
        );
      const retargetCheckout = (sourceRoot: string) =>
        fs.remove(workspaceRoot).pipe(Effect.andThen(linkCheckout(sourceRoot)));
      const alternateRoot = path.join(workspaceDir, "physical");
      yield* fs.makeDirectory(alternateRoot);
      const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir);

      const pinnedSpec = {
        text: "Verify protocol gate",
        status: "in_progress" as const,
        owner: "Coder",
        root: workspaceRoot,
        baseSha: "1".repeat(40),
        files: ["apps/server/src/demo.ts"],
        verifyCmd: "vp test run apps/server/src/demo.test.ts",
      };
      const legacyItem = { ...pinnedSpec, id: TrimmedNonEmptyString.make("item-verify-gate") };
      const physicalSpec = { ...pinnedSpec, root: alternateRoot, status: "pending" as const };
      const { seededScope, otherScope, pinnedId, siblingId } = yield* Effect.gen(function* () {
        const otherScope = yield* teamScratchpadScope(otherTeamThreadId);
        yield* mutateTeamChecklist(otherScope, { action: "set", items: [legacyItem] });
        yield* linkCheckout(original);
        expect((yield* fs.lstat(workspaceRoot)).type).toBe("SymbolicLink");
        expect(yield* fs.realPath(workspaceRoot)).toBe(originalCanonicalRoot);
        const scope = yield* teamScratchpadScope(orchestratorThreadId);
        const { items } = yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [pinnedSpec, physicalSpec],
          authorizedCandidateRoots: new Map([
            [workspaceRoot, originalCanonicalRoot],
            [alternateRoot, yield* fs.realPath(alternateRoot)],
          ]),
        });
        const pinnedId = items[0]!.id;
        const siblingId = items[1]!.id;
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("task-reviewer-1"),
          childThreadId: reviewerThreadId,
          checklistItemId: pinnedId,
          ownerRole: "review",
          baseSha: null,
        });
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("task-coder-1"),
          childThreadId: coderThreadId,
          checklistItemId: pinnedId,
          ownerRole: "implementation",
          baseSha: null,
        });
        return { seededScope: scope, otherScope, pinnedId, siblingId };
      }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));
      const pinnedItem = { ...pinnedSpec, id: TrimmedNonEmptyString.make(pinnedId) };
      const siblingItem = TrimmedNonEmptyString.make(siblingId);
      const physicalItem = { ...physicalSpec, id: siblingItem };

      const seen: Array<{
        readonly input: ReviewVerifyDiffInput;
        readonly options: ReviewVerificationService.VerificationProtocolOptions | undefined;
      }> = [];
      const candidateDispatches: Array<ReviewVerificationService.CandidateBinding | undefined> = [];
      const evidenceDispatches: Array<ReviewVerificationService.CandidateBinding> = [];

      const services = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            id === projectId
              ? Effect.succeedSome({
                  id: projectId,
                  title: "Verify Project",
                  workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-23T00:00:00.000Z",
                  updatedAt: "2026-10-23T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        ServerSettings.ServerSettingsService.layerTest({
          additionalWorkspaceRoots: [alternateRoot],
          providerInstances,
        }),
        configLayer.pipe(Layer.provideMerge(NodeServices.layer)),
        NodeCrypto.layer,
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          verifyDiff: (input, options) => {
            if (input.candidate !== undefined) {
              candidateDispatches.push(options?.candidateBinding);
              return ReviewVerificationService.verifyCandidateDiff(
                input,
                options?.candidateBinding,
              );
            }
            return Effect.sync(() => {
              seen.push({ input, options });
              return {
                runId: input.runId,
                cwd: input.cwd,
                status: "failed" as const,
                startedAt: "2026-11-22T00:00:00.000Z",
                completedAt: "2026-11-22T00:00:01.000Z",
                checks: [],
                diagnostics: [],
                truncated: false,
              };
            });
          },
          readCandidateEvidence: (input, binding) => {
            evidenceDispatches.push(binding);
            return ReviewVerificationService.readCandidateEvidence(input, binding);
          },
        }),
      );

      const layerFor = (providerInstanceId = ProviderInstanceId.make("codex")) =>
        Layer.merge(services, threadManagementFor(providerInstanceId));
      const layer = layerFor();
      const runDiff = (
        callerId: ThreadId,
        verifyCmd?: string,
        checklistItemId: string = pinnedItem.id,
      ) =>
        Effect.gen(function* () {
          const built = yield* ReviewToolkit;
          return yield* built
            .handle("ec_verify_diff", {
              checklistItemId: TrimmedNonEmptyString.make(checklistItemId),
              ...(verifyCmd !== undefined
                ? { verifyCmd: TrimmedNonEmptyString.make(verifyCmd) }
                : {}),
            })
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.result,
            );
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerId)),
        );

      const selected = { commit: "a".repeat(40), profileDigest: "b".repeat(64) };
      const savedResult = verifyDiffResult(550, 60);
      const artifact = Buffer.from(savedResult.checks[0]!.logTail!, "utf8");
      const artifactDigest = candidateSha256(artifact);
      const candidateReceipt: CandidateReceipt = {
        id: "c".repeat(64),
        inputId: "d".repeat(64),
        checklistItemId: pinnedItem.id,
        baseCommit: pinnedItem.baseSha,
        ...selected,
        tree: "f".repeat(40),
        checks: { verify_cmd: { stdout: artifactDigest } },
      };
      const replay = { receiptId: candidateReceipt.id };
      const candidateInput = { checklistItemId: pinnedItem.id, candidate: selected };
      type CandidateBinding = ReviewVerificationService.CandidateBinding;
      let storedPolicyHash: CandidateBinding["policyHash"] | undefined;
      const verificationCalls: CandidateBinding[] = [];
      const receiptLookups: CandidateBinding[] = [];
      const artifactReads: CandidateBinding[] = [];
      const backend = ReviewVerificationService.CandidateVerificationBackend.of({
        verify: (binding, selector, runId) =>
          Effect.sync(() => {
            verificationCalls.push(binding);
            expect(binding).toMatchObject({
              teamScope: { teamThreadId: orchestratorThreadId },
              baseCommit: pinnedItem.baseSha,
            });
            if (binding.callerThreadId === orchestratorThreadId) {
              expect(binding).toMatchObject({
                command: pinnedItem.verifyCmd,
                authority: "select-and-replay",
              });
              storedPolicyHash = binding.policyHash;
              expect(selector).toEqual(selected);
            } else {
              expect(binding.callerThreadId).toBe(reviewerThreadId);
              expect(binding.authority).toBe("replay");
              expect(selector).toEqual(replay);
            }
            return {
              ...savedResult,
              runId,
              cwd: TrimmedNonEmptyString.make(binding.root),
              candidateReceipt: { ...candidateReceipt, checklistItemId: binding.checklistItemId },
            };
          }),
        readReceipt: (binding) =>
          Effect.sync(() => {
            receiptLookups.push(binding);
            return storedPolicyHash === undefined
              ? undefined
              : {
                  teamThreadId: orchestratorThreadId,
                  ...(binding.teamScope.teamThreadId === otherTeamThreadId
                    ? {
                        // Match every field except the owner to isolate the team check.
                        receipt: { ...candidateReceipt, checklistItemId: binding.checklistItemId },
                        policyHash: binding.policyHash,
                      }
                    : { receipt: candidateReceipt, policyHash: storedPolicyHash }),
                };
          }),
        readArtifactPage: (binding, input) =>
          Effect.sync(() => {
            artifactReads.push(binding);
            expect(binding.teamScope.teamThreadId).toBe(orchestratorThreadId);
            expect(input).toMatchObject({ receiptId: replay.receiptId, artifactDigest });
            const start = input.offset ?? 0;
            const end = start + CANDIDATE_EVIDENCE_PAGE_BYTES;
            return {
              bytesBase64: artifact.subarray(start, end).toString("base64"),
              nextOffset: end < artifact.length ? end : null,
              sha256: artifactDigest,
            };
          }),
      });

      const runCandidate = (
        callerId: ThreadId,
        input: Partial<
          Pick<
            ReviewVerifyDiffInput,
            "checklistItemId" | "candidate" | "paths" | "cwd" | "verifyCmd"
          >
        >,
        providerInstanceId = ProviderInstanceId.make("codex"),
      ) =>
        Effect.gen(function* () {
          const built = yield* ReviewToolkit;
          return yield* built
            .handle("ec_verify_diff", input)
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.result,
            );
        }).pipe(
          Effect.provide(layerFor(providerInstanceId)),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scopeFor(callerId, providerInstanceId),
          ),
        );

      const unavailableCandidate = yield* runCandidate(orchestratorThreadId, candidateInput);
      expect(unavailableCandidate).toMatchObject({
        failure: {
          message: expect.stringContaining("Immutable candidate verification is unavailable"),
        },
      });

      const invalid = yield* runCandidate(orchestratorThreadId, { ...candidateInput, paths: [] });
      expect(invalid).toMatchObject({ failure: { code: "invalid_request" } });
      const beforeCandidateVerifyCmdCalls = verificationCalls.length;
      const beforeCandidateVerifyCmdSeen = seen.length;
      const reviewerCandidateWithVerifyCmd = yield* runCandidate(reviewerThreadId, {
        checklistItemId: pinnedItem.id,
        candidate: replay,
        verifyCmd: TrimmedNonEmptyString.make("echo custom"),
      });
      expect(reviewerCandidateWithVerifyCmd).toMatchObject({
        failure: { code: "invalid_request" },
      });
      const orchestratorCandidateWithVerifyCmd = yield* runCandidate(orchestratorThreadId, {
        ...candidateInput,
        verifyCmd: TrimmedNonEmptyString.make("echo custom"),
      });
      expect(orchestratorCandidateWithVerifyCmd).toMatchObject({
        failure: { code: "invalid_request" },
      });
      expect(verificationCalls).toHaveLength(beforeCandidateVerifyCmdCalls);
      expect(seen).toHaveLength(beforeCandidateVerifyCmdSeen);
      const wrongRoot = yield* runCandidate(orchestratorThreadId, {
        ...candidateInput,
        cwd: TrimmedNonEmptyString.make(baseDir),
      });
      expect(wrongRoot).toMatchObject({ failure: { code: "capability_denied" } });
      const selectCandidate = (checklistItemId = pinnedItem.id, callerId = orchestratorThreadId) =>
        runCandidate(callerId, { ...candidateInput, checklistItemId }).pipe(
          Effect.provideService(ReviewVerificationService.CandidateVerificationBackend, backend),
        );
      const denied = { failure: { code: "capability_denied" } };
      yield* retargetCheckout(replacement);
      expect(yield* fs.realPath(workspaceRoot)).toBe(replacementCanonicalRoot);
      expect(yield* selectCandidate()).toMatchObject(denied);
      expect(yield* selectCandidate(legacyItem.id, otherTeamThreadId)).toMatchObject(denied);
      expect(verificationCalls).toHaveLength(0);

      for (const removal of ["remove_item", "clear", "set"] as const) {
        const { revision } = yield* readTeamChecklist(otherScope);
        const removed = yield* mutateTeamChecklist(otherScope, {
          action: removal,
          id: legacyItem.id,
          items: [],
          expectedRevision: revision,
        });
        yield* mutateTeamChecklist(otherScope, {
          action: removal === "remove_item" ? "add" : "set",
          items: [legacyItem],
          expectedRevision: removed.revision,
          authorizedCandidateRoots: new Map([[workspaceRoot, replacementCanonicalRoot]]),
        });
        expect(
          yield* readTeamChecklist(otherScope, { candidateItemId: legacyItem.id }),
        ).not.toHaveProperty("candidateSource");
        expect(yield* selectCandidate(legacyItem.id, otherTeamThreadId)).toMatchObject(denied);
      }
      const sourceRead = { candidateItemId: pinnedItem.id, strict: true };
      const beforeRemoval = yield* readTeamChecklist(seededScope, sourceRead);
      expect(beforeRemoval.candidateSource).toMatchObject({ root: originalCanonicalRoot });
      const removed = yield* mutateTeamChecklist(seededScope, {
        action: "remove_item",
        id: pinnedItem.id,
        expectedRevision: beforeRemoval.revision,
      });
      const reopenedScope = yield* teamScratchpadScope(orchestratorThreadId).pipe(
        Effect.provide(configLayer),
      );
      yield* mutateTeamChecklist(reopenedScope, {
        action: "set",
        items: [pinnedItem, physicalItem],
        expectedRevision: removed.revision,
        authorizedCandidateRoots: new Map([[workspaceRoot, replacementCanonicalRoot]]),
      });
      expect((yield* readTeamChecklist(reopenedScope, sourceRead)).candidateSource).toEqual(
        beforeRemoval.candidateSource,
      );
      expect(yield* selectCandidate()).toMatchObject(denied);
      expect(verificationCalls).toHaveLength(0);

      yield* retargetCheckout(original);
      const selectedResult = Result.getOrThrow(yield* selectCandidate());
      const selectedValue = expectFittedEvidence(selectedResult.result, savedResult, 16_384);
      expect(selectedValue.candidateReceipt).toEqual(candidateReceipt);
      expect(verificationCalls).toMatchObject([{ root: originalCanonicalRoot }]);
      expect(candidateDispatches.at(-1)).toEqual(verificationCalls.at(-1));
      const parity = yield* readTeamChecklist(seededScope, {
        candidateItemId: pinnedItem.id,
        strict: true,
      });
      const parityItem = parity.items.find((entry) => entry.id === pinnedItem.id);
      expect(storedPolicyHash).toBe(
        candidatePolicyHash({
          teamThreadId: orchestratorThreadId,
          checklistItemId: pinnedItem.id,
          configuredRoot: parityItem?.root ?? "",
          root: parity.candidateSource?.root ?? "",
          sourceDirectoryId: parity.candidateSource?.directoryId ?? "",
          baseCommit: parityItem?.baseSha ?? "",
          command: parityItem?.verifyCmd ?? "",
          text: parityItem?.text ?? "",
          acceptanceCriteria: parityItem?.acceptanceCriteria,
          files: parityItem?.files,
        }),
      );
      const substitute = yield* runCandidate(reviewerThreadId, {
        checklistItemId: siblingItem,
        candidate: replay,
      });
      expect(substitute).toMatchObject({ failure: { code: "capability_denied" } });
      const reviewerSelection = yield* runCandidate(reviewerThreadId, candidateInput);
      expect(reviewerSelection).toMatchObject({ failure: { code: "capability_denied" } });
      for (const [instance, capBytes] of verifyDiffCallerLimits) {
        const replayResult = yield* runCandidate(
          reviewerThreadId,
          {
            checklistItemId: pinnedItem.id,
            candidate: replay,
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
          },
          ProviderInstanceId.make(instance),
        ).pipe(
          Effect.provideService(ReviewVerificationService.CandidateVerificationBackend, backend),
        );
        const value = expectFittedEvidence(
          Result.getOrThrow(replayResult).result,
          savedResult,
          capBytes,
        );
        expect(value.candidateReceipt).toEqual(candidateReceipt);
      }
      expect(seen).toHaveLength(0);

      const readEvidence = (
        callerId: ThreadId,
        digest: string,
        checklistItemId = pinnedItem.id,
        offset = 0,
      ) =>
        Effect.gen(function* () {
          const built = yield* ReviewToolkit;
          return yield* built
            .handle("ec_candidate_evidence", {
              checklistItemId,
              receiptId: replay.receiptId,
              artifactDigest: digest,
              offset,
            })
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.result,
            );
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerId)),
          Effect.provideService(ReviewVerificationService.CandidateVerificationBackend, backend),
        );

      const readPage = (offset: number) =>
        readEvidence(reviewerThreadId, artifactDigest, pinnedItem.id, offset).pipe(
          Effect.map((outcome) => Result.getOrThrow(outcome).result),
          Effect.flatMap(decodeCandidateEvidencePage),
        );
      const first = yield* readPage(0);
      expect(first.nextOffset).toBe(CANDIDATE_EVIDENCE_PAGE_BYTES);
      const last = yield* readPage(first.nextOffset!);
      expect(last.nextOffset).toBeNull();
      const recovered = Buffer.concat(
        [first, last].map((page) => Buffer.from(page.bytesBase64, "base64")),
      );
      expect(recovered.toString("utf8")).toBe(savedResult.checks[0]!.logTail);
      expect(candidateSha256(recovered)).toBe(artifactDigest);
      expect(evidenceDispatches.at(-1)).toMatchObject({
        callerThreadId: reviewerThreadId,
        authority: "replay",
        policyHash: storedPolicyHash,
      });
      const lookupStart = receiptLookups.length;
      expect(yield* readEvidence(reviewerThreadId, "0".repeat(64))).toMatchObject(denied);
      expect(yield* readEvidence(otherTeamThreadId, artifactDigest, legacyItem.id)).toMatchObject(
        denied,
      );
      expect(receiptLookups.slice(lookupStart)).toMatchObject([
        { teamScope: { teamThreadId: orchestratorThreadId }, checklistItemId: pinnedItem.id },
      ]);

      const foreign = yield* mutateTeamChecklist(otherScope, {
        action: "add",
        items: [{ ...pinnedSpec, status: "pending" }],
        authorizedCandidateRoots: new Map([[workspaceRoot, originalCanonicalRoot]]),
      });
      const foreignId = TrimmedNonEmptyString.make(foreign.items[1]!.id);
      const foreignLookupStart = receiptLookups.length;
      expect(yield* readEvidence(otherTeamThreadId, artifactDigest, foreignId)).toMatchObject(
        denied,
      );
      expect(receiptLookups.slice(foreignLookupStart)).toMatchObject([
        {
          teamScope: { teamThreadId: otherTeamThreadId },
          checklistItemId: foreignId,
          root: originalCanonicalRoot,
        },
      ]);
      const authorizedRead = {
        teamScope: { teamThreadId: orchestratorThreadId },
        checklistItemId: pinnedItem.id,
      };
      expect(artifactReads).toMatchObject([authorizedRead, authorizedRead]);

      const decodeSelector = Schema.decodeUnknownOption(CandidateSelector);
      expect(decodeSelector({ ...selected, ...replay })._tag).toBe("None");
      expect(decodeSelector({ ...selected, commit: "HEAD" })._tag).toBe("None");
      expect(decodeSelector({ ...replay, commit: "HEAD" })._tag).toBe("None");
      expect(decodeSelector({ ...replay, baseRef: "HEAD" })._tag).toBe("None");
      expect(decodeSelector({ ...replay, profileDigest: selected.profileDigest })._tag).toBe(
        "None",
      );

      // Reviewer CAN override verifyCmd to a custom command in live ec_verify_diff
      const customReviewerCmd = "vp test run apps/server/src/custom.test.ts";
      const reviewerOverride = yield* runDiff(reviewerThreadId, customReviewerCmd);
      expect(Result.isSuccess(reviewerOverride)).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.input.verifyCmd).toBe(customReviewerCmd);
      expect(seen[0]?.options?.isIndependentReviewer).toBe(true);
      expect(seen[0]?.options?.checklistItemId).toBe(pinnedItem.id);

      // Coder cannot override a pinned item.verifyCmd
      const coderOverride = yield* runDiff(coderThreadId, "echo hijacked");
      expect(Result.isFailure(coderOverride)).toBe(true);
      if (Result.isFailure(coderOverride)) {
        expect(coderOverride.failure).toMatchObject({ code: "capability_denied" });
      }

      // Reviewer omitting verifyCmd still runs the pinned item.verifyCmd
      const reviewerDefault = yield* runDiff(reviewerThreadId);
      expect(Result.isSuccess(reviewerDefault)).toBe(true);
      expect(seen).toHaveLength(2);
      expect(seen[1]?.input.verifyCmd).toBeUndefined();
      expect(seen[1]?.options?.checklistVerifyCmd).toBe(pinnedItem.verifyCmd);
      expect(seen[1]?.options?.isIndependentReviewer).toBe(true);
      expect(seen[1]?.options?.checklistItemId).toBe(pinnedItem.id);

      // Reviewer CAN pass a custom verifyCmd when the linked checklist item has no verifyCmd pinned
      const unpinnedId = TrimmedNonEmptyString.make("item-unpinned-reviewer-cmd");
      const { revision: beforeUnpinnedRevision } = yield* readTeamChecklist(seededScope).pipe(
        Effect.provide(NodeServices.layer),
      );
      yield* mutateTeamChecklist(seededScope, {
        action: "set",
        expectedRevision: beforeUnpinnedRevision,
        items: [
          pinnedItem,
          physicalItem,
          {
            id: unpinnedId,
            text: "Unpinned item for reviewer custom verifyCmd",
            status: "pending" as const,
            root: workspaceRoot,
            baseSha: "1".repeat(40),
            files: ["apps/server/src/demo.ts"],
          },
        ],
      }).pipe(Effect.provide(NodeServices.layer));
      const unpinnedCustomCmd = "vp test run apps/server/src/unpinned-custom.test.ts";
      const reviewerUnpinned = yield* runDiff(reviewerThreadId, unpinnedCustomCmd, unpinnedId);
      expect(Result.isSuccess(reviewerUnpinned)).toBe(true);
      expect(seen).toHaveLength(3);
      expect(seen[2]?.input.verifyCmd).toBe(unpinnedCustomCmd);
      expect(seen[2]?.options?.isIndependentReviewer).toBe(true);
      expect(seen[2]?.options?.checklistItemId).toBe(unpinnedId);

      // Checklist retry count was never mutated
      const checklistAfter = yield* readTeamChecklist(seededScope).pipe(
        Effect.provide(NodeServices.layer),
      );
      const itemAfter = checklistAfter.items.find((entry) => entry.id === pinnedItem.id);
      expect(itemAfter?.verificationRetryCount ?? 0).toBe(0);

      const policyChanges: ReadonlyArray<{
        readonly verifyCmd?: string;
        readonly root?: string;
        readonly text?: string;
      }> = [
        { verifyCmd: "vp test run other.test.ts" },
        { root: alternateRoot },
        { text: "Reworded pinned checklist item" },
      ];
      const outcomes = yield* Effect.forEach(policyChanges, (change) =>
        Effect.gen(function* () {
          const { revision } = yield* readTeamChecklist(seededScope);
          yield* mutateTeamChecklist(seededScope, {
            action: "set",
            expectedRevision: revision,
            items: [{ ...pinnedItem, ...change }, physicalItem],
          });
          const receiptLookupStart = receiptLookups.length;
          const replayOutcome = yield* runCandidate(reviewerThreadId, {
            checklistItemId: pinnedItem.id,
            candidate: replay,
            cwd: TrimmedNonEmptyString.make(change.root ?? workspaceRoot),
          }).pipe(
            Effect.provideService(ReviewVerificationService.CandidateVerificationBackend, backend),
          );
          const evidenceOutcome = yield* readEvidence(reviewerThreadId, artifactDigest);
          const lookups = receiptLookups.slice(receiptLookupStart);
          if (change.root === undefined) {
            const expectedBinding = {
              root: originalCanonicalRoot,
              command: change.verifyCmd ?? pinnedItem.verifyCmd,
            };
            expect(lookups).toMatchObject([expectedBinding, expectedBinding]);
            expect(lookups.every(({ policyHash }) => policyHash !== storedPolicyHash)).toBe(true);
          } else {
            expect(lookups).toHaveLength(0);
          }
          return { replayOutcome, evidenceOutcome };
        }),
      );
      const expected = { replayOutcome: denied, evidenceOutcome: denied };
      expect(outcomes).toMatchObject([expected, expected, expected]);

      const { revision } = yield* readTeamChecklist(seededScope);
      yield* mutateTeamChecklist(seededScope, {
        action: "set",
        expectedRevision: revision,
        items: [pinnedItem, physicalItem],
      });
      yield* retargetCheckout(replacement);
      expect(yield* fs.realPath(workspaceRoot)).toBe(replacementCanonicalRoot);
      const verificationCallCount = verificationCalls.length;
      expect(yield* selectCandidate()).toMatchObject(denied);
      expect(verificationCalls).toHaveLength(verificationCallCount);

      const retargetedLookupStart = receiptLookups.length;
      const retargetedReplay = yield* runCandidate(reviewerThreadId, {
        checklistItemId: pinnedItem.id,
        candidate: replay,
        cwd: TrimmedNonEmptyString.make(workspaceRoot),
      }).pipe(
        Effect.provideService(ReviewVerificationService.CandidateVerificationBackend, backend),
      );
      const retargetedEvidence = yield* readEvidence(reviewerThreadId, artifactDigest);
      expect(receiptLookups).toHaveLength(retargetedLookupStart);
      expect({
        replayOutcome: retargetedReplay,
        evidenceOutcome: retargetedEvidence,
      }).toMatchObject(expected);

      const alternateCanonicalRoot = yield* fs.realPath(alternateRoot);
      expect(yield* selectCandidate(siblingItem)).toMatchObject({
        success: { result: { candidateReceipt: { checklistItemId: siblingItem } } },
      });
      expect(verificationCalls.at(-1)).toMatchObject({
        root: alternateCanonicalRoot,
        checklistItemId: siblingItem,
      });
      const afterPhysicalSelection = verificationCalls.length;
      yield* fs.rename(alternateRoot, path.join(workspaceDir, "previous-physical"));
      yield* fs.makeDirectory(alternateRoot);
      expect(yield* fs.realPath(alternateRoot)).toBe(alternateCanonicalRoot);
      expect(yield* selectCandidate(siblingItem)).toMatchObject(denied);
      expect(verificationCalls).toHaveLength(afterPhysicalSelection);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_verify_diff surfaces checkout evidence only for the pinned full lead run on zero-dep Windows repos",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-review-int-base-" });
      const workspaceRoot = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "ec-review-int-ws-" }),
      );
      const baseTree = "1".repeat(40);
      const logoPath = path.join(workspaceRoot, "logo.svg");
      yield* fs.writeFileString(logoPath, "<svg></svg>\n");

      const chainedVerifyCmd = 'node -e "process.exit(0)" && node -e "process.exit(0)"';
      const failingVerifyCmd = 'node -e "process.exit(1)"';
      const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir);

      yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(orchestratorThreadId);
        yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            {
              id: "item-zerodep-win",
              text: "Verify SVG asset with chained node verifyCmd",
              status: "in_progress",
              owner: "Coder",
              files: [logoPath],
              verifyCmd: chainedVerifyCmd,
            },
            {
              id: "item-checkout-lead",
              text: "Verify lead checkout",
              files: ["logo.svg"],
              baseSha: baseTree,
              verifyCmd: chainedVerifyCmd,
            },
            {
              id: "item-zerodep-coder-fail",
              text: "Verify SVG asset with failing coder verifyCmd",
              status: "in_progress",
              owner: "Coder",
              files: [logoPath],
              verifyCmd: failingVerifyCmd,
            },
          ],
        });
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("task-reviewer-int"),
          childThreadId: reviewerThreadId,
          checklistItemId: "item-zerodep-win",
          ownerRole: "review",
          baseSha: null,
        });
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("task-coder-int"),
          childThreadId: coderThreadId,
          checklistItemId: "item-zerodep-coder-fail",
          ownerRole: "implementation",
          baseSha: null,
        });
      }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

      const spawns: Array<{
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly shell: unknown;
      }> = [];
      const mockSpawner = ChildProcessSpawner.make((command) => {
        let shouldFail = false;
        if (ChildProcess.isStandardCommand(command)) {
          const raw = command as unknown as {
            readonly command: string;
            readonly args: ReadonlyArray<unknown>;
            readonly options?: { readonly shell?: unknown };
          };
          spawns.push({
            command: raw.command,
            args: raw.args.map(String),
            shell: raw.options?.shell,
          });
          if (raw.command === "vp" || raw.command.endsWith("vp.cmd")) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
              }),
            );
          }
          shouldFail =
            raw.command.includes(failingVerifyCmd) ||
            raw.args.some(
              (arg) =>
                String(arg).includes(failingVerifyCmd) || String(arg).includes("process.exit(1)"),
            );
        }
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(202),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(shouldFail ? 1 : 0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(shouldFail ? "failed\n" : "ok\n")),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });

      const rawDiff = `:100644 100644 ${"2".repeat(40)} ${"0".repeat(40)} M\0logo.svg\0`;
      const diffText = [
        "diff --git a/logo.svg b/logo.svg",
        "--- a/logo.svg",
        "+++ b/logo.svg",
        "@@ -1,1 +1,2 @@",
        " <svg></svg>",
        "+<svg id='v2'></svg>",
      ].join("\n");

      const realVerifyLayer = ReviewVerificationService.layer.pipe(
        Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "C:\\Windows\\System32" })),
        Layer.provide(KnownWorkspaces.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () =>
              Effect.succeed([
                {
                  id: projectId,
                  title: "Verify Project",
                  workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-23T00:00:00.000Z",
                  updatedAt: "2026-10-23T00:00:00.000Z",
                },
              ]),
          }),
        ),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            listWorktreePaths: () => Effect.succeed([workspaceRoot]),
            listReviewChangedPaths: () =>
              Effect.succeed({
                worktreeRoot: workspaceRoot,
                files: ["logo.svg"],
              }),
            execute: ({ args }) => {
              let stdout: string | undefined;
              if (args.includes("--show-toplevel")) {
                stdout = workspaceRoot + "\n";
              } else if (
                args[0] === "rev-parse" &&
                (args.at(-1) === "HEAD^{tree}" ||
                  args.at(-1) === "HEAD" ||
                  args.at(-1) === `${baseTree}^{tree}`)
              ) {
                stdout = `${baseTree}\n`;
              } else if (args.includes("--raw") && args.includes(baseTree)) {
                stdout = args.includes("--patch") ? `${rawDiff}\0${diffText}\n` : rawDiff;
              } else if (args[0] === "ls-files" && args.includes("--stage")) {
                stdout = `100644 ${baseTree} 0\tlogo.svg\0`;
              } else if (args[0] === "ls-files" && args.includes("--others")) {
                stdout = "";
              }
              return Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(stdout === undefined ? 1 : 0),
                stdout: stdout ?? "",
                stderr: stdout === undefined ? "Unexpected Git command in verifier fixture" : "",
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            },
          }),
        ),
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, mockSpawner)),
        Layer.provide(mockSettings),
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      );

      const depsLayer = Layer.mergeAll(
        threadManagementFor(undefined, workspaceRoot),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            id === projectId
              ? Effect.succeedSome({
                  id: projectId,
                  title: "Verify Project",
                  workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-23T00:00:00.000Z",
                  updatedAt: "2026-10-23T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        mockSettings,
        configLayer.pipe(Layer.provideMerge(NodeServices.layer)),
        NodeCrypto.layer,
        realVerifyLayer,
      );
      const layer = McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer).pipe(
        Layer.provideMerge(depsLayer),
      );

      const noTrustedCaller = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* service
          .verifyDiff({
            runId: TrimmedNonEmptyString.make("untrusted-candidate"),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            threadId: reviewerThreadId,
            checklistItemId: TrimmedNonEmptyString.make("item-zerodep-win"),
            candidate: { receiptId: "a".repeat(64) },
          })
          .pipe(Effect.result);
      }).pipe(Effect.provide(depsLayer));
      expect(noTrustedCaller).toMatchObject({
        failure: { operation: "CandidateVerification.denied" },
      });
      expect(spawns).toHaveLength(0);

      const omittedVerifyDiff = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", {
            checklistItemId: TrimmedNonEmptyString.make("item-zerodep-win"),
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );

      expect(Result.isSuccess(omittedVerifyDiff)).toBe(true);
      if (Result.isSuccess(omittedVerifyDiff)) {
        const value = yield* decodeReviewVerifyDiffResult(omittedVerifyDiff.success.result);
        expect(value.status).toBe("passed");
        expect(value.checks.some((c) => c.source === "verify_cmd" && c.status === "passed")).toBe(
          true,
        );
        expect(value.checks.some((c) => c.source === "lint" && c.status === "skipped")).toBe(true);
        expect(value.diagnostics.some((d) => d.code === "out_of_scope_file")).toBe(false);
      }

      const explicitVerifyDiff = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", {
            checklistItemId: TrimmedNonEmptyString.make("item-zerodep-win"),
            verifyCmd: TrimmedNonEmptyString.make(chainedVerifyCmd),
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );

      expect(Result.isSuccess(explicitVerifyDiff)).toBe(true);
      expect(spawns.some((s) => s.command === "vp")).toBe(false);
      expect(spawns.filter((s) => s.command.includes(chainedVerifyCmd))).toHaveLength(2);

      for (const scenario of [
        { caller: orchestratorThreadId, input: {}, eligible: true },
        { caller: orchestratorThreadId, input: { scopedOnly: true }, eligible: false },
        {
          caller: orchestratorThreadId,
          input: { verifyCmd: TrimmedNonEmptyString.make(chainedVerifyCmd) },
          eligible: false,
        },
        { caller: reviewerThreadId, input: {}, eligible: false },
      ]) {
        const value = yield* Effect.gen(function* () {
          const toolkit = yield* ReviewToolkit;
          const response = yield* toolkit
            .handle("ec_verify_diff", {
              checklistItemId: TrimmedNonEmptyString.make("item-checkout-lead"),
              ...scenario.input,
            })
            .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
          return yield* decodeReviewVerifyDiffResult(response.result);
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scopeFor(scenario.caller),
          ),
        );
        if (scenario.eligible) {
          expect(value.checkoutEvidence).toMatchObject({
            baseSha: baseTree,
            freshness: "current",
            outcome: "passed",
          });
        } else {
          expect(value.checkoutEvidence).toBeUndefined();
        }
      }

      const lintOutcome = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify", { mode: "lint" })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );

      expect(Result.isSuccess(lintOutcome)).toBe(true);
      if (Result.isSuccess(lintOutcome)) {
        const value = yield* decodeScopedVerifyResult(lintOutcome.success.result);
        expect(value.passed).toBe(true);
        expect(value.exitCode).toBe(0);
        expect(value.counts.skipped).toBe(1);
        expect(value.failures).toEqual([]);
      }

      const scoped = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        const response = yield* built
          .handle("ec_verify_diff", {
            paths: [TrimmedNonEmptyString.make("logo.svg")],
            scopedOnly: true,
          })
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
        return yield* decodeReviewVerifyDiffResult(response.result);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
      );
      expect(scoped.status).toBe("passed");
      expect(scoped.checks).toContainEqual(
        expect.objectContaining({
          source: "verify_cmd",
          status: "skipped",
          exitCode: null,
        }),
      );

      const reviewerFailingVerifyDiff = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", {
            checklistItemId: TrimmedNonEmptyString.make("item-zerodep-win"),
            paths: [TrimmedNonEmptyString.make("logo.svg")],
            scopedOnly: true,
            verifyCmd: TrimmedNonEmptyString.make(failingVerifyCmd),
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );

      expect(Result.isSuccess(reviewerFailingVerifyDiff)).toBe(true);
      if (Result.isSuccess(reviewerFailingVerifyDiff)) {
        const value = yield* decodeReviewVerifyDiffResult(reviewerFailingVerifyDiff.success.result);
        expect(value.status).toBe("failed");
      }
      expect(
        spawns.some(
          (s) =>
            s.command.includes(failingVerifyCmd) ||
            s.args.some((arg) => arg.includes(failingVerifyCmd) || arg.includes("process.exit(1)")),
        ),
      ).toBe(true);

      const checklistAfterReviewerFail = yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(orchestratorThreadId);
        return yield* readTeamChecklist(scope);
      }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));
      const reviewerItemAfterFail = checklistAfterReviewerFail.items.find(
        (entry) => entry.id === "item-zerodep-win",
      );
      expect(reviewerItemAfterFail?.verificationRetryCount ?? 0).toBe(0);
      const coderItemAfterScope = checklistAfterReviewerFail.items.find(
        (entry) => entry.id === "item-zerodep-coder-fail",
      );
      expect(coderItemAfterScope?.verificationEvidence ?? []).toEqual([]);

      const coderFailingVerifyDiff = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", {
            checklistItemId: TrimmedNonEmptyString.make("item-zerodep-coder-fail"),
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.result,
          );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
      );

      expect(Result.isSuccess(coderFailingVerifyDiff)).toBe(true);
      if (Result.isSuccess(coderFailingVerifyDiff)) {
        const value = yield* decodeReviewVerifyDiffResult(coderFailingVerifyDiff.success.result);
        expect(value.status).toBe("failed");
      }

      const checklistAfterCoderFail = yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(orchestratorThreadId);
        return yield* readTeamChecklist(scope);
      }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));
      const coderItemAfterFail = checklistAfterCoderFail.items.find(
        (entry) => entry.id === "item-zerodep-coder-fail",
      );
      expect(coderItemAfterFail?.verificationRetryCount).toBe(1);

      yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(orchestratorThreadId);
        yield* mutateTeamChecklist(scope, {
          action: "set",
          expectedRevision: checklistAfterCoderFail.revision,
          items: checklistAfterCoderFail.items.map((item) =>
            item.id === "item-zerodep-win"
              ? { ...item, verifyCmd: 'ec_verify(mode="test", files=["logo.svg"])' }
              : item,
          ),
        });
      }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

      const spawnCount = spawns.length;
      const descriptorOutcome = yield* Effect.gen(function* () {
        const built = yield* ReviewToolkit;
        return yield* built
          .handle("ec_verify_diff", {})
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeFor(reviewerThreadId),
        ),
      );

      const descriptorResult = yield* decodeReviewVerifyDiffResult(descriptorOutcome.result);
      expect(descriptorResult.status).toBe("passed");
      expect(descriptorResult.checks).toContainEqual(
        expect.objectContaining({ source: "verify_cmd", status: "skipped", exitCode: null }),
      );
      expect(spawns).toHaveLength(spawnCount);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_candidate_evidence routes exclusively through ReviewVerificationService.readCandidateEvidence",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-cand-ev-base-" });
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-cand-ev-ws-" });
      const canonicalRoot = yield* fs.realPath(workspaceRoot);
      const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir);
      const baseSha = "1".repeat(40);
      const verifyCmd = "vp test run apps/server/src/demo.test.ts";
      const receiptId = "b".repeat(64);
      const artifactDigest = "c".repeat(64);
      const deniedDigest = "d".repeat(64);
      const corruptDigest = "e".repeat(64);

      const { itemId, policyHash } = yield* Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(orchestratorThreadId);
        const { items } = yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            {
              text: "Read evidence through ReviewVerificationService",
              status: "in_progress",
              owner: "Coder",
              root: workspaceRoot,
              baseSha,
              verifyCmd,
              files: ["apps/server/src/demo.ts"],
            },
          ],
          authorizedCandidateRoots: new Map([[workspaceRoot, canonicalRoot]]),
        });
        const id = TrimmedNonEmptyString.make(items[0]!.id);
        yield* recordTeamDelegatedTaskContext(scope, {
          taskId: NodeId.make("task-reviewer-evidence"),
          childThreadId: reviewerThreadId,
          checklistItemId: id,
          ownerRole: "review",
          baseSha,
        });
        const saved = yield* readTeamChecklist(scope, { strict: true, candidateItemId: id });
        const item = saved.items.find((entry) => entry.id === id)!;
        return {
          itemId: id,
          policyHash: candidatePolicyHash({
            teamThreadId: orchestratorThreadId,
            checklistItemId: id,
            configuredRoot: item.root!,
            root: saved.candidateSource!.root,
            sourceDirectoryId: saved.candidateSource!.directoryId,
            baseCommit: baseSha,
            command: verifyCmd,
            text: item.text,
            acceptanceCriteria: item.acceptanceCriteria,
            files: item.files,
          }),
        };
      }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

      const seenCalls: Array<{
        readonly input: {
          readonly checklistItemId: string;
          readonly receiptId: string;
          readonly artifactDigest: string;
          readonly offset?: number;
        };
        readonly binding: ReviewVerificationService.CandidateBinding;
      }> = [];

      const layer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
        mockThreadManagement,
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            id === projectId
              ? Effect.succeedSome({
                  id: projectId,
                  title: "Verify Project",
                  workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-23T00:00:00.000Z",
                  updatedAt: "2026-10-23T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        mockSettings,
        configLayer.pipe(Layer.provideMerge(NodeServices.layer)),
        NodeCrypto.layer,
        Layer.mock(ReviewVerificationService.ReviewVerificationService)({
          readCandidateEvidence: (input, binding) => {
            seenCalls.push({ input, binding });
            if (input.artifactDigest === deniedDigest) {
              return Effect.fail(
                new ReviewVerificationError({
                  operation: "CandidateVerification.denied",
                  detail: "Receipt denied by service.",
                }),
              );
            }
            if (input.artifactDigest === corruptDigest) {
              return Effect.fail(
                new ReviewVerificationError({
                  operation: "CandidateVerification.readEvidence",
                  detail: "Evidence page corrupt.",
                }),
              );
            }
            return Effect.succeed({
              bytesBase64: "b2s=",
              nextOffset: null,
              sha256: input.artifactDigest,
            });
          },
        }),
      );

      const callEvidence = (digest: string, offset?: number) =>
        Effect.gen(function* () {
          const built = yield* ReviewToolkit;
          return yield* built
            .handle("ec_candidate_evidence", {
              checklistItemId: itemId,
              receiptId,
              artifactDigest: digest,
              ...(offset === undefined ? {} : { offset }),
            })
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.result,
            );
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scopeFor(reviewerThreadId),
          ),
        );

      const ok = yield* callEvidence(artifactDigest, 128);
      expect(ok).toMatchObject({
        success: { result: { bytesBase64: "b2s=", nextOffset: null, sha256: artifactDigest } },
      });
      expect(seenCalls).toHaveLength(1);
      expect(seenCalls[0]).toMatchObject({
        input: { checklistItemId: itemId, receiptId, artifactDigest, offset: 128 },
        binding: {
          checklistItemId: itemId,
          callerThreadId: reviewerThreadId,
          authority: "replay",
          root: canonicalRoot,
          baseCommit: baseSha,
          command: verifyCmd,
          policyHash,
        },
      });

      const denied = yield* callEvidence(deniedDigest);
      expect(denied).toMatchObject({
        failure: { code: "capability_denied", message: "Receipt denied by service." },
      });
      const corrupt = yield* callEvidence(corruptDigest);
      expect(corrupt).toMatchObject({
        failure: { code: "orchestration_error", message: "Evidence page corrupt." },
      });
      expect(seenCalls).toHaveLength(3);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ec_verify_diff and ec_verify bind Coder to assigned checklist scope, reject sibling ID overrides and out-of-scope targets, and preserve leader and live independent reviewer workflows",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-review-scope-base-" });
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-review-scope-ws-" });
        const alternateRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-review-scope-alt-" });
        const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir);

        const assignedVerifyCmd = "vp test run apps/server/src/demo.test.ts";
        const { assignedId, siblingUnpinnedId } = yield* Effect.gen(function* () {
          const scope = yield* teamScratchpadScope(orchestratorThreadId);
          const { items } = yield* mutateTeamChecklist(scope, {
            action: "set",
            items: [
              {
                text: "Assigned scoped implementation item",
                status: "in_progress",
                owner: "Coder",
                root: workspaceRoot,
                files: ["apps/server/src/demo.ts", "apps/server/src/demo.test.ts"],
                verifyCmd: assignedVerifyCmd,
              },
              {
                text: "Sibling unpinned item",
                status: "pending",
                owner: "Coder",
                root: workspaceRoot,
                files: ["apps/server/src/other.ts"],
              },
            ],
          });
          const assigned = items[0]!.id;
          const sibling = items[1]!.id;
          yield* recordTeamDelegatedTaskContext(scope, {
            taskId: NodeId.make("task-coder-scoped"),
            childThreadId: coderThreadId,
            checklistItemId: assigned,
            ownerRole: "implementation",
            baseSha: null,
            root: workspaceRoot,
          });
          yield* recordTeamDelegatedTaskContext(scope, {
            taskId: NodeId.make("task-reviewer-scoped"),
            childThreadId: reviewerThreadId,
            checklistItemId: assigned,
            ownerRole: "review",
            baseSha: null,
            root: workspaceRoot,
          });
          return {
            assignedId: TrimmedNonEmptyString.make(assigned),
            siblingUnpinnedId: TrimmedNonEmptyString.make(sibling),
          };
        }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

        const seenDiff: Array<{
          readonly input: ReviewVerifyDiffInput;
          readonly options: ReviewVerificationService.VerificationProtocolOptions | undefined;
        }> = [];
        const seenVerify: Array<{
          readonly input: ScopedVerifyInput;
          readonly options: ReviewVerificationService.VerificationProtocolOptions | undefined;
        }> = [];

        const layer = Layer.mergeAll(
          McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer),
          threadManagementFor(),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              id === projectId
                ? Effect.succeedSome({
                    id: projectId,
                    title: "Verify Scope Project",
                    workspaceRoot,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-10-23T00:00:00.000Z",
                    updatedAt: "2026-10-23T00:00:00.000Z",
                    deletedAt: null,
                  })
                : Effect.succeedNone,
          }),
          ServerSettings.ServerSettingsService.layerTest({
            additionalWorkspaceRoots: [alternateRoot],
            providerInstances,
          }),
          configLayer.pipe(Layer.provideMerge(NodeServices.layer)),
          NodeCrypto.layer,
          Layer.mock(ReviewVerificationService.ReviewVerificationService)({
            verifyDiff: (input, options) =>
              Effect.sync(() => {
                seenDiff.push({ input, options });
                return {
                  runId: input.runId,
                  cwd: input.cwd,
                  status: "passed" as const,
                  startedAt: "2026-11-22T00:00:00.000Z",
                  completedAt: "2026-11-22T00:00:01.000Z",
                  checks: [],
                  diagnostics: [],
                  truncated: false,
                };
              }),
            verify: (input, options) =>
              Effect.sync(() => {
                seenVerify.push({ input, options });
                return {
                  passed: true,
                  exitCode: 0,
                  durationMs: 5,
                  command: `vp ${input.mode}`,
                  counts: { total: 1, passed: 1, failed: 0, skipped: 0, errors: 0, warnings: 0 },
                  failures: [],
                  truncated: false,
                };
              }),
          }),
        );

        const callDiff = (
          callerId: ThreadId,
          params: {
            readonly checklistItemId?: typeof TrimmedNonEmptyString.Type;
            readonly verifyCmd?: typeof TrimmedNonEmptyString.Type;
            readonly paths?: ReadonlyArray<typeof TrimmedNonEmptyString.Type>;
            readonly scopedOnly?: boolean;
            readonly cwd?: typeof TrimmedNonEmptyString.Type;
          },
        ) =>
          Effect.gen(function* () {
            const built = yield* ReviewToolkit;
            return yield* built
              .handle("ec_verify_diff", params)
              .pipe(
                Stream.unwrap,
                Stream.run(Sink.last()),
                Effect.flatMap(Effect.fromOption),
                Effect.result,
              );
          }).pipe(
            Effect.provide(layer),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerId)),
          );

        const callVerify = (
          callerId: ThreadId,
          params: {
            readonly mode: "test" | "typecheck" | "lint" | "check_changed";
            readonly files?: ReadonlyArray<typeof TrimmedNonEmptyString.Type>;
            readonly cwd?: typeof TrimmedNonEmptyString.Type;
          },
        ) =>
          Effect.gen(function* () {
            const built = yield* ReviewToolkit;
            return yield* built
              .handle("ec_verify", params)
              .pipe(
                Stream.unwrap,
                Stream.run(Sink.last()),
                Effect.flatMap(Effect.fromOption),
                Effect.result,
              );
          }).pipe(
            Effect.provide(layer),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(callerId)),
          );

        // 1. Coder cannot select a sibling checklist item or bypass pinned verifyCmd.
        expect(
          yield* callDiff(coderThreadId, { checklistItemId: siblingUnpinnedId }),
        ).toMatchObject({ failure: { code: "capability_denied" } });
        expect(
          yield* callDiff(coderThreadId, {
            checklistItemId: siblingUnpinnedId,
            verifyCmd: TrimmedNonEmptyString.make("echo hijacked"),
          }),
        ).toMatchObject({ failure: { code: "capability_denied" } });
        expect(
          yield* callDiff(coderThreadId, {
            verifyCmd: TrimmedNonEmptyString.make("echo hijacked"),
          }),
        ).toMatchObject({ failure: { code: "capability_denied" } });

        // 2. Coder cannot verify out-of-scope explicit paths or another root in ec_verify_diff.
        expect(
          yield* callDiff(coderThreadId, {
            paths: [TrimmedNonEmptyString.make("apps/server/src/other.ts")],
            scopedOnly: true,
          }),
        ).toMatchObject({ failure: { code: "capability_denied" } });
        expect(
          yield* callDiff(coderThreadId, {
            paths: [TrimmedNonEmptyString.make("apps/server/src")],
            scopedOnly: true,
          }),
        ).toMatchObject({ failure: { code: "capability_denied" } });
        expect(
          yield* callDiff(coderThreadId, {
            paths: [
              TrimmedNonEmptyString.make("apps/server/src/demo.ts"),
              TrimmedNonEmptyString.make("apps/server/src/other.ts"),
            ],
          }),
        ).toMatchObject({ failure: { code: "capability_denied" } });
        expect(
          yield* callDiff(coderThreadId, {
            cwd: TrimmedNonEmptyString.make(alternateRoot),
          }),
        ).toMatchObject({ failure: { code: "capability_denied" } });
        expect(seenDiff).toHaveLength(0);

        // 3. Coder full pinned ec_verify_diff and exact in-scope explicit paths still succeed.
        const coderFullPinned = yield* callDiff(coderThreadId, {});
        expect(Result.isSuccess(coderFullPinned)).toBe(true);
        expect(seenDiff[0]?.options).toMatchObject({
          checklistItemId: assignedId,
          checklistVerifyCmd: assignedVerifyCmd,
        });

        const coderInScopePaths = yield* callDiff(coderThreadId, {
          checklistItemId: assignedId,
          verifyCmd: TrimmedNonEmptyString.make(assignedVerifyCmd),
          paths: [TrimmedNonEmptyString.make("./apps/server/src/demo.ts")],
          scopedOnly: true,
        });
        expect(Result.isSuccess(coderInScopePaths)).toBe(true);
        expect(seenDiff).toHaveLength(2);

        // 4. Scoped Coder cannot run unrestricted ec_verify or out-of-scope files.
        for (const mode of ["test", "lint", "typecheck", "check_changed"] as const) {
          expect(yield* callVerify(coderThreadId, { mode })).toMatchObject({
            failure: { code: "capability_denied" },
          });
        }
        expect(
          yield* callVerify(coderThreadId, {
            mode: "test",
            files: [TrimmedNonEmptyString.make("apps/server/src/other.ts")],
          }),
        ).toMatchObject({ failure: { code: "capability_denied" } });
        expect(
          yield* callVerify(coderThreadId, {
            mode: "test",
            cwd: TrimmedNonEmptyString.make(alternateRoot),
            files: [TrimmedNonEmptyString.make("apps/server/src/demo.test.ts")],
          }),
        ).toMatchObject({ failure: { code: "capability_denied" } });
        expect(seenVerify).toHaveLength(0);

        // 5. Scoped Coder can run ec_verify on exact normalized assigned files.
        const coderScopedVerify = yield* callVerify(coderThreadId, {
          mode: "test",
          files: [TrimmedNonEmptyString.make("apps\\server\\src\\demo.test.ts")],
        });
        expect(Result.isSuccess(coderScopedVerify)).toBe(true);
        expect(seenVerify).toHaveLength(1);

        // 6. Top-level Leader and live independent reviewer workflows remain preserved.
        const leaderDiff = yield* callDiff(orchestratorThreadId, {
          checklistItemId: siblingUnpinnedId,
          paths: [TrimmedNonEmptyString.make("apps/server/src/other.ts")],
        });
        expect(Result.isSuccess(leaderDiff)).toBe(true);
        const leaderVerify = yield* callVerify(orchestratorThreadId, { mode: "lint" });
        expect(Result.isSuccess(leaderVerify)).toBe(true);

        const reviewerDiff = yield* callDiff(reviewerThreadId, {
          checklistItemId: siblingUnpinnedId,
          verifyCmd: TrimmedNonEmptyString.make("vp test run apps/server/src/custom.test.ts"),
          paths: [TrimmedNonEmptyString.make("apps/server/src/other.ts")],
        });
        expect(Result.isSuccess(reviewerDiff)).toBe(true);
        const reviewerVerify = yield* callVerify(reviewerThreadId, { mode: "lint" });
        expect(Result.isSuccess(reviewerVerify)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
