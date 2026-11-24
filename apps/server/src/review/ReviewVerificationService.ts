import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  ReviewVerificationError,
  TrimmedNonEmptyString,
  type ReviewCancelVerifyDiffInput,
  type ReviewCancelVerifyDiffResult,
  type ReviewDiagnosticItem,
  type ReviewDiagnosticSource,
  type ReviewVerifyCheckResult,
  type ReviewVerifyDiffInput,
  type ReviewVerifyDiffResult,
  type ScopedVerifyInput,
  type ScopedVerifyResult,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  WINDOWS_POWERSHELL_UTF8_PREAMBLE,
  normalizeUtf8ProcessOutput,
  resolveSpawnCommand,
  withUtf8ProcessEnv,
} from "@egresscode/shared/shell";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import {
  DEFAULT_SCOPED_VERIFY_MAX_BYTES,
  formatScopedVerifyCommand,
  paginateAndCapScopedVerifyResult,
  parseScopedCheckChangedOutput,
  parseScopedLintOutput,
  parseScopedTypecheckOutput,
  parseScopedVerifyCursor,
  parseScopedVitestOutput,
  type ScopedVerifyCommandSpec,
  validateScopedTestName,
  validateScopedVerifyFiles,
} from "./scopedVerify.ts";
import {
  MAX_VERIFY_DIAGNOSTICS,
  normalizeDiagnosticFilePath,
  parseCargoVerifyDiagnostics,
  parseOxlintVerifyDiagnostics,
  parseTypeScriptVerifyDiagnostics,
  parseVitestVerifyDiagnostics,
  resolveAffectedVerificationPlan,
  resolveDirectTypecheckDirs,
  toWorkspaceRelativePosixPath,
  type VerifyDiagnostic,
  type VerifyDiagnosticsResult,
} from "./verificationDiagnostics.ts";

const MAX_STEP_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_LOG_TAIL_CHARS = 4_000;
const ANSI_ESCAPE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;:?]*[ -/]*[@-~]|\u001b[()][0-9AB]/g;

const STRIPPED_ENV_NAME =
  /^(?:ELECTRON_RUN_AS_NODE|ELECTRON_NO_ATTACH_CONSOLE|ECCODE_.*|EC_.*|GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|QUARANTINE_PATH)|.*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|COOKIE|SESSION_KEY|AUTH_HEADER).*)$/i;

const TYPESCRIPT_SOURCE_FILE = /\.[cm]?tsx?$/;
const CARGO_RELEVANT_FILE = /(?:^|\/)(?:Cargo\.(?:toml|lock)|[^/]+\.rs)$/;

const UnknownJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownJsonString);
const encodeUnknownJson = Schema.encodeOption(UnknownJsonString);

function buildSanitizedVerificationEnv(sourceEnv: NodeJS.ProcessEnv): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    if (STRIPPED_ENV_NAME.test(key)) continue;
    base[key] = value;
  }
  const utf8Env = withUtf8ProcessEnv({
    ...base,
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    TERM: "dumb",
  });
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(utf8Env)) {
    if (typeof value === "string") {
      clean[key] = value;
    }
  }
  return clean;
}

function concatUint8Arrays(chunks: ReadonlyArray<Uint8Array>, totalBytes: number): Uint8Array {
  if (chunks.length === 0 || totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0]!.byteLength === totalBytes) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function fnv1a64(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE, "");
}

function extractLogTail(stdoutText: string, stderrText: string): string | undefined {
  const combined = [stdoutText.trim(), stderrText.trim()]
    .filter((part) => part.length > 0)
    .join("\n");
  const stripped = stripAnsi(combined).trim();
  if (stripped.length === 0) return undefined;
  return stripped.length <= MAX_LOG_TAIL_CHARS
    ? stripped
    : stripped.slice(stripped.length - MAX_LOG_TAIL_CHARS);
}

function summarizeCommandFailure(
  source: ReviewDiagnosticSource,
  exitCode: number,
  logTail: string | undefined,
): string {
  if (logTail !== undefined) {
    const firstNonEmpty = logTail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (firstNonEmpty !== undefined) {
      return firstNonEmpty.slice(0, 400);
    }
  }
  return `${source} check exited with code ${exitCode}.`;
}

function toReviewDiagnosticItem(item: VerifyDiagnostic): ReviewDiagnosticItem {
  return {
    id: TrimmedNonEmptyString.make(item.id),
    source: item.source,
    severity: item.severity,
    file: item.file,
    ...(item.line === undefined ? {} : { line: item.line }),
    ...(item.column === undefined ? {} : { column: item.column }),
    ...(item.code === undefined ? {} : { code: item.code }),
    message: item.message,
  };
}

function syntheticFailureDiagnostic(
  source: ReviewDiagnosticSource,
  file: string,
  message: string,
): ReviewDiagnosticItem {
  const key = `${source}\0${file}\0error\0${message}`;
  return {
    id: TrimmedNonEmptyString.make(`vd_${fnv1a64(key)}`),
    source,
    severity: "error",
    file,
    message,
  };
}

function hasPackageTypecheckScript(manifestText: string): boolean {
  const parsedOption = decodeUnknownJson(manifestText);
  if (Option.isNone(parsedOption)) return false;
  const parsed = parsedOption.value;
  if (typeof parsed !== "object" || parsed === null || !("scripts" in parsed)) return false;
  const scripts = (parsed as { readonly scripts?: unknown }).scripts;
  if (typeof scripts !== "object" || scripts === null || !("typecheck" in scripts)) return false;
  const typecheck = (scripts as { readonly typecheck?: unknown }).typecheck;
  return typeof typecheck === "string" && typecheck.trim().length > 0;
}

