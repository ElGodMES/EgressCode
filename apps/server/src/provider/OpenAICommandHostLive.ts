import {
  buildCleanCommandEnvironment,
  OPENAI_COMMAND_DEFAULT_MAX_OUTPUT_BYTES,
  OPENAI_COMMAND_DEFAULT_TIMEOUT_MS,
  OPENAI_COMMAND_MAX_OUTPUT_BYTES,
  OPENAI_COMMAND_MAX_TIMEOUT_MS,
  OPENAI_COMMAND_MIN_OUTPUT_BYTES,
  OpenAICommandError,
  OpenAICommandHost,
  type OpenAICommandResult,
  type OpenAICommandRunInput,
} from "@egresscode/provider-openai/server";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { GEMINI_DRIVER_KIND } from "./GeminiVertexClient.ts";

const ACTIVE_COMMAND_RUN_STATUSES = new Set(["running", "starting", "waiting", "interrupting"]);
const FORCE_KILL_AFTER = Duration.seconds(2);

function isSubpath(
  pathService: Path.Path,
  platform: NodeJS.Platform,
  root: string,
  candidate: string,
): boolean {
  const normalize = (value: string) => {
    const resolved = pathService.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const normRoot = normalize(root);
  const normCandidate = normalize(candidate);
  if (normCandidate === normRoot) return true;
  const rel = pathService.relative(normRoot, normCandidate);
  return rel.length > 0 && !rel.startsWith("..") && !pathService.isAbsolute(rel);
}

const collectBoundedStream = Effect.fn("OpenAICommandHostLive.collectBoundedStream")(function* (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  maxBytes: number,
  onChunk?: (chunk: string) => void,
): Effect.fn.Return<{ readonly text: string; readonly truncated: boolean }, OpenAICommandError> {
  const decoder = new TextDecoder("utf-8");
  let collectedBytes = 0;
  let truncated = false;
  let text = "";

  yield* Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      if (truncated) return;
      const remaining = maxBytes - collectedBytes;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.byteLength > remaining) {
        truncated = true;
      }
      collectedBytes += slice.byteLength;
      const decoded = decoder.decode(slice, { stream: true });
      if (decoded.length > 0) {
        text += decoded;
        onChunk?.(decoded);
      }
    }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new OpenAICommandError({
          code: "spawn_failed",
          detail: "Reading command output stream failed.",
          cause,
        }),
    ),
  );

  const trailing = decoder.decode();
  if (trailing.length > 0) {
    text += trailing;
    onChunk?.(trailing);
  }
  return { text, truncated };
});

export const layer: Layer.Layer<
  OpenAICommandHost,
  never,
  | ProjectionStore.ProjectionStoreV2
  | ProjectStore.ProjectStoreV2
  | McpSessionRegistry.McpSessionRegistry
  | ChildProcessSpawner.ChildProcessSpawner
  | Path.Path
  | FileSystem.FileSystem
