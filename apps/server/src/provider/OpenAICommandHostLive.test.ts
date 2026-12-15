import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  PositiveInt,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2AppThread,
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
});