function rewriteTypeScriptSubdirPaths(
  pathService: Path.Path,
  workspaceRoot: string,
  stepCwd: string,
  text: string,
): string {
  if (stepCwd === workspaceRoot) return text;
  return stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => {
      const paren =
        /^(.*)\((\d+),(\d+)\):\s+(error|warning|message|suggestion|info)\s+(TS\d+):\s*(.*)$/.exec(
          line,
        );
      if (paren !== null) {
        const rawFile = paren[1]!.trim();
        const resolved = pathService.isAbsolute(rawFile)
          ? rawFile
          : pathService.resolve(stepCwd, rawFile);
        const mapped = normalizeDiagnosticFilePath(workspaceRoot, resolved);
        return `${mapped}(${paren[2]},${paren[3]}): ${paren[4]} ${paren[5]}: ${paren[6]}`;
      }
      const colon =
        /^(.*):(\d+):(\d+)\s*[:-]?\s*(error|warning|message|suggestion|info)\s+(TS\d+):\s*(.*)$/.exec(
          line,
        );
      if (colon !== null) {
        const rawFile = colon[1]!.trim();
        const resolved = pathService.isAbsolute(rawFile)
          ? rawFile
          : pathService.resolve(stepCwd, rawFile);
        const mapped = normalizeDiagnosticFilePath(workspaceRoot, resolved);
        return `${mapped}:${colon[2]}:${colon[3]} - ${colon[4]} ${colon[5]}: ${colon[6]}`;
      }
      return line;
    })
    .join("\n");
}

function rewriteCargoSubdirPaths(
  pathService: Path.Path,
  workspaceRoot: string,
  stepCwd: string,
  text: string,
): string {
  if (stepCwd === workspaceRoot) return text;
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("{")) {
        const parsedOption = decodeUnknownJson(trimmed);
        if (
          Option.isSome(parsedOption) &&
          typeof parsedOption.value === "object" &&
          parsedOption.value !== null
        ) {
          const record = parsedOption.value as Record<string, unknown>;
          const message =
            typeof record.message === "object" && record.message !== null
              ? (record.message as Record<string, unknown>)
              : null;
          if (
            record.reason === "compiler-message" &&
            message !== null &&
            Array.isArray(message.spans)
          ) {
            const updatedSpans = message.spans.map((span) => {
              if (typeof span !== "object" || span === null) return span;
              const spanRecord = span as Record<string, unknown>;
              if (typeof spanRecord.file_name !== "string") return span;
              const resolved = pathService.isAbsolute(spanRecord.file_name)
                ? spanRecord.file_name
                : pathService.resolve(stepCwd, spanRecord.file_name);
              return {
                ...spanRecord,
                file_name: normalizeDiagnosticFilePath(workspaceRoot, resolved),
              };
            });
            const encoded = encodeUnknownJson({
              ...record,
              message: {
                ...message,
                spans: updatedSpans,
              },
            });
            if (Option.isSome(encoded)) {
              return encoded.value;
            }
          }
        }
      }
      const location = /^(\s*-->\s+)(.+?)(:\d+:\d+\s*)$/.exec(line);
      if (location !== null) {
        const rawFile = location[2]!.trim();
        const resolved = pathService.isAbsolute(rawFile)
          ? rawFile
          : pathService.resolve(stepCwd, rawFile);
        const mapped = normalizeDiagnosticFilePath(workspaceRoot, resolved);
        return `${location[1]}${mapped}${location[3]}`;
      }
      return line;
    })
    .join("\n");
}

interface SpawnedStepOutput {
  readonly exitCode: number;
  readonly stdoutBytes: Uint8Array;
  readonly stderrBytes: Uint8Array;
  readonly stdoutText: string;
  readonly stderrText: string;
  readonly outputTruncated: boolean;
}

interface ActiveVerificationRun {
  readonly fiber: Fiber.Fiber<ReviewVerifyDiffResult, ReviewVerificationError>;
  readonly cancelled: Ref.Ref<boolean>;
}

export class ReviewVerificationService extends Context.Service<
  ReviewVerificationService,
  {
    readonly verifyDiff: (
      input: ReviewVerifyDiffInput,
    ) => Effect.Effect<ReviewVerifyDiffResult, ReviewVerificationError>;
    readonly cancelVerifyDiff: (
      input: ReviewCancelVerifyDiffInput,
    ) => Effect.Effect<ReviewCancelVerifyDiffResult, ReviewVerificationError>;
    readonly verify: (
      input: ScopedVerifyInput,
    ) => Effect.Effect<ScopedVerifyResult, ReviewVerificationError>;
  }