> = Layer.effect(
  OpenAICommandHost,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const pathService = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    const serverSettings = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerSettingsService),
    );

    const run = Effect.fn("OpenAICommandHostLive.run")(function* (
      input: OpenAICommandRunInput,
      onOutput?: (chunk: string) => void,
    ): Effect.fn.Return<OpenAICommandResult, OpenAICommandError> {
      const trimmedCommand = input.command.trim();
      if (trimmedCommand.length === 0 || /[\r\n\0]/.test(trimmedCommand)) {
        return yield* new OpenAICommandError({
          code: "invalid_command",
          detail: "Command executable must be a non-empty single-line executable name or path.",
        });
      }
      if (input.args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
        return yield* new OpenAICommandError({
          code: "invalid_command",
          detail: "Command arguments must be strings without NUL bytes.",
        });
      }

      const rawToken = input.mcpAuthorizationHeader.replace(/^Bearer\s+/i, "").trim();
      if (rawToken.length === 0) {
        return yield* new OpenAICommandError({
          code: "credential_mismatch",
          detail: "Missing live EC MCP credential for command authorization.",
        });
      }
      const mcpScope = yield* mcpSessionRegistry.resolve(rawToken);
      if (
        mcpScope === undefined ||
        mcpScope.thread.threadId !== input.threadId ||
        mcpScope.thread.providerInstanceId !== input.instanceId ||
        mcpScope.thread.providerSessionId !== input.mcpProviderSessionId
      ) {
        return yield* new OpenAICommandError({
          code: "credential_mismatch",
          detail: "Live EC MCP credential does not match the active thread, provider, or session.",
        });
      }
      if (mcpScope.thread.subagent === true) {
        return yield* new OpenAICommandError({
          code: "forbidden_context",
          detail: "Unconfined host command execution is denied for delegated subagent sessions.",
        });
      }

      const thread = yield* projections.findThread(input.threadId).pipe(
        Effect.mapError(
          (cause) =>
            new OpenAICommandError({
              code: "unauthorized",
              detail: "Could not verify thread authority for command execution.",
              cause,
            }),
        ),
      );
      if (thread === null || thread.deletedAt !== null) {
        return yield* new OpenAICommandError({
          code: "unauthorized",
          detail: "Thread is no longer active.",
        });
      }
      if (
        thread.lineage.relationshipToParent === "subagent" ||
        thread.delegatedFrom != null ||
        thread.linkOrigin != null
      ) {
        return yield* new OpenAICommandError({
          code: "forbidden_context",
          detail: "Unconfined host command execution is denied in delegated or linked threads.",
        });
      }
      if (thread.interactionMode === "plan" || thread.runtimeMode !== "full-access") {
        return yield* new OpenAICommandError({
          code: "forbidden_context",
          detail:
            "Unconfined host command execution is permitted only on non-plan full-access threads.",
        });
      }
      const managedMaxRuntimeMode = serverSettings?.managedPolicy?.limits?.maxRuntimeMode;
      if (managedMaxRuntimeMode !== undefined && managedMaxRuntimeMode !== "full-access") {
        return yield* new OpenAICommandError({
          code: "forbidden_context",
          detail:
            "Unconfined host command execution is blocked by the managed runtime-mode ceiling.",
        });
      }
      if (thread.worktreePath !== null) {
        return yield* new OpenAICommandError({
          code: "forbidden_context",
          detail:
            "Unconfined host command execution is denied for isolated worktree threads without OS sandboxing.",
        });
      }

      const liveRun = yield* projections.getRun(input.threadId, input.runId).pipe(
        Effect.mapError(
          (cause) =>
            new OpenAICommandError({
              code: "stale_attempt",
              detail: "Could not verify active run state.",
              cause,
            }),
        ),
      );
      if (
        liveRun === undefined ||
        !ACTIVE_COMMAND_RUN_STATUSES.has(liveRun.status) ||
        liveRun.providerInstanceId !== input.instanceId ||
        liveRun.activeAttemptId !== input.attemptId
      ) {
        return yield* new OpenAICommandError({
          code: "stale_attempt",
          detail: "Run or attempt is no longer active; refusing stale command execution.",
        });
      }

      if (!input.explicitOneShotConsent) {
        // Without explicit one-shot consent, allow only an active root run bound to a verified Gemini provider thread.
        const boundProviderThreadId = liveRun.providerThreadId;
        let verifiedGeminiFullAccess = false;
        if (
          boundProviderThreadId !== null &&
          thread.providerInstanceId === input.instanceId &&
          thread.activeProviderThreadId === boundProviderThreadId
        ) {
          const providerRecords = yield* projections
            .getThreadRecords(input.threadId, ["providerThreads"], {
              providerThreadIds: [boundProviderThreadId],
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          const providerThread = providerRecords?.providerThreads.find(
            (candidate) => candidate.id === boundProviderThreadId,
          );
          verifiedGeminiFullAccess =
            providerThread !== undefined &&
            providerThread.driver === GEMINI_DRIVER_KIND &&
            providerThread.appThreadId === input.threadId &&
            providerThread.ownerNodeId === null &&
            providerThread.providerInstanceId === input.instanceId;
        }
        if (!verifiedGeminiFullAccess) {
          return yield* new OpenAICommandError({
            code: "consent_required",
            detail: "Unconfined host command execution requires explicit one-shot user consent.",
          });
        }
      }

      const projectOpt = yield* projectStore.get(thread.projectId).pipe(
        Effect.mapError(
          (cause) =>
            new OpenAICommandError({
              code: "invalid_cwd",
              detail: "Could not resolve project workspace root.",
              cause,
            }),
        ),
      );
      if (Option.isNone(projectOpt)) {
        return yield* new OpenAICommandError({
          code: "invalid_cwd",
          detail: "Project workspace root is unavailable.",
        });
      }

      const canonicalRoot = yield* fs.realPath(projectOpt.value.workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new OpenAICommandError({
              code: "invalid_cwd",
              detail: "Project workspace root does not exist on disk.",
              cause,
            }),
        ),
      );

      const requestedCwd =
        input.cwd !== undefined && input.cwd.trim().length > 0
          ? pathService.resolve(canonicalRoot, input.cwd.trim())
          : canonicalRoot;
      const canonicalCwd = yield* fs.realPath(requestedCwd).pipe(
        Effect.mapError(
          (cause) =>
            new OpenAICommandError({
              code: "invalid_cwd",
              detail: "Requested command working directory does not exist.",
              cause,
            }),
        ),
      );
      if (!isSubpath(pathService, platform, canonicalRoot, canonicalCwd)) {
        return yield* new OpenAICommandError({
          code: "invalid_cwd",
          detail: "Command working directory escapes the canonical project workspace root.",
        });
      }

      const timeoutMs = Math.max(
        100,
        Math.min(
          input.timeoutMs ?? OPENAI_COMMAND_DEFAULT_TIMEOUT_MS,
          OPENAI_COMMAND_MAX_TIMEOUT_MS,
        ),
      );
      const maxOutputBytes = Math.max(
        OPENAI_COMMAND_MIN_OUTPUT_BYTES,
        Math.min(
          input.maxOutputBytes ?? OPENAI_COMMAND_DEFAULT_MAX_OUTPUT_BYTES,
          OPENAI_COMMAND_MAX_OUTPUT_BYTES,
        ),
      );
      const cleanEnv = buildCleanCommandEnvironment(platform, hostEnv);

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner
            .spawn(
              ChildProcess.make(trimmedCommand, [...input.args], {
                cwd: canonicalCwd,
                env: cleanEnv,
                extendEnv: false,
                shell: false,
                forceKillAfter: FORCE_KILL_AFTER,
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OpenAICommandError({
                    code: "spawn_failed",
                    detail: `Failed to spawn command "${trimmedCommand}".`,
                    cause,
                  }),
              ),
              Effect.catchDefect((cause) =>
                Effect.fail(
                  new OpenAICommandError({
                    code: "spawn_failed",
                    detail: `Failed to spawn command "${trimmedCommand}".`,
                    cause,
                  }),
                ),
              ),
            );

          const halfBytes = Math.max(512, Math.floor(maxOutputBytes / 2));
          const execute = Effect.gen(function* () {
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [
                collectBoundedStream(child.stdout, halfBytes, onOutput),
                collectBoundedStream(child.stderr, halfBytes, onOutput),
                child.exitCode.pipe(
                  Effect.mapError(
                    (cause) =>
                      new OpenAICommandError({
                        code: "spawn_failed",
                        detail: "Waiting for command exit failed.",
                        cause,
                      }),
                  ),
                ),
              ],
              { concurrency: "unbounded" },
            );
            return {
              exitCode: Number(exitCode),
              stdout: stdout.text,
              stderr: stderr.text,
              timedOut: false,
              truncated: stdout.truncated || stderr.truncated,
              resolvedCwd: canonicalCwd,
            } satisfies OpenAICommandResult;
          });

          const raced = yield* execute.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
          if (Option.isSome(raced)) {
            return raced.value;
          }
          yield* child.kill({ forceKillAfter: FORCE_KILL_AFTER }).pipe(Effect.ignore);
          return {
            exitCode: null,
            stdout: "",
            stderr: `Command timed out after ${timeoutMs}ms.`,
            timedOut: true,
            truncated: false,
            resolvedCwd: canonicalCwd,
          } satisfies OpenAICommandResult;
        }),
      );
    });

    return OpenAICommandHost.of({ run });
  }),
);
