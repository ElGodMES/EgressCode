import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
} from "@egresscode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { OpenAICommandHost } from "@egresscode/provider-openai/server";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { GEMINI_DRIVER_KIND } from "./GeminiVertexClient.ts";
import * as OpenAICommandHostLive from "./OpenAICommandHostLive.ts";

const NOW = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");

function makeBaseThread(
  threadId: ThreadId,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  overrides?: Partial<OrchestrationV2AppThread>,
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: TrimmedNonEmptyString.make("Command Host Test"),
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-6.2-sol" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeBaseRun(
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
  instanceId: ProviderInstanceId,
  overrides?: Partial<OrchestrationV2Run>,
): OrchestrationV2Run {
  return {
    id: runId,
    threadId,
    ordinal: PositiveInt.make(1),
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-6.2-sol" },
    providerThreadId: null,
    userMessageId: MessageId.make("msg-1"),
    rootNodeId: NodeId.make("node-1"),
    activeAttemptId: attemptId,
    status: "running",
    requestedAt: NOW,
    startedAt: NOW,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

describe("OpenAICommandHostLive", () => {
  it.effect(
    "executes direct commands with clean isolated environment (zero credential inheritance) and rejects unauthorized contexts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-openai-cmd-" });
          const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-openai-out-" });

          const projectId = ProjectId.make("proj-cmd-1");
          const threadId = ThreadId.make("thread-cmd-1");
          const instanceId = ProviderInstanceId.make("openai");
          const runId = RunId.make("run-cmd-1");
          const attemptId = RunAttemptId.make("attempt-cmd-1");
          const mcpToken = "live-mcp-token-secret";
          const mcpProviderSessionId = "mcp-ps-1";

          let currentThread = makeBaseThread(threadId, projectId, instanceId);
          let currentRun: OrchestrationV2Run | undefined = makeBaseRun(
            threadId,
            runId,
            attemptId,
            instanceId,
          );
          let mcpSubagent = false;

          const commandHostLayer = OpenAICommandHostLive.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  findThread: () => Effect.sync(() => currentThread),
                  getRun: () => Effect.sync(() => currentRun),
                }),
                Layer.mock(ProjectStore.ProjectStoreV2)({
                  get: () =>
                    Effect.succeedSome({
                      projectId,
                      title: "Test Project",
                      hasCustomTitle: false,
                      workspaceRoot: workspaceDir,
                      defaultModelSelection: null,
                      defaultThreadEnvMode: null,
                      autoPull: false,
                      faviconPath: null,
                      projectIcon: null,
                      scripts: [],
                      pinnedAt: null,
                      archivedAt: null,
                      createdAt: "2026-12-15T00:00:00.000Z" as never,
                      updatedAt: "2026-12-15T00:00:00.000Z" as never,
                      deletedAt: null,
                    }),
                }),
                Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                  resolve: (token) =>
                    Effect.sync(() =>
                      token === mcpToken
                        ? {
                            environmentId: EnvironmentId.make("env-1"),
                            thread: {
                              threadId,
                              providerInstanceId: instanceId,
                              providerSessionId: mcpProviderSessionId,
                              ...(mcpSubagent ? { subagent: true } : {}),
                            },
                            client: undefined,
                            issuedAt: 1,
                            requestNamespace: "test",
                            capabilities: new Set(["orchestration"] as const),
                          }
                        : undefined,
                    ),
                }),
                NodeServices.layer,
              ),
            ),
          );

          const hostEnvWithSecrets: NodeJS.ProcessEnv = {
            ...process.env,
            OPENAI_API_KEY: "sk-must-never-leak-to-child",
            AWS_SECRET_ACCESS_KEY: "aws-secret-must-never-leak",
            CUSTOM_SECRET_TOKEN: "custom-secret-must-never-leak",
          };

          const runHost = (
            overrides?: Partial<Parameters<OpenAICommandHost["Service"]["run"]>[0]>,
          ) =>
            Effect.gen(function* () {
              const host = yield* OpenAICommandHost;
              return yield* host.run({
                threadId,
                instanceId,
                runId,
                attemptId,
                mcpAuthorizationHeader: `Bearer ${mcpToken}`,
                mcpProviderSessionId,
                explicitOneShotConsent: true,
                command: process.execPath,
                args: [
                  "-e",
                  "console.log(JSON.stringify({ openai: process.env.OPENAI_API_KEY ?? null, aws: process.env.AWS_SECRET_ACCESS_KEY ?? null, custom: process.env.CUSTOM_SECRET_TOKEN ?? null }))",
                ],
                ...overrides,
              });
            }).pipe(
              Effect.provide(commandHostLayer),
              Effect.provideService(HostProcess.Environment, hostEnvWithSecrets),
            );

          // 1) Local full-access root with explicit one-shot consent succeeds with zero secret inheritance.
          const ok = yield* runHost();
          assert.strictEqual(ok.exitCode, 0);
          assert.isFalse(ok.timedOut);
          const parsedEnv = JSON.parse(ok.stdout.trim()) as {
            openai: string | null;
            aws: string | null;
            custom: string | null;
          };
          assert.isNull(parsedEnv.openai);
          assert.isNull(parsedEnv.aws);
          assert.isNull(parsedEnv.custom);

          // 2) Missing one-shot consent is denied.
          const noConsent = yield* Effect.flip(runHost({ explicitOneShotConsent: false }));
          assert.strictEqual(noConsent.code, "consent_required");

          // 3) CWD escaping canonical project workspace root is denied.
          const escapeCwd = yield* Effect.flip(
            runHost({ cwd: path.relative(workspaceDir, outsideDir) }),
          );
          assert.strictEqual(escapeCwd.code, "invalid_cwd");

          // 4) Plan mode is denied.
          currentThread = makeBaseThread(threadId, projectId, instanceId, {
            interactionMode: "plan",
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");

          // 5) Non-full-access runtime mode is denied.
          currentThread = makeBaseThread(threadId, projectId, instanceId, {
            runtimeMode: "approval-required",
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");

          // 6) Isolated worktree is denied.
          currentThread = makeBaseThread(threadId, projectId, instanceId, {
            worktreePath: workspaceDir as never,
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");

          // 7) Delegated subagent thread is denied.
          currentThread = makeBaseThread(threadId, projectId, instanceId, {
            lineage: {
              rootThreadId: ThreadId.make("root-1"),
              parentThreadId: ThreadId.make("root-1"),
              relationshipToParent: "subagent",
            },
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");

          // 8) Subagent MCP credential is denied even on a root thread record.
          currentThread = makeBaseThread(threadId, projectId, instanceId);
          mcpSubagent = true;
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");
          mcpSubagent = false;

          // 9) Rotated/invalid MCP credential is denied.
          assert.strictEqual(
            (yield* Effect.flip(runHost({ mcpAuthorizationHeader: "Bearer wrong-token" }))).code,
            "credential_mismatch",
          );

          // 10) Output cap enforces server-side ceiling even when caller requests a huge maxOutputBytes.
          const bounded = yield* runHost({
            args: [
              "-e",
              `process.stdout.write("A".repeat(400000)); process.stderr.write("B".repeat(400000));`,
            ],
            maxOutputBytes: 100 * 1024 * 1024,
          });
          assert.strictEqual(bounded.exitCode, 0);
          assert.isTrue(bounded.truncated);
          assert.isAtMost(
            Buffer.byteLength(bounded.stdout, "utf8") + Buffer.byteLength(bounded.stderr, "utf8"),
            512 * 1024,
          );

          // 11) Stale/completed run attempt is denied.
          currentRun = makeBaseRun(threadId, runId, attemptId, instanceId, { status: "completed" });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "stale_attempt");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows verified Gemini Full Access root runs without explicit one-shot consent while failing closed on unverified, spoofed, or restricted contexts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-gemini-cmd-" });

          const projectId = ProjectId.make("proj-gem-1");
          const threadId = ThreadId.make("thread-gem-1");
          // Intentionally not named "gemini" to prove driver binding is authoritative, not instance name.
          const geminiInstanceId = ProviderInstanceId.make("vertex-prod-primary");
          const spoofedGeminiNameInstanceId = ProviderInstanceId.make("gemini");
          const geminiProviderThreadId = ProviderThreadId.make("pt-gem-1");
          const openaiProviderThreadId = ProviderThreadId.make("pt-oa-spoof");
          const runId = RunId.make("run-gem-1");
          const attemptId = RunAttemptId.make("attempt-gem-1");
          const mcpToken = "live-gemini-mcp-token-secret";
          // Live McpSessionRegistry issues a UUIDv4 session ID distinct from providerThread.providerSessionId.
          const mcpProviderSessionId = "550e8400-e29b-41d4-a716-446655440000";

          const makeProviderThread = (
            overrides?: Partial<OrchestrationV2ProviderThread>,
          ): OrchestrationV2ProviderThread => ({
            id: geminiProviderThreadId,
            driver: GEMINI_DRIVER_KIND,
            providerInstanceId: geminiInstanceId,
            providerSessionId: ProviderSessionId.make("ps-runtime-distinct"),
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: GEMINI_DRIVER_KIND,
              nativeId: TrimmedNonEmptyString.make("gemini_thread-gem-1"),
              strength: "weak",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: PositiveInt.make(1),
            lastRunOrdinal: PositiveInt.make(1),
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            createdAt: NOW,
            updatedAt: NOW,
            ...overrides,
          });

          let activeInstanceId = geminiInstanceId;
          let currentThread = makeBaseThread(threadId, projectId, geminiInstanceId, {
            modelSelection: { instanceId: geminiInstanceId, model: "gemini-3.5-flash" },
            activeProviderThreadId: geminiProviderThreadId,
          });
          let currentRun: OrchestrationV2Run | undefined = makeBaseRun(
            threadId,
            runId,
            attemptId,
            geminiInstanceId,
            {
              modelSelection: { instanceId: geminiInstanceId, model: "gemini-3.5-flash" },
              providerThreadId: geminiProviderThreadId,
            },
          );
          let currentProviderThreads: Array<OrchestrationV2ProviderThread> = [makeProviderThread()];
          let mcpSubagent = false;

          const makeLayer = (
            managedCeiling?: "approval-required" | "auto-accept-edits" | "full-access",
          ) => {
            const deps = Layer.mergeAll(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                findThread: () => Effect.sync(() => currentThread),
                getRun: () => Effect.sync(() => currentRun),
                getThreadRecords: ((_tid, _fields, filter) =>
                  Effect.sync(() => {
                    const ids = filter?.providerThreadIds;
                    const matched =
                      ids === undefined
                        ? currentProviderThreads
                        : currentProviderThreads.filter((pt) => ids.includes(pt.id));
                    return { providerThreads: matched };
                  })) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () =>
                  Effect.succeedSome({
                    projectId,
                    title: "Gemini Command Host Project",
                    hasCustomTitle: false,
                    workspaceRoot: workspaceDir,
                    defaultModelSelection: null,
                    defaultThreadEnvMode: null,
                    autoPull: false,
                    faviconPath: null,
                    projectIcon: null,
                    scripts: [],
                    pinnedAt: null,
                    archivedAt: null,
                    createdAt: "2026-12-15T00:00:00.000Z" as never,
                    updatedAt: "2026-12-15T00:00:00.000Z" as never,
                    deletedAt: null,
                  }),
              }),
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: (token) =>
                  Effect.sync(() =>
                    token === mcpToken
                      ? {
                          environmentId: EnvironmentId.make("env-1"),
                          thread: {
                            threadId,
                            providerInstanceId: activeInstanceId,
                            providerSessionId: mcpProviderSessionId,
                            ...(mcpSubagent ? { subagent: true } : {}),
                          },
                          client: undefined,
                          issuedAt: 1,
                          requestNamespace: "test",
                          capabilities: new Set(["orchestration"] as const),
                        }
                      : undefined,
                  ),
              }),
              ...(managedCeiling !== undefined
                ? [
                    ServerSettingsService.layerTest(
                      {},
                      {
                        organization: "Example Corp",
                        lockedSettings: [],
                        limits: { maxRuntimeMode: managedCeiling },
                      },
                    ).pipe(Layer.orDie),
                  ]
                : []),
              NodeServices.layer,
            );
            return OpenAICommandHostLive.layer.pipe(Layer.provide(deps));
          };

          const hostEnvWithSecrets: NodeJS.ProcessEnv = {
            ...process.env,
            GEMINI_API_KEY: "gemini-secret-must-never-leak",
            OPENAI_API_KEY: "openai-secret-must-never-leak",
          };

          const runHost = (
            overrides?: Partial<Parameters<OpenAICommandHost["Service"]["run"]>[0]>,
            managedCeiling?: "approval-required" | "auto-accept-edits" | "full-access",
          ) =>
            Effect.gen(function* () {
              const host = yield* OpenAICommandHost;
              return yield* host.run({
                threadId,
                instanceId: activeInstanceId,
                runId,
                attemptId,
                mcpAuthorizationHeader: `Bearer ${mcpToken}`,
                mcpProviderSessionId,
                explicitOneShotConsent: false,
                command: process.execPath,
                args: [
                  "-e",
                  "console.log(JSON.stringify({ ok: true, gemini: process.env.GEMINI_API_KEY ?? null }))",
                ],
                ...overrides,
              });
            }).pipe(
              Effect.provide(makeLayer(managedCeiling)),
              Effect.provideService(HostProcess.Environment, hostEnvWithSecrets),
            );

          // 1) Verified Gemini Full Access root executes with explicitOneShotConsent: false and stripped env.
          const ok = yield* runHost();
          assert.strictEqual(ok.exitCode, 0);
          assert.deepStrictEqual(JSON.parse(ok.stdout.trim()), { ok: true, gemini: null });

          // 2) Managed ceiling below full-access rejects even a verified Gemini Full Access root.
          const ceilingDenied = yield* Effect.flip(runHost(undefined, "auto-accept-edits"));
          assert.strictEqual(ceilingDenied.code, "forbidden_context");

          // 3) Spoofed instance name "gemini" + Gemini model string backed by OpenAI driver fails closed.
          activeInstanceId = spoofedGeminiNameInstanceId;
          currentThread = makeBaseThread(threadId, projectId, spoofedGeminiNameInstanceId, {
            modelSelection: {
              instanceId: spoofedGeminiNameInstanceId,
              model: "gemini-3.5-flash",
            },
            activeProviderThreadId: openaiProviderThreadId,
          });
          currentRun = makeBaseRun(threadId, runId, attemptId, spoofedGeminiNameInstanceId, {
            modelSelection: {
              instanceId: spoofedGeminiNameInstanceId,
              model: "gemini-3.5-flash",
            },
            providerThreadId: openaiProviderThreadId,
          });
          currentProviderThreads = [
            makeProviderThread({
              id: openaiProviderThreadId,
              driver: ProviderDriverKind.make("openai"),
              providerInstanceId: spoofedGeminiNameInstanceId,
            }),
          ];
          assert.strictEqual((yield* Effect.flip(runHost())).code, "consent_required");

          // Restore valid Gemini base state and test missing/mismatched identity fail-closed cases.
          activeInstanceId = geminiInstanceId;
          currentThread = makeBaseThread(threadId, projectId, geminiInstanceId, {
            modelSelection: { instanceId: geminiInstanceId, model: "gemini-3.5-flash" },
            activeProviderThreadId: geminiProviderThreadId,
          });
          currentRun = makeBaseRun(threadId, runId, attemptId, geminiInstanceId, {
            modelSelection: { instanceId: geminiInstanceId, model: "gemini-3.5-flash" },
            providerThreadId: geminiProviderThreadId,
          });

          // 4) Missing providerThread record fails closed.
          currentProviderThreads = [];
          assert.strictEqual((yield* Effect.flip(runHost())).code, "consent_required");

          // 5) Missing liveRun.providerThreadId fails closed.
          currentProviderThreads = [makeProviderThread()];
          currentRun = makeBaseRun(threadId, runId, attemptId, geminiInstanceId, {
            providerThreadId: null,
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "consent_required");

          // 6) Mismatched providerThread.appThreadId fails closed.
          currentRun = makeBaseRun(threadId, runId, attemptId, geminiInstanceId, {
            providerThreadId: geminiProviderThreadId,
          });
          currentProviderThreads = [
            makeProviderThread({ appThreadId: ThreadId.make("thread-other") }),
          ];
          assert.strictEqual((yield* Effect.flip(runHost())).code, "consent_required");

          // 7) Subagent-owned providerThread (ownerNodeId !== null) fails closed.
          currentProviderThreads = [makeProviderThread({ ownerNodeId: NodeId.make("node-sub") })];
          assert.strictEqual((yield* Effect.flip(runHost())).code, "consent_required");

          // 8) Mismatched providerThread.providerInstanceId fails closed.
          currentProviderThreads = [
            makeProviderThread({ providerInstanceId: ProviderInstanceId.make("other-gemini") }),
          ];
          assert.strictEqual((yield* Effect.flip(runHost())).code, "consent_required");

          // 9) Restricted contexts still fail closed without consent.
          currentProviderThreads = [makeProviderThread()];
          currentThread = makeBaseThread(threadId, projectId, geminiInstanceId, {
            activeProviderThreadId: geminiProviderThreadId,
            runtimeMode: "approval-required",
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");

          currentThread = makeBaseThread(threadId, projectId, geminiInstanceId, {
            activeProviderThreadId: geminiProviderThreadId,
            interactionMode: "plan",
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");

          currentThread = makeBaseThread(threadId, projectId, geminiInstanceId, {
            activeProviderThreadId: geminiProviderThreadId,
            worktreePath: workspaceDir as never,
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");

          currentThread = makeBaseThread(threadId, projectId, geminiInstanceId, {
            activeProviderThreadId: geminiProviderThreadId,
            linkOrigin: { environmentId: EnvironmentId.make("env-remote") } as never,
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");

          currentThread = makeBaseThread(threadId, projectId, geminiInstanceId, {
            activeProviderThreadId: geminiProviderThreadId,
          });
          mcpSubagent = true;
          assert.strictEqual((yield* Effect.flip(runHost())).code, "forbidden_context");
          mcpSubagent = false;

          currentRun = makeBaseRun(threadId, runId, attemptId, geminiInstanceId, {
            providerThreadId: geminiProviderThreadId,
            status: "completed",
          });
          assert.strictEqual((yield* Effect.flip(runHost())).code, "stale_attempt");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