>()("ec/review/ReviewVerificationService") {}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;

  const activeRuns = new Map<string, ActiveVerificationRun>();

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const entries = [...activeRuns.values()];
      activeRuns.clear();
      yield* Effect.forEach(
        entries,
        (entry) =>
          Ref.set(entry.cancelled, true).pipe(Effect.andThen(Fiber.interrupt(entry.fiber))),
        { concurrency: "unbounded", discard: true },
      );
    }),
  );

  const canonicalizePath = (value: string) => {
    const resolvedPath = path.resolve(value);
    return fileSystem.realPath(resolvedPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(resolvedPath)
            : Effect.fail(
                new ReviewVerificationError({
                  operation: "ReviewVerificationService.canonicalizePath",
                  detail: "Failed to resolve a path while validating the verification workspace.",
                  cause,
                }),
              ),
      }),
    );
  };

  const isAllowedWorkspacePath = Effect.fn("ReviewVerificationService.isAllowedWorkspacePath")(
    function* (candidate: string) {
      const workspaceRoot = yield* canonicalizePath(config.cwd);
      return (
        KnownWorkspaces.isWithinRoot(path, candidate, workspaceRoot) ||
        (yield* knownWorkspaces.contains(candidate))
      );
    },
  );

  const assertWorkspaceBoundCwd = Effect.fn("ReviewVerificationService.assertWorkspaceBoundCwd")(
    function* (cwd: string, operation = "ReviewVerificationService.verifyDiff") {
      const candidate = yield* canonicalizePath(cwd);
      if (!(yield* isAllowedWorkspacePath(candidate))) {
        return yield* new ReviewVerificationError({
          operation,
          detail: "Review verification cwd must stay within the configured workspace root.",
        });
      }
      const stat = yield* fileSystem.stat(candidate).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            Effect.fail(
              new ReviewVerificationError({
                operation,
                detail: `Verification workspace directory does not exist: ${cwd}`,
                cause,
              }),
            ),
        }),
      );
      if (stat.type !== "Directory") {
        return yield* new ReviewVerificationError({
          operation,
          detail: `Verification workspace path must be a directory: ${cwd}`,
        });
      }
      return candidate;
    },
  );

  const collectBoundedBytes = Effect.fn("ReviewVerificationService.collectBoundedBytes")(function* (
    stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  ) {
    const chunks: Array<Uint8Array> = [];
    let captured = 0;
    let truncated = false;
    yield* Stream.runForEach(stream, (chunk) =>
      Effect.sync(() => {
        if (chunk.byteLength === 0) return;
        if (captured >= MAX_STEP_OUTPUT_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_STEP_OUTPUT_BYTES - captured;
        if (chunk.byteLength > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          captured += remaining;
          truncated = true;
          return;
        }
        chunks.push(chunk);
        captured += chunk.byteLength;
      }),
    );
    return {
      bytes: concatUint8Arrays(chunks, captured),
      truncated,
    };
  });

  const runSpawnedStep = Effect.fn("ReviewVerificationService.runSpawnedStep")(function* (input: {
    readonly source: ReviewDiagnosticSource;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: Record<string, string>;
  }) {
    const resolved = yield* resolveSpawnCommand(input.command, input.args, {
      cwd: input.cwd,
      env: input.env,
      extendEnv: false,
    });
    const childCommand = ChildProcess.make(resolved.command, resolved.args, {
      cwd: input.cwd,
      env: input.env,
      extendEnv: false,
      shell: resolved.shell,
      forceKillAfter: "1 second",
    });

    const toStepError = (cause: unknown) =>
      new ReviewVerificationError({
        operation: `ReviewVerificationService.${input.source}`,
        detail: `Failed to execute ${input.source} command "${input.command}".`,
        cause,
      });

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(childCommand).pipe(
          Effect.mapError(toStepError),
          Effect.catchDefect((cause) => Effect.fail(toStepError(cause))),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collectBoundedBytes(handle.stdout), collectBoundedBytes(handle.stderr), handle.exitCode],
          { concurrency: 3 },
        ).pipe(Effect.mapError(toStepError));
        return {
          exitCode: Number(exitCode),
          stdoutBytes: stdout.bytes,
          stderrBytes: stderr.bytes,
          stdoutText: normalizeUtf8ProcessOutput(stdout.bytes),
          stderrText: normalizeUtf8ProcessOutput(stderr.bytes),
          outputTruncated: stdout.truncated || stderr.truncated,
        } satisfies SpawnedStepOutput;
      }),
    );
  });

  const resolveTypecheckCommands = Effect.fn("ReviewVerificationService.resolveTypecheckCommands")(
    function* (
      workspaceRoot: string,
      planTypecheckDirs: ReadonlyArray<string>,
      lintFiles: ReadonlyArray<string>,
    ) {
      const candidateDirs =
        planTypecheckDirs.length > 0
          ? planTypecheckDirs
          : lintFiles.some((file) => TYPESCRIPT_SOURCE_FILE.test(file))
            ? ["."]
            : [];
      const commands: Array<{
        readonly stepCwd: string;
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      }> = [];

      for (const dir of candidateDirs) {
        const stepCwd = dir === "." ? workspaceRoot : path.join(workspaceRoot, ...dir.split("/"));
        const manifestText = yield* fileSystem
          .readFileString(path.join(stepCwd, "package.json"))
          .pipe(Effect.orElseSucceed(() => null));
        if (manifestText !== null && hasPackageTypecheckScript(manifestText)) {
          commands.push({ stepCwd, command: "vp", args: ["run", "typecheck"] });
          continue;
        }
        const hasTsconfig = yield* fileSystem
          .exists(path.join(stepCwd, "tsconfig.json"))
          .pipe(Effect.orElseSucceed(() => false));
        if (hasTsconfig) {
          commands.push({
            stepCwd,
            command: "vp",
            args: ["exec", "tsc", "--noEmit", "--pretty", "false"],
          });
        }
      }
      return commands;
    },
  );

  const resolveCargoDirectories = Effect.fn("ReviewVerificationService.resolveCargoDirectories")(
    function* (workspaceRoot: string, targetFiles: ReadonlyArray<string>) {
      const rustFiles = targetFiles.filter((file) => CARGO_RELEVANT_FILE.test(file));
      if (rustFiles.length === 0) return [] as ReadonlyArray<string>;

      const cargoDirs = new Set<string>();
      for (const relFile of rustFiles) {
        let currentDir = path.dirname(path.join(workspaceRoot, ...relFile.split("/")));
        while (KnownWorkspaces.isWithinRoot(path, currentDir, workspaceRoot)) {
          const exists = yield* fileSystem
            .exists(path.join(currentDir, "Cargo.toml"))
            .pipe(Effect.orElseSucceed(() => false));
          if (exists) {
            cargoDirs.add(currentDir);
            break;
          }
          const parent = path.dirname(currentDir);
          if (parent === currentDir) break;
          currentDir = parent;
        }
      }
      return [...cargoDirs].sort();
    },
  );

  const verifyDiff: ReviewVerificationService["Service"]["verifyDiff"] = Effect.fn(
    "ReviewVerificationService.verifyDiff",
  )(function* (input) {
    const candidateCwd = yield* assertWorkspaceBoundCwd(input.cwd);

    let normalizedPaths: ReadonlyArray<typeof TrimmedNonEmptyString.Type> | undefined;
    if (input.paths !== undefined) {
      const normalized = GitVcsDriver.normalizeScopedReviewPaths(input.paths);
      if (!normalized.ok) {
        return yield* new ReviewVerificationError({
          operation: "ReviewVerificationService.verifyDiff",
          detail: `Invalid scoped verification path "${normalized.invalidPath}": ${normalized.reason}`,
        });
      }
      normalizedPaths = normalized.paths;
    }

    if (activeRuns.has(input.runId)) {
      return yield* new ReviewVerificationError({
        operation: "ReviewVerificationService.verifyDiff",
        detail: `Verification run "${input.runId}" is already in progress.`,
      });
    }

    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const completedChecks: Array<ReviewVerifyCheckResult> = [];
    const collectedDiagnostics: Array<ReviewDiagnosticItem> = [];
    const seenDiagnosticIds = new Set<string>();
    let diagnosticsTruncated = false;
    let currentSource: ReviewDiagnosticSource | null = null;
    let currentStepStartMs = 0;

    const appendDiagnostics = (
      items: ReadonlyArray<ReviewDiagnosticItem>,
      stepTruncated: boolean,
    ) => {
      if (stepTruncated) diagnosticsTruncated = true;
      for (const item of items) {
        if (seenDiagnosticIds.has(item.id)) continue;
        seenDiagnosticIds.add(item.id);
        if (collectedDiagnostics.length < MAX_VERIFY_DIAGNOSTICS) {
          collectedDiagnostics.push(item);
        } else {
          diagnosticsTruncated = true;
        }
      }
    };

    const finalizeParsedGate = (params: {
      readonly source: ReviewDiagnosticSource;
      readonly exitCode: number;
      readonly durationMs: number;
      readonly parsed: VerifyDiagnosticsResult;
      readonly useScopedDiagnostics: boolean;
      readonly logTail: string | undefined;
      readonly fallbackFile: string;
    }): ReviewVerifyCheckResult => {
      const items = params.parsed.diagnostics.map(toReviewDiagnosticItem);
      let errorCount = params.parsed.errorCount;
      const warningCount = params.parsed.warningCount;
      const outOfScopeErrorCount = params.parsed.outOfScopeErrorCount;

      const failedSolelyOutOfScope =
        params.exitCode !== 0 &&
        params.useScopedDiagnostics &&
        errorCount === 0 &&
        outOfScopeErrorCount > 0;
      const unparsedCrash = params.exitCode !== 0 && errorCount === 0 && !failedSolelyOutOfScope;

      appendDiagnostics(items, params.parsed.truncated);
      if (unparsedCrash) {
        errorCount = 1;
        appendDiagnostics(
          [
            syntheticFailureDiagnostic(
              params.source,
              params.fallbackFile,
              summarizeCommandFailure(params.source, params.exitCode, params.logTail),
            ),
          ],
          false,
        );
      }

      const status: ReviewVerifyCheckResult["status"] = errorCount > 0 ? "failed" : "passed";
      return {
        source: params.source,
        status,
        exitCode: params.exitCode,
        durationMs: params.durationMs,
        errorCount,
        warningCount,
        ...(params.useScopedDiagnostics || outOfScopeErrorCount > 0
          ? { outOfScopeErrorCount }
          : {}),
        ...(params.logTail !== undefined ? { logTail: params.logTail } : {}),
      };
    };

    const runWorkflow = Effect.gen(function* () {
      const changed = yield* git
        .listReviewChangedPaths({
          cwd: candidateCwd,
          ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ReviewVerificationError({
                operation: "ReviewVerificationService.listChangedPaths",
                detail: cause.detail,
                cause,
              }),
          ),
        );

      let effectiveRoot = candidateCwd;
      if (changed.worktreeRoot !== null) {
        const canonicalWorktree = yield* canonicalizePath(changed.worktreeRoot);
        if (yield* isAllowedWorkspacePath(canonicalWorktree)) {
          effectiveRoot = canonicalWorktree;
        }
      }

      const explicitPaths =
        normalizedPaths !== undefined && normalizedPaths.length > 0 ? normalizedPaths : undefined;
      const hasExplicitPaths = explicitPaths !== undefined;
      const targetFiles =
        explicitPaths !== undefined
          ? explicitPaths.flatMap((entry) => {
              const rel = toWorkspaceRelativePosixPath(effectiveRoot, entry);
              return rel === undefined || rel === "" ? [] : [rel];
            })
          : changed.files;
      const useScopedDiagnostics = input.scopedOnly ?? hasExplicitPaths;
      const scopedFiles = useScopedDiagnostics ? targetFiles : undefined;
      const fallbackFile = targetFiles[0] ?? "";

      const plan = resolveAffectedVerificationPlan(effectiveRoot, targetFiles);
      const hostEnv = yield* HostProcess.Environment;
      const sanitizedEnv = buildSanitizedVerificationEnv(hostEnv);

      currentSource = "typecheck";
      currentStepStartMs = yield* Clock.currentTimeMillis;
      const typecheckCommands =
        targetFiles.length === 0
          ? []
          : yield* resolveTypecheckCommands(effectiveRoot, plan.typecheckDirs, plan.lintFiles);
      if (typecheckCommands.length === 0) {
        completedChecks.push({
          source: "typecheck",
          status: "skipped",
          exitCode: null,
          durationMs: 0,
          errorCount: 0,
          warningCount: 0,
        });
      } else {
        const rewrittenChunks: Array<string> = [];
        const stdoutLogs: Array<string> = [];
        const stderrLogs: Array<string> = [];
        let worstExitCode = 0;
        for (const cmd of typecheckCommands) {
          const stepResult = yield* runSpawnedStep({
            source: "typecheck",
            command: cmd.command,
            args: cmd.args,
            cwd: cmd.stepCwd,
            env: sanitizedEnv,
          });
          if (stepResult.exitCode !== 0 && worstExitCode === 0) {
            worstExitCode = stepResult.exitCode;
          }
          stdoutLogs.push(stepResult.stdoutText);
          stderrLogs.push(stepResult.stderrText);
          const combinedStepText = [stepResult.stdoutText, stepResult.stderrText]
            .filter((part) => part.length > 0)
            .join("\n");
          rewrittenChunks.push(
            rewriteTypeScriptSubdirPaths(path, effectiveRoot, cmd.stepCwd, combinedStepText),
          );
        }
        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - currentStepStartMs);
        const parsed = parseTypeScriptVerifyDiagnostics({
          output: rewrittenChunks.join("\n"),
          workspaceRoot: effectiveRoot,
          ...(scopedFiles !== undefined ? { scopedFiles } : {}),
        });
        completedChecks.push(
          finalizeParsedGate({
            source: "typecheck",
            exitCode: worstExitCode,
            durationMs,
            parsed,
            useScopedDiagnostics,
            logTail: extractLogTail(stdoutLogs.join("\n"), stderrLogs.join("\n")),
            fallbackFile,
          }),
        );
      }
      currentSource = null;

      currentSource = "lint";
      currentStepStartMs = yield* Clock.currentTimeMillis;
      if (plan.lintFiles.length === 0) {
        completedChecks.push({
          source: "lint",
          status: "skipped",
          exitCode: null,
          durationMs: 0,
          errorCount: 0,
          warningCount: 0,
        });
      } else {
        const stepResult = yield* runSpawnedStep({
          source: "lint",
          command: "vp",
          args: ["lint", "--format", "json", ...plan.lintFiles],
          cwd: effectiveRoot,
          env: sanitizedEnv,
        });
        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - currentStepStartMs);
        const trimmedStdout = stepResult.stdoutText.trim();
        const lintParseOutput =
          trimmedStdout.startsWith("{") || trimmedStdout.startsWith("[")
            ? stepResult.stdoutBytes
            : [stepResult.stdoutText, stepResult.stderrText]
                .filter((part) => part.length > 0)
                .join("\n");
        const parsed = parseOxlintVerifyDiagnostics({
          output: lintParseOutput,
          workspaceRoot: effectiveRoot,
          ...(scopedFiles !== undefined ? { scopedFiles } : {}),
        });
        completedChecks.push(
          finalizeParsedGate({
            source: "lint",
            exitCode: stepResult.exitCode,
            durationMs,
            parsed,
            useScopedDiagnostics,
            logTail: extractLogTail(stepResult.stdoutText, stepResult.stderrText),
            fallbackFile,
          }),
        );
      }
      currentSource = null;

      currentSource = "test";
      currentStepStartMs = yield* Clock.currentTimeMillis;
      if (plan.vitestFiles.length === 0 && plan.nodeTestFiles.length === 0) {
        completedChecks.push({
          source: "test",
          status: "skipped",
          exitCode: null,
          durationMs: 0,
          errorCount: 0,
          warningCount: 0,
        });
      } else {
        const testOutputs: Array<string> = [];
        const stdoutLogs: Array<string> = [];
        const stderrLogs: Array<string> = [];
        let worstExitCode = 0;

        if (plan.vitestFiles.length > 0) {
          const vitestStep = yield* runSpawnedStep({
            source: "test",
            command: "vp",
            args: ["test", "run", "--passWithNoTests", ...plan.vitestFiles],
            cwd: effectiveRoot,
            env: sanitizedEnv,
          });
          if (vitestStep.exitCode !== 0 && worstExitCode === 0) {
            worstExitCode = vitestStep.exitCode;
          }
          stdoutLogs.push(vitestStep.stdoutText);
          stderrLogs.push(vitestStep.stderrText);
          testOutputs.push(
            [vitestStep.stdoutText, vitestStep.stderrText]
              .filter((part) => part.length > 0)
              .join("\n"),
          );
        }

        if (plan.nodeTestFiles.length > 0) {
          const nodeStep = yield* runSpawnedStep({
            source: "test",
            command: "node",
            args: ["--test", ...plan.nodeTestFiles],
            cwd: effectiveRoot,
            env: sanitizedEnv,
          });
          if (nodeStep.exitCode !== 0 && worstExitCode === 0) {
            worstExitCode = nodeStep.exitCode;
          }
          stdoutLogs.push(nodeStep.stdoutText);
          stderrLogs.push(nodeStep.stderrText);
          testOutputs.push(
            [nodeStep.stdoutText, nodeStep.stderrText].filter((part) => part.length > 0).join("\n"),
          );
        }

        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - currentStepStartMs);
        // Sibling test files selected by changed source files belong to the pinned test scope.
        const testScopedFiles =
          scopedFiles === undefined
            ? undefined
            : [...new Set([...scopedFiles, ...plan.vitestFiles, ...plan.nodeTestFiles])];
        const parsed = parseVitestVerifyDiagnostics({
          output: testOutputs.join("\n"),
          workspaceRoot: effectiveRoot,
          ...(testScopedFiles !== undefined ? { scopedFiles: testScopedFiles } : {}),
        });
        completedChecks.push(
          finalizeParsedGate({
            source: "test",
            exitCode: worstExitCode,
            durationMs,
            parsed,
            useScopedDiagnostics,
            logTail: extractLogTail(stdoutLogs.join("\n"), stderrLogs.join("\n")),
            fallbackFile: plan.vitestFiles[0] ?? plan.nodeTestFiles[0] ?? fallbackFile,
          }),
        );
      }
      currentSource = null;

      const cargoDirs = yield* resolveCargoDirectories(effectiveRoot, targetFiles);
      if (cargoDirs.length > 0) {
        currentSource = "cargo";
        currentStepStartMs = yield* Clock.currentTimeMillis;
        const cargoOutputs: Array<string> = [];
        const stdoutLogs: Array<string> = [];
        const stderrLogs: Array<string> = [];
        let worstExitCode = 0;

        for (const cargoDir of cargoDirs) {
          const cargoStep = yield* runSpawnedStep({
            source: "cargo",
            command: "cargo",
            args: ["check", "--message-format=json"],
            cwd: cargoDir,
            env: sanitizedEnv,
          });
          if (cargoStep.exitCode !== 0 && worstExitCode === 0) {
            worstExitCode = cargoStep.exitCode;
          }
          stdoutLogs.push(cargoStep.stdoutText);
          stderrLogs.push(cargoStep.stderrText);
          const combined = [cargoStep.stdoutText, cargoStep.stderrText]
            .filter((part) => part.length > 0)
            .join("\n");
          cargoOutputs.push(rewriteCargoSubdirPaths(path, effectiveRoot, cargoDir, combined));
        }

        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - currentStepStartMs);
        const parsed = parseCargoVerifyDiagnostics({
          output: cargoOutputs.join("\n"),
          workspaceRoot: effectiveRoot,
          ...(scopedFiles !== undefined ? { scopedFiles } : {}),
        });
        completedChecks.push(
          finalizeParsedGate({
            source: "cargo",
            exitCode: worstExitCode,
            durationMs,
            parsed,
            useScopedDiagnostics,
            logTail: extractLogTail(stdoutLogs.join("\n"), stderrLogs.join("\n")),
            fallbackFile,
          }),
        );
        currentSource = null;
      }

      if (input.verifyCmd !== undefined) {
        currentSource = "verify_cmd";
        currentStepStartMs = yield* Clock.currentTimeMillis;
        const isWin32 = (yield* HostProcess.Platform) === "win32";
        const shellStep = isWin32
          ? yield* runSpawnedStep({
              source: "verify_cmd",
              command: "powershell.exe",
              args: [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `${WINDOWS_POWERSHELL_UTF8_PREAMBLE} ${input.verifyCmd}`,
              ],
              cwd: effectiveRoot,
              env: sanitizedEnv,
            })
          : yield* runSpawnedStep({
              source: "verify_cmd",
              command: "/bin/sh",
              args: ["-c", input.verifyCmd],
              cwd: effectiveRoot,
              env: sanitizedEnv,
            });
        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - currentStepStartMs);
        const logTail = extractLogTail(shellStep.stdoutText, shellStep.stderrText);
        if (shellStep.exitCode === 0) {
          completedChecks.push({
            source: "verify_cmd",
            status: "passed",
            exitCode: 0,
            durationMs,
            errorCount: 0,
            warningCount: 0,
            ...(logTail !== undefined ? { logTail } : {}),
          });
        } else {
          const message = summarizeCommandFailure("verify_cmd", shellStep.exitCode, logTail);
          appendDiagnostics(
            [syntheticFailureDiagnostic("verify_cmd", fallbackFile, message)],
            false,
          );
          completedChecks.push({
            source: "verify_cmd",
            status: "failed",
            exitCode: shellStep.exitCode,
            durationMs,
            errorCount: 1,
            warningCount: 0,
            ...(logTail !== undefined ? { logTail } : {}),
          });
        }
        currentSource = null;
      }

      const completedAt = DateTime.formatIso(yield* DateTime.now);
      const anyFailed = completedChecks.some((check) => check.status === "failed");
      return {
        runId: input.runId,
        cwd: input.cwd,
        status: anyFailed ? ("failed" as const) : ("passed" as const),
        startedAt,
        completedAt,
        checks: completedChecks,
        diagnostics: collectedDiagnostics,
        truncated: diagnosticsTruncated,
      } satisfies ReviewVerifyDiffResult;
    });

    const cancelledRef = yield* Ref.make(false);
    const fiber = yield* Effect.forkDetach(runWorkflow);
    activeRuns.set(input.runId, { fiber, cancelled: cancelledRef });

    const exit = yield* Fiber.await(fiber).pipe(
      Effect.onInterrupt(() =>
        Ref.set(cancelledRef, true).pipe(Effect.andThen(Fiber.interrupt(fiber))),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (activeRuns.get(input.runId)?.fiber === fiber) {
            activeRuns.delete(input.runId);
          }
        }),
      ),
    );

    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    const wasCancelled = yield* Ref.get(cancelledRef);
    if (wasCancelled || Cause.hasInterruptsOnly(exit.cause)) {
      const nowMs = yield* Clock.currentTimeMillis;
      if (currentSource !== null) {
        completedChecks.push({
          source: currentSource,
          status: "cancelled",
          exitCode: null,
          durationMs: Math.max(0, nowMs - currentStepStartMs),
          errorCount: 0,
          warningCount: 0,
        });
      }
      const completedAt = DateTime.formatIso(yield* DateTime.now);
      return {
        runId: input.runId,
        cwd: input.cwd,
        status: "cancelled",
        startedAt,
        completedAt,
        checks: completedChecks,
        diagnostics: collectedDiagnostics,
        truncated: diagnosticsTruncated,
      };
    }

    const errorOption = Cause.findErrorOption(exit.cause);
    if (Option.isSome(errorOption)) {
      return yield* errorOption.value;
    }
    return yield* new ReviewVerificationError({
      operation: "ReviewVerificationService.verifyDiff",
      detail: "Verification failed unexpectedly.",
      cause: Cause.squash(exit.cause),
    });
  });

  const cancelVerifyDiff: ReviewVerificationService["Service"]["cancelVerifyDiff"] = Effect.fn(
    "ReviewVerificationService.cancelVerifyDiff",
  )(function* (input) {
    const active = activeRuns.get(input.runId);
    if (!active) {
      return { runId: input.runId, cancelled: false };
    }
    activeRuns.delete(input.runId);
    yield* Ref.set(active.cancelled, true);
    yield* Fiber.interrupt(active.fiber);
    return { runId: input.runId, cancelled: true };
  });

  const resolveScopedTypecheckCommands = Effect.fn(
    "ReviewVerificationService.resolveScopedTypecheckCommands",
  )(function* (
    candidateCwd: string,
    files: ReadonlyArray<string> | undefined,
  ): Effect.fn.Return<ReadonlyArray<ScopedVerifyCommandSpec>> {
    if (files !== undefined && files.length > 0) {
      const directDirs = resolveDirectTypecheckDirs(candidateCwd, files);
      if (directDirs.length === 0) {
        return [];
      }
      return yield* resolveTypecheckCommands(candidateCwd, directDirs, []);
    }
    const manifestText = yield* fileSystem
      .readFileString(path.join(candidateCwd, "package.json"))
      .pipe(Effect.orElseSucceed(() => null));
    if (manifestText !== null && hasPackageTypecheckScript(manifestText)) {
      return [{ stepCwd: candidateCwd, command: "vp", args: ["run", "typecheck"] }];
    }
    const hasTsconfig = yield* fileSystem
      .exists(path.join(candidateCwd, "tsconfig.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasTsconfig) {
      return [
        {
          stepCwd: candidateCwd,
          command: "vp",
          args: ["exec", "tsc", "--noEmit", "--pretty", "false"],
        },
      ];
    }
    return [{ stepCwd: candidateCwd, command: "vp", args: ["run", "typecheck"] }];
  });

  const verify: ReviewVerificationService["Service"]["verify"] = Effect.fn(
    "ReviewVerificationService.verify",
  )(function* (input) {
    const candidateCwd = yield* assertWorkspaceBoundCwd(
      input.cwd,
      "ReviewVerificationService.verify",
    );

    const validatedFiles = validateScopedVerifyFiles(input.files);
    if (!validatedFiles.ok) {
      return yield* new ReviewVerificationError({
        operation: "ReviewVerificationService.verify.invalidInput",
        detail: validatedFiles.message,
      });
    }
    const validatedTestName = validateScopedTestName(input.mode, input.testName);
    if (!validatedTestName.ok) {
      return yield* new ReviewVerificationError({
        operation: "ReviewVerificationService.verify.invalidInput",
        detail: validatedTestName.message,
      });
    }
    const parsedCursor = parseScopedVerifyCursor(input.cursor);
    if (!parsedCursor.ok) {
      return yield* new ReviewVerificationError({
        operation: "ReviewVerificationService.verify.invalidInput",
        detail: parsedCursor.message,
      });
    }

    const files = validatedFiles.files;
    const fallbackFile = files?.[0] ?? "";
    const maxBytes = input.maxBytes ?? DEFAULT_SCOPED_VERIFY_MAX_BYTES;
    const hostEnv = yield* HostProcess.Environment;
    const sanitizedEnv = buildSanitizedVerificationEnv(hostEnv);
    const startMs = yield* Clock.currentTimeMillis;

    if (input.mode === "test") {
      const args: Array<string> = ["test", "run"];
      if (input.testName !== undefined) {
        args.push("-t", input.testName);
      }
      if (files !== undefined) {
        args.push(...files);
      }
      const spec: ScopedVerifyCommandSpec = { stepCwd: candidateCwd, command: "vp", args };
      const step = yield* runSpawnedStep({
        source: "test",
        command: spec.command,
        args: spec.args,
        cwd: spec.stepCwd,
        env: sanitizedEnv,
      });
      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
      const parsed = parseScopedVitestOutput({
        stdout: step.stdoutText,
        stderr: step.stderrText,
        exitCode: step.exitCode,
        workspaceRoot: candidateCwd,
        fallbackFile,
      });
      const passed =
        step.exitCode === 0 && parsed.counts.errors === 0 && parsed.counts.failed === 0;
      return paginateAndCapScopedVerifyResult({
        passed,
        exitCode: step.exitCode,
        durationMs,
        command: formatScopedVerifyCommand([spec], candidateCwd),
        counts: parsed.counts,
        allFailures: parsed.failures,
        offset: parsedCursor.offset,
        maxBytes,
      });
    }

    if (input.mode === "typecheck") {
      const commands = yield* resolveScopedTypecheckCommands(candidateCwd, files);
      if (commands.length === 0) {
        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
        return {
          passed: true,
          exitCode: 0,
          durationMs,
          command: "",
          counts: {
            total: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            errors: 0,
            warnings: 0,
            ...(files !== undefined ? { targetFileErrors: 0, unrelatedErrors: 0 } : {}),
          },
          failures: [],
          truncated: false,
        };
      }
      const rewrittenChunks: Array<string> = [];
      const stdoutLogs: Array<string> = [];
      const stderrLogs: Array<string> = [];
      let worstExitCode = 0;
      let rawOutputTruncated = false;

      for (const spec of commands) {
        const step = yield* runSpawnedStep({
          source: "typecheck",
          command: spec.command,
          args: spec.args,
          cwd: spec.stepCwd,
          env: sanitizedEnv,
        });
        if (step.exitCode !== 0 && worstExitCode === 0) {
          worstExitCode = step.exitCode;
        }
        if (step.outputTruncated) {
          rawOutputTruncated = true;
        }
        stdoutLogs.push(step.stdoutText);
        stderrLogs.push(step.stderrText);
        const combined = [step.stdoutText, step.stderrText]
          .filter((part) => part.length > 0)
          .join("\n");
        rewrittenChunks.push(
          rewriteTypeScriptSubdirPaths(path, candidateCwd, spec.stepCwd, combined),
        );
      }

      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
      const parsed = parseScopedTypecheckOutput({
        output: rewrittenChunks.join("\n"),
        stdout: stdoutLogs.join("\n"),
        stderr: stderrLogs.join("\n"),
        exitCode: worstExitCode,
        workspaceRoot: candidateCwd,
        fallbackFile,
        scopedFiles: files,
      });
      const passed =
        worstExitCode === 0 && parsed.counts.errors === 0 && parsed.counts.failed === 0;
      return paginateAndCapScopedVerifyResult({
        passed,
        exitCode: worstExitCode,
        durationMs,
        command: formatScopedVerifyCommand(commands, candidateCwd),
        counts: parsed.counts,
        allFailures: parsed.failures,
        offset: parsedCursor.offset,
        maxBytes,
        rawOutputTruncated,
      });
    }

    if (input.mode === "lint") {
      const args: Array<string> = ["lint", "--format", "json"];
      if (files !== undefined) {
        args.push(...files);
      }
      const spec: ScopedVerifyCommandSpec = { stepCwd: candidateCwd, command: "vp", args };
      const step = yield* runSpawnedStep({
        source: "lint",
        command: spec.command,
        args: spec.args,
        cwd: spec.stepCwd,
        env: sanitizedEnv,
      });
      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
      const parsed = parseScopedLintOutput({
        stdoutBytes: step.stdoutBytes,
        stdoutText: step.stdoutText,
        stderrText: step.stderrText,
        exitCode: step.exitCode,
        workspaceRoot: candidateCwd,
        fallbackFile,
      });
      const passed =
        step.exitCode === 0 && parsed.counts.errors === 0 && parsed.counts.failed === 0;
      return paginateAndCapScopedVerifyResult({
        passed,
        exitCode: step.exitCode,
        durationMs,
        command: formatScopedVerifyCommand([spec], candidateCwd),
        counts: parsed.counts,
        allFailures: parsed.failures,
        offset: parsedCursor.offset,
        maxBytes,
      });
    }

    const spec: ScopedVerifyCommandSpec = {
      stepCwd: candidateCwd,
      command: "vp",
      args: ["run", "check:changed"],
    };
    const step = yield* runSpawnedStep({
      source: "verify_cmd",
      command: spec.command,
      args: spec.args,
      cwd: spec.stepCwd,
      env: sanitizedEnv,
    });
    const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
    const parsed = parseScopedCheckChangedOutput({
      stdoutText: step.stdoutText,
      stderrText: step.stderrText,
      exitCode: step.exitCode,
      workspaceRoot: candidateCwd,
      fallbackFile,
    });
    const passed = step.exitCode === 0 && parsed.counts.errors === 0 && parsed.counts.failed === 0;
    return paginateAndCapScopedVerifyResult({
      passed,
      exitCode: step.exitCode,
      durationMs,
      command: formatScopedVerifyCommand([spec], candidateCwd),
      counts: parsed.counts,
      allFailures: parsed.failures,
      offset: parsedCursor.offset,
      maxBytes,
    });
  });

  return ReviewVerificationService.of({
    verifyDiff,
    cancelVerifyDiff,
    verify,
  });
});

export const layer = Layer.effect(ReviewVerificationService, make);
