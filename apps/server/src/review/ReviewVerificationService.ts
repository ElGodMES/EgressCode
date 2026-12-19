import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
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
import * as Semaphore from "effect/Semaphore";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  CANDIDATE_EVIDENCE_PAGE_BYTES,
  ReviewVerificationError,
  TrimmedNonEmptyString,
  type CandidateEvidenceInput,
  type CandidateEvidencePage,
  type CandidateReceipt,
  type CandidateSelector,
  type FullGitCommitOid,
  type Sha256Digest,
  type ReviewCancelVerifyDiffInput,
  type ReviewCancelVerifyDiffResult,
  type ReviewDiagnosticItem,
  type ReviewDiagnosticSource,
  type ReviewVerifyCheckResult,
  type ReviewVerifyDiffInput,
  type ReviewVerifyDiffResult,
  type ScopedVerifyCounts,
  type ScopedVerifyFailure,
  type ScopedVerifyInput,
  type ScopedVerifyResult,
  type VerificationScopeFindings,
  type ThreadId,
  type VerificationEvidence,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  WINDOWS_POWERSHELL_UTF8_PREAMBLE,
  normalizeUtf8ProcessOutput,
  resolveSpawnCommand,
  SpawnExecutableResolution,
  withUtf8ProcessEnv,
} from "@egresscode/shared/shell";

import * as ServerConfig from "../config.ts";
import * as SimMemoryService from "../simMemory/SimMemoryService.ts";
import { recordSimRunOutcomeBestEffort } from "../simMemory/simRunOutcomeHelpers.ts";
import { isIndependentReviewerRole } from "../mcp/delegatedTaskModes.ts";
import {
  assertConfinedTeamFile,
  checkoutPolicy,
  computeSiblingExemptFiles,
  findTeamDelegatedTaskContextByChildThread,
  normalizeRootErrorSignature,
  persistTeamCandidateAttempt,
  cancelCheckoutEvidence,
  isCheckoutAttemptActive,
  readChecklistSourceDirectory,
  readTeamCandidateIndex,
  readTeamChecklist,
  recordChecklistVerificationAttempt,
  recordCheckoutEvidenceWithResult,
  sha256Hex,
  startCheckoutEvidence,
  teamScratchpadScope,
  type CheckoutAttemptFence,
  type TeamScratchpadChecklistItem,
  type TeamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "../vcs/GitVcsDriverCore.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import {
  candidatePolicyHash,
  readCandidateArtifact,
  readCandidateReceipt,
  sealCandidateObjects,
} from "./candidateReceiptStore.ts";
import {
  CandidateGuestAdapter,
  withCandidateRunner,
  type CandidateGuest,
  type CandidateRunnerMedia,
} from "./candidateRunner.ts";
import {
  CandidateSnapshotStore,
  prepareCandidateSnapshot,
  restoreCandidateSnapshot,
  type CandidateSnapshotProfile,
  type SealedSnapshot,
  type SnapshotSelectionBinding,
} from "./candidateSnapshot.ts";
import { captureCheckoutRevision, capturePinnedCheckout } from "./checkoutRevision.ts";
import {
  isChangedFileInChecklistScope,
  scanForbiddenDiffPatterns,
} from "./forbiddenDiffPatterns.ts";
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
  isDocsOrTestOnlyFile,
  MAX_VERIFY_DIAGNOSTICS,
  normalizeDiagnosticFilePath,
  parseCargoVerifyDiagnostics,
  parseOxlintVerifyDiagnostics,
  parseTypeScriptVerifyDiagnostics,
  parseVitestVerifyDiagnostics,
  resolveAffectedVerificationPlan,
  resolveDirectTypecheckDirs,
  stripTypeScriptSuggestionLines,
  toWorkspaceRelativePosixPath,
  type VerifyDiagnostic,
  type VerifyDiagnosticsResult,
} from "./verificationDiagnostics.ts";
import {
  diffFindingLogTail,
  MAX_LOG_TAIL_CHARS,
  prefixByCodeUnits,
  suffixByCodeUnits,
  type VerificationDiffFinding,
} from "./verificationOutput.ts";

const MAX_STEP_OUTPUT_BYTES = 4 * 1024 * 1024;
const ANSI_ESCAPE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;:?]*[ -/]*[@-~]|\u001b[()][0-9AB]/g;

const STRIPPED_ENV_NAME =
  /^(?:ELECTRON_RUN_AS_NODE|ELECTRON_NO_ATTACH_CONSOLE|ECCODE_.*|EC_.*|GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|QUARANTINE_PATH)|.*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|COOKIE|SESSION_KEY|AUTH_HEADER).*)$/i;

const TYPESCRIPT_SOURCE_FILE = /\.[cm]?tsx?$/;
const CARGO_RELEVANT_FILE = /(?:^|\/)(?:Cargo\.(?:toml|lock)|[^/]+\.rs)$/;
// Git separates patch records with LF. Unicode line separators can be part of a path.
const BINARY_PATCH_NOTICE_RE = /(?:^|\n)Binary files [^\n]+ differ\r?(?=\n|$)/;
const TEXT_PATCH_HUNK_RE = /(?:^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const BINARY_ASSET_PATH_RE =
  /\.(?:avif|bin|bmp|dll|exe|gif|gz|ico|jpe?g|mp[34]|ogg|otf|pdf|png|so|ttf|wasm|wav|web[mp]|woff2?|zip)$/i;
const FULL_HEX_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const GITDIR_LINE_RE = /^gitdir:\s*(.+)$/im;
const WORKTREE_GITDIR_RE = /(?:^|\/)worktrees(?:\/|$)/i;
const WINDOWS_POWERSHELL_UTF8_PREFIX = `${WINDOWS_POWERSHELL_UTF8_PREAMBLE.replace(/;*\s*$/u, "")}; `;
const WINDOWS_CMD_CHAIN_OPERATOR_RE = /&&|\|\|/u;
const POWERSHELL_SYNTAX_RE =
  /\$[A-Za-z_{?]|@['"{(]|\b(?:powershell|pwsh)(?:\.exe)?(?=$|[\s;|&)}])|\[(?:System\.[A-Za-z0-9_.]+|(?:Console|xml|math|regex|string|int))\]/iu;
const POWERSHELL_CMDLET_RE =
  /(?:^|[;|&({])\s*(?:Get|Set|New|Remove|Invoke|Select|Where|ForEach|Out|Write|ConvertTo|ConvertFrom|Test|Start|Stop|Measure|Sort|Group|Format)-[A-Z][A-Za-z0-9]*(?=$|[\s;|&)}])/u;
const COMMAND_NOT_FOUND_MESSAGE_RE =
  /\bENOENT\b|\bcommand not found\b|is not recognized as an internal or external command|executable file not found|cannot find the file specified/i;
const VP_NOT_FOUND_OUTPUT_RE =
  /(?:'vp'|"vp"|\bvp(?:\.cmd|\.exe)?)\s*(?:is not recognized as an internal or external command|:\s*(?:command )?not found|was not found|cannot be found)|\bThe term ['"]?vp(?:\.cmd|\.exe)?['"]? is not recognized|\bcommand not found:\s*vp\b/i;

export type NormalizedVerifyCmd =
  | { readonly kind: "skip"; readonly reason: string }
  | {
      readonly kind: "run";
      readonly command: string;
      readonly strippedToolCalls: boolean;
    };

type VerifyScanState = { quote: string | undefined; closers: string[] };

function isAtVerifyTopLevel(state: VerifyScanState): boolean {
  return state.quote === undefined && state.closers.length === 0;
}

function advanceVerifyScan(text: string, index: number, state: VerifyScanState): number {
  const character = text[index];
  if (character === "\\" && state.quote !== "'") return index + 2;
  if (state.quote !== undefined) {
    if (character === state.quote) state.quote = undefined;
  } else if (character === "'" || character === '"' || character === "`") {
    state.quote = character;
  } else if (character === "(" || character === "[" || character === "{") {
    state.closers.push(character === "(" ? ")" : character === "[" ? "]" : "}");
  } else if (
    state.closers.length > 0 &&
    (character === ")" || character === "]" || character === "}")
  ) {
    if (state.closers.pop() !== character) return -1;
  }
  return index + 1;
}

const VERIFY_TOOL_HEAD = /^(?:(?:mcp_)?eccode[._])?(?:ec_verify_diff|ec_verify)\s*(?=[({])/u;
const VERIFY_TOOL_JOIN = /^(?:[,+]|\band\b)\s*/iu;

function isNonShellVerifyToolSegment(segment: string): boolean {
  let remaining = segment.trim();
  while (remaining.length > 0) {
    const wrapped = remaining.startsWith("`");
    const call = wrapped ? remaining.slice(1).trimStart() : remaining;
    const head = VERIFY_TOOL_HEAD.exec(call);
    if (head === null) return false;

    const state: VerifyScanState = { quote: undefined, closers: [] };
    let end = head[0].length;
    do {
      end = advanceVerifyScan(call, end, state);
      if (end < 0) return false;
    } while (end < call.length && !isAtVerifyTopLevel(state));
    if (!isAtVerifyTopLevel(state)) return false;

    remaining = call.slice(end).trimStart();
    if (wrapped) {
      if (!remaining.startsWith("`")) return false;
      remaining = remaining.slice(1).trimStart();
    }
    if (remaining.length === 0) return true;
    const join = VERIFY_TOOL_JOIN.exec(remaining);
    if (join === null) return false;
    remaining = remaining.slice(join[0].length);
  }
  return false;
}

export function normalizeVerifyCmdForShell(verifyCmd: string): NormalizedVerifyCmd {
  const unchanged: NormalizedVerifyCmd = {
    kind: "run",
    command: verifyCmd,
    strippedToolCalls: false,
  };
  const trimmed = verifyCmd.trim();
  const command =
    trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.indexOf("`", 1) === trimmed.length - 1
      ? trimmed.slice(1, -1)
      : trimmed;
  const state: VerifyScanState = { quote: undefined, closers: [] };
  const segments: Array<{ text: string; separatorBefore: string }> = [];
  let start = 0;
  let separatorBefore = "";
  for (let index = 0; index < command.length;) {
    const character = command[index];
    const pair = command.slice(index, index + 2);
    const separator = !isAtVerifyTopLevel(state)
      ? undefined
      : pair === "&&" || pair === "||" || pair === "\r\n"
        ? pair
        : character === ";" || character === "\n"
          ? character
          : undefined;
    if (separator !== undefined) {
      segments.push({ text: command.slice(start, index), separatorBefore });
      index += separator.length;
      start = index;
      separatorBefore = separator;
    } else {
      index = advanceVerifyScan(command, index, state);
      if (index < 0) return unchanged;
    }
  }
  segments.push({ text: command.slice(start), separatorBefore });

  const shellSegments = segments.filter(({ text }) => !isNonShellVerifyToolSegment(text));
  if (shellSegments.length === segments.length) return unchanged;
  const kept = shellSegments.filter(({ text }) => text.trim().length > 0);
  if (kept.length === 0) {
    return {
      kind: "skip",
      reason: "Skipped non-shell ec_verify tool descriptor; covered by ec_verify_diff checks.",
    };
  }
  return {
    kind: "run",
    command: kept
      .map(({ text, separatorBefore }, index) => (index === 0 ? text : separatorBefore + text))
      .join("")
      .trim(),
    strippedToolCalls: true,
  };
}

function usesWindowsCmdChainShell(verifyCmd: string): boolean {
  return (
    WINDOWS_CMD_CHAIN_OPERATOR_RE.test(verifyCmd) &&
    !POWERSHELL_SYNTAX_RE.test(verifyCmd) &&
    !POWERSHELL_CMDLET_RE.test(verifyCmd)
  );
}

function isCommandNotFoundCause(cause: unknown): boolean {
  const visited = new Set<unknown>();
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: cause, depth: 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.value === null || current.value === undefined) continue;
    if (typeof current.value === "string") {
      if (COMMAND_NOT_FOUND_MESSAGE_RE.test(current.value)) return true;
      continue;
    }
    if (typeof current.value !== "object") continue;
    if (visited.has(current.value) || current.depth > 8) continue;
    visited.add(current.value);
    const rec = current.value as {
      readonly code?: unknown;
      readonly _tag?: unknown;
      readonly reason?: unknown;
      readonly message?: unknown;
      readonly description?: unknown;
      readonly cause?: unknown;
      readonly error?: unknown;
      readonly errors?: unknown;
    };
    if (rec.code === "ENOENT" || rec._tag === "NotFound" || rec.reason === "NotFound") {
      return true;
    }
    if (typeof rec.message === "string" && COMMAND_NOT_FOUND_MESSAGE_RE.test(rec.message)) {
      return true;
    }
    if (typeof rec.description === "string" && COMMAND_NOT_FOUND_MESSAGE_RE.test(rec.description)) {
      return true;
    }
    if (rec.cause !== undefined) stack.push({ value: rec.cause, depth: current.depth + 1 });
    if (rec.reason !== undefined) stack.push({ value: rec.reason, depth: current.depth + 1 });
    if (rec.error !== undefined) stack.push({ value: rec.error, depth: current.depth + 1 });
    if (Array.isArray(rec.errors)) {
      for (const nested of rec.errors) {
        stack.push({ value: nested, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

function hasKnownRunnerOutputMarker(text: string): boolean {
  return (
    text.includes("Test Files") ||
    text.includes("FAIL ") ||
    /\berror TS\d+:/i.test(text) ||
    /\bFound \d+ warning(?:s)? and \d+ error(?:s)?\b/i.test(text) ||
    /"diagnostics"\s*:/u.test(text)
  );
}

function isVpCommandNotFoundOutput(step: SpawnedStepOutput): boolean {
  if (step.exitCode !== 127 && step.exitCode !== 9009) return false;
  const trimmedStdout = step.stdoutText.trim();
  if (trimmedStdout.startsWith("{") || trimmedStdout.startsWith("[")) return false;
  const combined = stripAnsi(`${step.stdoutText}\n${step.stderrText}`);
  if (hasKnownRunnerOutputMarker(combined)) return false;
  if (VP_NOT_FOUND_OUTPUT_RE.test(combined)) return true;
  return (
    combined.trim().length === 0 || /\b(?:not found|not recognized|no such file)\b/i.test(combined)
  );
}

const UnknownJsonString = Schema.fromJsonString(Schema.Unknown);
const encodeVerifyEvidenceKey = Schema.encodeSync(UnknownJsonString);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownJsonString);
const encodeUnknownJson = Schema.encodeOption(UnknownJsonString);

const MAX_CONCURRENT_SCOPED_VERIFY = 3;

function scopedVerifyCacheKeys(
  mode: ScopedVerifyInput["mode"],
  workspaceRoot: string,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const normalizedRoot = (
    platform === "win32" ? workspaceRoot.replace(/\//g, "\\").toLowerCase() : workspaceRoot
  ).replace(/[\\/]+$/, "");
  if (mode === "check_changed") {
    return [`lint:${normalizedRoot}`, `test:${normalizedRoot}`, `typecheck:${normalizedRoot}`];
  }
  return [`${mode}:${normalizedRoot}`];
}

function prependWindowsPathEntry(
  env: Record<string, string>,
  entry: string,
): Record<string, string> {
  const normalizedEntry = entry.replace(/[\\/]+$/, "").toLowerCase();
  const next: Record<string, string> = {};
  let pathKey = "PATH";
  let sawPathKey = false;
  const existingEntries: Array<string> = [];
  for (const [key, value] of Object.entries(env)) {
    if (/^path$/i.test(key)) {
      if (!sawPathKey) {
        pathKey = key;
        sawPathKey = true;
      }
      for (const part of value.split(";")) {
        const trimmed = part.trim();
        if (trimmed.length === 0) continue;
        if (trimmed.replace(/[\\/]+$/, "").toLowerCase() === normalizedEntry) continue;
        existingEntries.push(trimmed);
      }
      continue;
    }
    next[key] = value;
  }
  next[pathKey] = [entry, ...existingEntries].join(";");
  return next;
}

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
  const stripped = stripTypeScriptSuggestionLines(stripAnsi(combined)).trim();
  return suffixByCodeUnits(stripped, MAX_LOG_TAIL_CHARS) || undefined;
}

function appendLogTail(previous: string | undefined, message: string): string {
  if (!previous || message.length >= MAX_LOG_TAIL_CHARS) {
    return suffixByCodeUnits(message, MAX_LOG_TAIL_CHARS);
  }
  const suffix = message.length > 0 ? `\n${message}` : "";
  return suffixByCodeUnits(previous, MAX_LOG_TAIL_CHARS - suffix.length) + suffix;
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
      return prefixByCodeUnits(firstNonEmpty, 400);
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

const VITE_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.js",
  "vite.config.mjs",
] as const;

function hasViteTypecheckTask(configText: string): boolean {
  if (!configText.includes("typecheck")) return false;
  const tasksMatch = /(?:^|[\s,{])["']?tasks["']?\s*:\s*\{/.exec(configText);
  if (tasksMatch === null) return false;
  const fromTasks = configText.slice(tasksMatch.index);
  return /(?:^|[\s,{])["']?typecheck["']?\s*:/.test(fromTasks);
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

function toForbiddenDiffDiagnostic(violation: VerificationDiffFinding): ReviewDiagnosticItem {
  return {
    id: TrimmedNonEmptyString.make(
      `lint-${fnv1a64(`forbidden|${violation.file}|${violation.line ?? ""}|${violation.rule}|${violation.message}`)}`,
    ),
    source: "lint",
    severity: "error",
    file: violation.file,
    ...(violation.line !== undefined ? { line: violation.line } : {}),
    code: violation.rule,
    message: violation.message,
  };
}

function toForbiddenDiffScopedFailure(violation: VerificationDiffFinding): ScopedVerifyFailure {
  return {
    file: violation.file,
    ...(violation.line !== undefined ? { line: violation.line } : {}),
    code: violation.rule,
    message: violation.message,
  };
}

const MAX_SCOPE_FINDING_PATHS = 10;

function summarizeScopeFindings(
  violations: ReadonlyArray<VerificationDiffFinding>,
): VerificationScopeFindings {
  const paths = [...new Set(violations.map((violation) => violation.file))];
  return {
    count: violations.length,
    paths: paths.slice(0, MAX_SCOPE_FINDING_PATHS),
    pathsTruncated: paths.length > MAX_SCOPE_FINDING_PATHS,
    rules: [...new Set(violations.map((violation) => violation.rule))],
  };
}

function circuitBreakerDiagnostic(file: string, summary: string): ReviewDiagnosticItem {
  return {
    id: TrimmedNonEmptyString.make(`verify_cmd-${fnv1a64(`circuit_breaker|${file}|${summary}`)}`),
    source: "verify_cmd",
    severity: "error",
    file,
    code: "circuit_breaker_tripped",
    message: summary,
  };
}

function readNullTerminatedFields(stdout: string) {
  return stdout === "" ? [] : stdout.endsWith("\0") ? stdout.slice(0, -1).split("\0") : undefined;
}

function parseRawDiffInventory(stdout: string) {
  const fields = readNullTerminatedFields(stdout);
  if (fields === undefined) return undefined;
  const changes: Array<{ record: string; files: ReadonlyArray<string> }> = [];
  for (let index = 0; index < fields.length;) {
    const start = index;
    const header = fields[index++];
    const status = /^:[0-7]{6} [0-7]{6} [0-9a-f]+ [0-9a-f]+ ([ACDMRTUXB])\d*$/.exec(
      header ?? "",
    )?.[1];
    const from = fields[index++];
    if (status === undefined || !from) return undefined;
    const files = [from];
    if (status === "R" || status === "C") {
      const to = fields[index++];
      if (!to) return undefined;
      files.push(to);
    }
    changes.push({ record: fields.slice(start, index).join("\0"), files });
  }
  return changes;
}

function splitRawDiffPatch(stdout: string) {
  if (stdout === "") return { inventory: "", patch: "" };
  // Git ends the NUL-terminated raw records with one extra NUL before the patch.
  const separator = stdout.indexOf("\0\0");
  if (separator < 0 || separator + 2 === stdout.length) return undefined;
  return { inventory: stdout.slice(0, separator + 1), patch: stdout.slice(separator + 2) };
}

type ResolvedDiffBase =
  | { readonly tree: string; readonly error?: never }
  | {
      readonly tree?: never;
      readonly error: string;
    };

const fingerprintPatch = Effect.fn("ReviewVerificationService.fingerprintPatch")((patch: string) =>
  Effect.promise(() =>
    globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(patch)),
  ).pipe(Effect.map((digest) => Buffer.from(digest).toString("hex"))),
);

function deriveDiffRootErrorSignature(
  diagnostics: ReadonlyArray<ReviewDiagnosticItem>,
  checks: ReadonlyArray<ReviewVerifyCheckResult>,
): string {
  const primaryError = diagnostics.find((diag) => diag.severity === "error");
  if (primaryError !== undefined) {
    const parts = [
      primaryError.source,
      primaryError.code ?? "",
      primaryError.file,
      primaryError.message,
    ].filter((part) => part.length > 0);
    return normalizeRootErrorSignature(parts.join(" "));
  }
  const failedCheck = checks.find((check) => check.status === "failed");
  if (failedCheck !== undefined) {
    return normalizeRootErrorSignature(
      `${failedCheck.source} ${failedCheck.logTail ?? `exit code ${failedCheck.exitCode ?? 1}`}`,
    );
  }
  return "";
}

// Only a parsed diagnostic names the file that failed. A captured output tail is pinned to a
// fallback file, so it cannot attribute a failure to a checklist item.
function hasDiagnosticLocation(entry: {
  readonly file: string;
  readonly code?: string | undefined;
  readonly line?: number | undefined;
}): boolean {
  return entry.file.length > 0 && (entry.code !== undefined || entry.line !== undefined);
}

// A nonzero typecheck step must explain itself with a parsed error in its own output, so another
// package's error cannot stand in for its crash or warning-only failure.
function isUnexplainedTypecheckStep(exitCode: number, output: string, workspaceRoot: string) {
  return (
    exitCode !== 0 &&
    parseTypeScriptVerifyDiagnostics({
      output,
      workspaceRoot,
      maxDiagnostics: Number.POSITIVE_INFINITY,
    }).errorCount === 0
  );
}

// Stands for any file under a checklist directory or glob, whether or not it exists yet.
const CHECKLIST_TREE_PROBE_FILE = "__ec_checklist_scope__.ts";
const CHECKLIST_GLOB_SEGMENT = /[*?]/;

function deriveScopedRootErrorSignature(
  failures: ReadonlyArray<ScopedVerifyFailure>,
  command: string,
  exitCode: number,
): string {
  const primary = failures[0];
  if (primary !== undefined) {
    const parts = [
      primary.code ?? "",
      primary.file,
      primary.testName ?? "",
      primary.message,
    ].filter((part) => part.length > 0);
    return normalizeRootErrorSignature(parts.join(" "));
  }
  return normalizeRootErrorSignature(`${command} exit code ${exitCode}`);
}

interface LinkedChecklistItemSnapshot {
  readonly id: string;
  readonly files?: ReadonlyArray<string>;
  readonly exemptFiles?: ReadonlyArray<string>;
  readonly acceptanceCriteria?: string;
  readonly baseSha?: string;
  readonly verifyCmd?: string;
}

export interface CandidateBinding {
  readonly teamScope: TeamScratchpadScope;
  readonly checklistItemId: CandidateEvidenceInput["checklistItemId"];
  readonly callerThreadId: ThreadId;
  readonly authority: "select-and-replay" | "replay";
  readonly root: string;
  readonly sourceDirectoryId: string;
  readonly baseCommit: FullGitCommitOid;
  readonly command: string;
  readonly policyHash: Sha256Digest;
}

export class CandidateVerificationBackend extends Context.Service<
  CandidateVerificationBackend,
  {
    readonly verify: (
      binding: CandidateBinding,
      selector: CandidateSelector,
      runId: ReviewVerifyDiffInput["runId"],
    ) => Effect.Effect<
      ReviewVerifyDiffResult & { readonly candidateReceipt: CandidateReceipt },
      ReviewVerificationError
    >;
    readonly readReceipt: (
      binding: CandidateBinding,
      receiptId: Sha256Digest,
    ) => Effect.Effect<
      | {
          readonly teamThreadId: ThreadId;
          // Load the original policy hash from the receipt record, not the requested binding.
          readonly policyHash: Sha256Digest;
          readonly receipt: CandidateReceipt;
        }
      | undefined,
      ReviewVerificationError
    >;
    readonly readArtifactPage: (
      binding: CandidateBinding,
      input: CandidateEvidenceInput,
    ) => Effect.Effect<CandidateEvidencePage, ReviewVerificationError>;
  }
>()("ec/review/ReviewVerificationService/CandidateVerificationBackend") {}

export interface VerificationProtocolOptions {
  readonly checklistVerifyCmd?: string;
  readonly verifiedRun?: SimMemoryService.SimRunRef | undefined;
  readonly candidateBinding?: CandidateBinding;
  readonly teamThreadId?: ThreadId;
  readonly teamScope?: TeamScratchpadScope;
  readonly checklistItemId?: string;
  readonly callerThreadId?: ThreadId;
  readonly leaderCheckoutRoot?: string;
  readonly readLeaderCheckoutRoot?: Effect.Effect<string | undefined>;
  readonly isIndependentReviewer?: boolean;
  readonly isolation?: "worktree" | "shared";
  readonly checklistItem?: LinkedChecklistItemSnapshot;
}

const candidateDenied = () =>
  new ReviewVerificationError({
    operation: "CandidateVerification.denied",
    detail: "The caller is not authorized for this candidate, checklist item, or artifact.",
  });

const candidateUnavailable = () =>
  new ReviewVerificationError({
    operation: "CandidateVerification.unavailable",
    detail: "Immutable candidate verification is unavailable. Live verification was not run.",
  });

const candidateBackend = Effect.fn("CandidateVerification.requireBackend")(function* (
  fallback?: CandidateVerificationBackend["Service"],
) {
  const backend = yield* Effect.serviceOption(CandidateVerificationBackend);
  if (Option.isSome(backend)) return backend.value;
  if (fallback !== undefined) return fallback;
  return yield* candidateUnavailable();
});

const readBoundCandidateReceipt = Effect.fn("CandidateVerification.readBoundReceipt")(function* (
  backend: CandidateVerificationBackend["Service"],
  binding: CandidateBinding,
  receiptId: Sha256Digest,
) {
  const record = yield* backend.readReceipt(binding, receiptId);
  if (
    record === undefined ||
    record.teamThreadId !== binding.teamScope.teamThreadId ||
    record.policyHash !== binding.policyHash ||
    record.receipt.id !== receiptId ||
    record.receipt.checklistItemId !== binding.checklistItemId ||
    record.receipt.baseCommit !== binding.baseCommit
  ) {
    return yield* candidateDenied();
  }
  return record.receipt;
});

export const verifyCandidateDiff = Effect.fn("CandidateVerification.verifyDiff")(function* (
  input: ReviewVerifyDiffInput,
  binding?: CandidateBinding,
  fallback?: CandidateVerificationBackend["Service"],
) {
  const selector = input.candidate;
  if (
    binding === undefined ||
    selector === undefined ||
    input.threadId !== binding.callerThreadId ||
    input.checklistItemId !== binding.checklistItemId ||
    input.cwd !== binding.root ||
    input.baseRef !== undefined ||
    input.verifyCmd !== undefined ||
    input.paths !== undefined ||
    input.scopedOnly !== undefined ||
    ("commit" in selector && binding.authority !== "select-and-replay")
  ) {
    return yield* candidateDenied();
  }
  const backend = yield* candidateBackend(fallback);
  const previous =
    selector.receiptId === undefined
      ? undefined
      : yield* readBoundCandidateReceipt(backend, binding, selector.receiptId);
  const result = yield* backend.verify(binding, selector, input.runId);
  const receipt = result.candidateReceipt;
  if (
    receipt === undefined ||
    receipt.checklistItemId !== binding.checklistItemId ||
    receipt.baseCommit !== binding.baseCommit ||
    receipt.commit !== (previous?.commit ?? selector.commit) ||
    receipt.profileDigest !== (previous?.profileDigest ?? selector.profileDigest) ||
    (previous !== undefined &&
      (receipt.inputId !== previous.inputId || receipt.tree !== previous.tree))
  ) {
    return yield* new ReviewVerificationError({
      operation: "CandidateVerification.verifyDiff",
      detail: "The verification result did not attest to the selected immutable input.",
    });
  }
  return result;
});

export const readCandidateEvidence = Effect.fn("CandidateVerification.readEvidence")(function* (
  input: CandidateEvidenceInput,
  binding: CandidateBinding,
  fallback?: CandidateVerificationBackend["Service"],
) {
  if (input.checklistItemId !== binding.checklistItemId) return yield* candidateDenied();
  const backend = yield* candidateBackend(fallback);
  const receipt = yield* readBoundCandidateReceipt(backend, binding, input.receiptId);
  if (
    !Object.values(receipt.checks).some((artifacts) =>
      Object.values(artifacts).includes(input.artifactDigest),
    )
  ) {
    return yield* candidateDenied();
  }
  const page = yield* backend.readArtifactPage(binding, input);
  const byteLength = Buffer.byteLength(page.bytesBase64, "base64");
  if (
    page.sha256 !== input.artifactDigest ||
    byteLength > CANDIDATE_EVIDENCE_PAGE_BYTES ||
    (page.nextOffset !== null &&
      (byteLength === 0 || page.nextOffset !== (input.offset ?? 0) + byteLength))
  ) {
    return yield* new ReviewVerificationError({
      operation: "CandidateVerification.readEvidence",
      detail: "The evidence backend returned an invalid artifact page.",
    });
  }
  return page;
});

const CANDIDATE_SCOPE_STAGE = "diff_scope";
const CANDIDATE_IMPLICIT_STAGES = ["typecheck", "lint", "test", "cargo"] as const;
const CANDIDATE_RESULT_SOURCES: ReadonlySet<string> = new Set([
  ...CANDIDATE_IMPLICIT_STAGES,
  "verify_cmd",
]);
const isReviewVerificationError = Schema.is(ReviewVerificationError);
const MAX_CANDIDATE_EVIDENCE_BYTES = 64 * 1024 * 1024;
const MAX_CANDIDATE_MEDIA_MANIFEST_BYTES = 32 * 1024 * 1024;
const CANDIDATE_SHA256_RE = /^[0-9a-f]{64}$/;
const CANDIDATE_MEDIA_VERSION = "ec-candidate-media/v1";

/** Operator-approved execution profile resolved from host configuration, never from a request. */
export interface CandidateExecutionProfile {
  readonly snapshot: CandidateSnapshotProfile;
  readonly runnerManifest: Uint8Array;
  readonly baseGuestRoot: string;
  readonly dependencyGuestRoot: string;
  readonly verifier: CandidateRunnerMedia;
  readonly toolchain: CandidateRunnerMedia;
  readonly maxEvidenceBytes?: number;
}

export type CandidateSelectionSource = Pick<
  SnapshotSelectionBinding,
  "gitDirectory" | "commonDirectory" | "candidateProvenance"
>;

// Trusted composition installs this with CandidateGuestAdapter. Without both, candidate mode fails closed.
export class CandidateExecutionHost extends Context.Service<
  CandidateExecutionHost,
  {
    readonly resolveProfile: (
      binding: CandidateBinding,
      profileDigest: Sha256Digest,
    ) => Effect.Effect<CandidateExecutionProfile | undefined, ReviewVerificationError>;
    readonly resolveSelection: (
      binding: CandidateBinding,
      commit: FullGitCommitOid,
    ) => Effect.Effect<CandidateSelectionSource | undefined, ReviewVerificationError>;
  }
>()("ec/review/ReviewVerificationService/CandidateExecutionHost") {}

const candidateError = (operation: string, detail: string, cause?: unknown) =>
  new ReviewVerificationError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const CandidateMediaManifest = Schema.Struct({
  version: Schema.Literal(CANDIDATE_MEDIA_VERSION),
  kind: Schema.Literals(["base", "candidate", "dependencies"]),
  guestRoot: Schema.String,
  files: Schema.Array(
    Schema.Struct({
      guestPath: Schema.String,
      mode: Schema.Literals(["100644", "100755"]),
      digest: Schema.String,
      size: Schema.Number,
    }),
  ),
});
type CandidateMediaManifest = typeof CandidateMediaManifest.Type;
const decodeCandidateMediaManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(CandidateMediaManifest),
);
const encodeCandidateMediaManifest = Schema.encodeEffect(
  Schema.fromJsonString(CandidateMediaManifest),
);

const RunnerManifestStages = Schema.fromJsonString(
  Schema.Struct({
    stages: Schema.Record(
      Schema.String,
      Schema.Struct({ launch: Schema.Struct({ kind: Schema.Literals(["exec", "read"]) }) }),
    ),
  }),
);
const decodeRunnerManifestStages = Schema.decodeUnknownOption(RunnerManifestStages);

const readSealedCandidateBytes = Effect.fn("CandidateVerification.readSealedBytes")(function* (
  digest: string,
  maxBytes: number,
) {
  if (!CANDIDATE_SHA256_RE.test(digest)) {
    return yield* candidateError("CandidateVerification.evidence", "Invalid sealed object digest.");
  }
  const store = yield* CandidateSnapshotStore;
  const collected = yield* store.get(digest).pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Array<Uint8Array>, size: 0 }),
      (acc, chunk) =>
        chunk.byteLength > maxBytes - acc.size
          ? Effect.fail(
              candidateError(
                "CandidateVerification.evidence",
                "A sealed candidate object exceeds its read limit.",
              ),
            )
          : Effect.sync(() => {
              acc.chunks.push(chunk);
              acc.size += chunk.byteLength;
              return acc;
            }),
    ),
  );
  const bytes = Buffer.concat(collected.chunks, collected.size);
  if (sha256Hex(bytes) !== digest) {
    return yield* candidateError(
      "CandidateVerification.evidence",
      "A sealed candidate object does not match its digest.",
    );
  }
  return bytes;
});

/** Resolves a guest media descriptor to the sealed file list an adapter must stage read-only. */
export const readCandidateMediaFiles = Effect.fn("CandidateVerification.readMediaFiles")(function* (
  digest: string,
) {
  const bytes = yield* readSealedCandidateBytes(digest, MAX_CANDIDATE_MEDIA_MANIFEST_BYTES);
  const decoded = decodeCandidateMediaManifest(new TextDecoder().decode(bytes));
  if (Option.isNone(decoded)) {
    return yield* candidateError("CandidateVerification.media", "Invalid sealed media manifest.");
  }
  return decoded.value;
});

const sealCandidateMedia = Effect.fn("CandidateVerification.sealMedia")(function* (
  kind: CandidateMediaManifest["kind"],
  guestRoot: string,
  files: ReadonlyArray<CandidateMediaManifest["files"][number]>,
) {
  const manifest: CandidateMediaManifest = {
    version: CANDIDATE_MEDIA_VERSION,
    kind,
    guestRoot,
    files: files
      .map(({ guestPath, mode, digest, size }) => ({ guestPath, mode, digest, size }))
      .toSorted((a, b) => (a.guestPath < b.guestPath ? -1 : a.guestPath > b.guestPath ? 1 : 0)),
  };
  const json = yield* encodeCandidateMediaManifest(manifest).pipe(
    Effect.mapError((cause) =>
      candidateError("CandidateVerification.media", "Invalid guest media manifest.", cause),
    ),
  );
  const bytes = new TextEncoder().encode(json);
  const digest = sha256Hex(bytes);
  const store = yield* CandidateSnapshotStore;
  yield* store.put(digest, bytes);
  const sizeBytes = manifest.files.reduce((sum, file) => sum + file.size, bytes.byteLength);
  return { kind, digest, sizeBytes, guestRoot } satisfies CandidateRunnerMedia;
});

export const teamCandidateSnapshotStore = (
  scope: TeamScratchpadScope,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) =>
  CandidateSnapshotStore.of({
    put: Effect.fn("CandidateSnapshotStore.put")((digest: string, bytes: Uint8Array) =>
      sealCandidateObjects(scope, new Map([[digest, bytes]])).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) =>
          candidateError(
            "CandidateVerification.store",
            "A candidate object could not be sealed.",
            cause,
          ),
        ),
      ),
    ),
    get: (digest) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (!CANDIDATE_SHA256_RE.test(digest)) {
            return yield* candidateError(
              "CandidateVerification.store",
              "Invalid candidate object digest.",
            );
          }
          const file = path.join(scope.dir, `candidate-object-${digest}`);
          yield* assertConfinedTeamFile(scope.dir, file).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.mapError((cause) =>
              candidateError(
                "CandidateVerification.store",
                "Candidate object path is not confined.",
                cause,
              ),
            ),
          );
          return fileSystem
            .stream(file, { chunkSize: 64 * 1024 })
            .pipe(
              Stream.mapError((cause) =>
                candidateError(
                  "CandidateVerification.store",
                  "A candidate object is missing or unreadable.",
                  cause,
                ),
              ),
            );
        }),
      ),
  });

const authorizeCandidateBinding = Effect.fn("CandidateVerification.authorize")(function* (
  binding: CandidateBinding,
) {
  const scope = binding.teamScope;
  const checklist = yield* readTeamChecklist(scope, {
    strict: true,
    candidateItemId: binding.checklistItemId,
  }).pipe(Effect.mapError(() => candidateDenied()));
  const item = checklist.items.find(({ id }) => id === binding.checklistItemId);
  const source = checklist.candidateSource;
  if (
    item?.root === undefined ||
    source === undefined ||
    source.itemRoot !== item.root ||
    source.root !== binding.root ||
    source.directoryId !== binding.sourceDirectoryId ||
    item.baseSha !== binding.baseCommit ||
    item.verifyCmd !== binding.command
  ) {
    return yield* candidateDenied();
  }
  const live = yield* readChecklistSourceDirectory(item.root).pipe(
    Effect.mapError(() => candidateDenied()),
  );
  const policyHash = candidatePolicyHash({
    teamThreadId: scope.teamThreadId,
    checklistItemId: item.id,
    configuredRoot: item.root,
    root: source.root,
    sourceDirectoryId: source.directoryId,
    baseCommit: binding.baseCommit,
    command: binding.command,
    text: item.text,
    acceptanceCriteria: item.acceptanceCriteria,
    files: item.files,
  });
  if (
    live?.root !== source.root ||
    live.directoryId !== source.directoryId ||
    policyHash !== binding.policyHash
  ) {
    return yield* candidateDenied();
  }
  if (binding.authority === "select-and-replay") {
    if (binding.callerThreadId !== scope.teamThreadId) return yield* candidateDenied();
  } else {
    const task = yield* findTeamDelegatedTaskContextByChildThread(
      scope,
      binding.callerThreadId,
    ).pipe(Effect.mapError(() => candidateDenied()));
    if (
      task === undefined ||
      task.checklistItemId !== item.id ||
      task.registrationState === "intent" ||
      !isIndependentReviewerRole(task.ownerRole)
    ) {
      return yield* candidateDenied();
    }
  }
  const platform = yield* HostProcess.Platform;
  const exemptFiles = computeSiblingExemptFiles(item, checklist.items, platform);
  return { item, exemptFiles };
});

const sealedGitDiff = Effect.fn("CandidateVerification.sealedGitDiff")(function* (
  snapshot: SealedSnapshot,
  maxBytes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const resolve = yield* SpawnExecutableResolution;
  const path = yield* Path.Path;
  const executable = resolve("git", platform, environment);
  const failure = (detail: string) => candidateError("CandidateVerification.diff", detail);
  if (executable === undefined || !path.isAbsolute(executable)) {
    return yield* failure("Could not resolve an absolute Git executable.");
  }
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sealed-diff-" });
  const env = {
    ...Object.fromEntries(
      Object.entries(environment).filter(([key]) =>
        /^(?:PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR)$/i.test(key),
      ),
    ),
    GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_DIR: directory,
    LC_ALL: "C",
  };
  const git = Effect.fn("CandidateVerification.diffGit")(function* (
    args: string[],
    input?: Uint8Array[],
  ) {
    const handle = yield* spawner.spawn(
      ChildProcess.make(executable, args, {
        cwd: directory,
        env,
        extendEnv: false,
        stderr: "ignore",
        ...(input === undefined ? {} : { stdin: Stream.fromIterable(input) }),
      }),
    );
    const chunks: Uint8Array[] = [];
    let size = 0;
    const [, exitCode] = yield* Effect.all(
      [
        Stream.runForEach(handle.stdout, (chunk) => {
          size += chunk.byteLength;
          if (size > maxBytes)
            return Effect.fail(failure("Git diff exceeds the configured evidence cap."));
          chunks.push(chunk);
          return Effect.void;
        }),
        handle.exitCode,
      ],
      { concurrency: 2 },
    );
    if (exitCode !== 0) return yield* failure(`Git ${args[0]} exited with code ${exitCode}.`);
    return Buffer.concat(chunks, size);
  }, Effect.scoped);

  const objectFormat = snapshot.baseTree.length === 64 ? "sha256" : "sha1";
  yield* git(["init", "--bare", "--quiet", "--template=", `--object-format=${objectFormat}`, "."]);
  const changed = new Set(snapshot.changedPaths);
  const input: Uint8Array[] = [];
  const marks = new Map<string, number>();
  let remaining = maxBytes;
  // Length-delimited blob records keep candidate bytes out of the fast-import command stream.
  for (const [ref, files] of [
    ["base", snapshot.baseFiles],
    ["candidate", snapshot.candidateFiles],
  ] as const) {
    const entries: string[] = [];
    for (const file of files) {
      if (!changed.has(file.path)) continue;
      let mark = marks.get(file.digest);
      if (mark === undefined) {
        const bytes = yield* readSealedCandidateBytes(file.digest, remaining);
        remaining -= bytes.byteLength;
        mark = marks.size + 1;
        marks.set(file.digest, mark);
        input.push(
          Buffer.from(`blob\nmark :${mark}\ndata ${bytes.byteLength}\n`),
          bytes,
          Buffer.from("\n"),
        );
      }
      // Snapshot path validation excludes quotes, backslashes and control characters.
      entries.push(`M ${file.mode} :${mark} "${file.path}"\n`);
    }
    input.push(
      Buffer.from(
        `commit refs/heads/${ref}\ncommitter Verifier <verify@localhost> 1 +0000\ndata 0\n\n${entries.join("")}\n`,
      ),
    );
  }
  input.push(Buffer.from("done\n"));
  yield* git(["fast-import", "--quiet", "--done"], input);
  const output = yield* git([
    "-c",
    "core.quotePath=false",
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--raw",
    "-z",
    "-p",
    "--find-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--text",
    "--unified=3",
    "--full-index",
    "refs/heads/base",
    "refs/heads/candidate",
    "--",
  ]);
  if (output.length === 0 && changed.size === 0)
    return { patch: output, renames: new Map<string, string>() };
  const boundary = output.indexOf("\0\0");
  const records = parseRawDiffInventory(output.toString("utf8", 0, boundary + 1));
  if (boundary < 0 || boundary + 2 === output.length || records === undefined) {
    return yield* failure("Git did not return a complete raw inventory and patch.");
  }
  const renames = new Map<string, string>();
  for (const { files } of records) {
    for (const file of files) {
      if (!changed.delete(file)) return yield* failure("Git returned an unexpected changed path.");
    }
    if (files.length === 2) renames.set(files[1]!, files[0]!);
  }
  if (changed.size > 0) return yield* failure("Git omitted sealed paths from its diff.");
  return { patch: output.subarray(boundary + 2), renames };
}, Effect.scoped);

const scanCandidateDiff = Effect.fn("CandidateVerification.scanDiff")(function* (
  snapshot: SealedSnapshot,
  item: TeamScratchpadChecklistItem,
  exemptFiles: ReadonlyArray<string>,
  root: string,
  maxBytes: number,
) {
  const platform = yield* HostProcess.Platform;
  const diff = yield* sealedGitDiff(snapshot, maxBytes).pipe(Effect.result);
  const findings: Array<VerificationDiffFinding> = [];
  if (Result.isFailure(diff)) {
    findings.push({
      file: ".",
      rule: "diff_evidence_incomplete",
      message: `Incomplete Git diff evidence: ${isReviewVerificationError(diff.failure) ? diff.failure.detail : diff.failure.message}`,
    });
  }
  const patch = Result.isSuccess(diff) ? diff.success.patch : undefined;
  const renames = Result.isSuccess(diff) ? diff.success.renames : new Map<string, string>();
  const movedFrom = new Set(renames.values());
  const before = new Map(snapshot.baseFiles.map((file) => [file.path, file]));
  const after = new Map(snapshot.candidateFiles.map((file) => [file.path, file]));
  const inventory = snapshot.changedPaths
    .filter((file) => !movedFrom.has(file))
    .map((file) => {
      const previousPath = renames.get(file);
      const base = before.get(previousPath ?? file);
      const candidate = after.get(file);
      return {
        path: file,
        ...(previousPath === undefined ? {} : { previousPath }),
        change:
          previousPath !== undefined
            ? "renamed"
            : base === undefined
              ? "added"
              : candidate === undefined
                ? "deleted"
                : base.oid === candidate.oid
                  ? "mode"
                  : "modified",
        baseMode: base?.mode ?? null,
        mode: candidate?.mode ?? null,
        baseDigest: base?.digest ?? null,
        digest: candidate?.digest ?? null,
        size: candidate?.size ?? null,
      };
    });
  findings.push(
    ...scanForbiddenDiffPatterns({
      diffText: patch?.toString("utf8") ?? "",
      ...(item.acceptanceCriteria !== undefined
        ? { acceptanceCriteria: item.acceptanceCriteria }
        : {}),
    }),
    ...scanForbiddenDiffPatterns({
      diffText: "",
      changedFiles: snapshot.changedPaths,
      root,
      platform,
      ...(item.files !== undefined ? { allowedFiles: item.files } : {}),
      ...(exemptFiles.length > 0 ? { exemptFiles } : {}),
      checklistItemId: item.id,
    }),
  );
  return { findings, inventory, patch };
});

type CandidateCheckStatus = "passed" | "failed" | "skipped" | "cancelled";

function makeCandidateEvidence(maxBytes: number) {
  const checks: Record<string, Record<string, string>> = {};
  const checkStatuses: Record<string, CandidateCheckStatus> = {};
  const artifacts = new Map<string, Uint8Array>();
  let size = 0;
  const store = (
    stage: string,
    status: CandidateCheckStatus,
    entries: ReadonlyArray<readonly [string, Uint8Array]>,
    enforceCap: boolean,
  ) => {
    const digests = entries.map(([name, bytes]) => [name, sha256Hex(bytes), bytes] as const);
    const fresh = new Map(
      digests
        .filter(([, digest]) => !artifacts.has(digest))
        .map(([, digest, bytes]) => [digest, bytes]),
    );
    const added = [...fresh.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);
    if (enforceCap && size + added > maxBytes) return false;
    size += added;
    for (const [digest, bytes] of fresh) artifacts.set(digest, bytes);
    checks[stage] = Object.fromEntries(digests.map(([name, digest]) => [name, digest]));
    checkStatuses[stage] = status;
    return true;
  };
  return {
    checks,
    checkStatuses,
    artifacts,
    record: (
      stage: string,
      status: CandidateCheckStatus,
      entries: ReadonlyArray<readonly [string, Uint8Array]>,
    ) => store(stage, status, entries, true),
    recordError: (stage: string, status: CandidateCheckStatus, detail: string) =>
      store(stage, status, [["error", encodeCandidateJson({ stageId: stage, detail })]], false),
  };
}

function encodeCandidateJson(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function planCandidateStages(
  stages: Readonly<Record<string, { readonly launch: { readonly kind: "exec" | "read" } }>>,
  changedPaths: ReadonlyArray<string>,
) {
  const touchesTypeScript = changedPaths.some((file) => TYPESCRIPT_SOURCE_FILE.test(file));
  const touchesCargo = changedPaths.some((file) => CARGO_RELEVANT_FILE.test(file));
  const ids = Object.keys(stages).toSorted();
  const implicit: ReadonlyArray<string> = CANDIDATE_IMPLICIT_STAGES;
  return [
    ...ids
      .filter((id) => stages[id]!.launch.kind === "read")
      .map((id) => ({ id, kind: "read" as const, skipReason: undefined })),
    ...CANDIDATE_IMPLICIT_STAGES.filter(
      (id) => Object.hasOwn(stages, id) && stages[id]!.launch.kind === "exec",
    ).map((id) => ({
      id,
      kind: "exec" as const,
      skipReason:
        id === "cargo"
          ? touchesCargo
            ? undefined
            : "No Cargo manifest, lockfile, or Rust source changed in the candidate."
          : touchesTypeScript
            ? undefined
            : "No TypeScript source changed in the candidate.",
    })),
    ...ids
      .filter(
        (id) => stages[id]!.launch.kind === "exec" && id !== "verify_cmd" && !implicit.includes(id),
      )
      .map((id) => ({ id, kind: "exec" as const, skipReason: undefined })),
    { id: "verify_cmd", kind: "exec" as const, skipReason: undefined },
  ];
}

function parseCandidateStageDiagnostics(
  stageId: string,
  output: Uint8Array | string,
  guestRoot: string,
) {
  const input = { output, workspaceRoot: guestRoot };
  switch (stageId) {
    case "typecheck":
      return parseTypeScriptVerifyDiagnostics(input);
    case "lint":
      return parseOxlintVerifyDiagnostics(input);
    case "test":
      return parseVitestVerifyDiagnostics(input);
    case "cargo":
      return parseCargoVerifyDiagnostics(input);
    default:
      return undefined;
  }
}

function combineCandidateStreamText(stdout: Uint8Array, stderr: Uint8Array): string {
  const stdoutText = stdout.byteLength > 0 ? normalizeUtf8ProcessOutput(stdout) : "";
  const stderrText = stderr.byteLength > 0 ? normalizeUtf8ProcessOutput(stderr) : "";
  if (stdoutText.length === 0) return stderrText;
  if (stderrText.length === 0) return stdoutText;
  return stdoutText.endsWith("\n") ? stdoutText + stderrText : `${stdoutText}\n${stderrText}`;
}

export function parseAndPreviewCandidateStageOutput(params: {
  readonly stageId: string;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly guestRoot: string;
}) {
  const isLineOriented = params.stageId === "typecheck" || params.stageId === "verify_cmd";
  const lineOutput = isLineOriented
    ? combineCandidateStreamText(params.stdout, params.stderr)
    : undefined;
  const rawOutput =
    lineOutput === undefined ? Buffer.concat([params.stdout, params.stderr]) : undefined;
  const parsed = parseCandidateStageDiagnostics(
    params.stageId,
    lineOutput ?? rawOutput!,
    params.guestRoot,
  );
  const logTail = suffixByCodeUnits(
    lineOutput !== undefined
      ? stripTypeScriptSuggestionLines(stripAnsi(lineOutput))
      : stripAnsi(normalizeUtf8ProcessOutput(rawOutput!)),
    MAX_LOG_TAIL_CHARS,
  );
  return { parsed, logTail };
}

function candidateStageSource(stageId: string): ReviewDiagnosticSource {
  return CANDIDATE_RESULT_SOURCES.has(stageId) ? (stageId as ReviewDiagnosticSource) : "verify_cmd";
}

function candidateStageDiagnostic(stageId: string, message: string): ReviewDiagnosticItem {
  const source = candidateStageSource(stageId);
  return {
    id: TrimmedNonEmptyString.make(`${source}-${fnv1a64(`candidate|${stageId}|${message}`)}`),
    source,
    severity: "error",
    file: "",
    message,
  };
}

const runCandidateGate = Effect.fn("CandidateVerification.runGate")(function* (params: {
  readonly binding: CandidateBinding;
  readonly item: TeamScratchpadChecklistItem;
  readonly exemptFiles: ReadonlyArray<string>;
  readonly snapshot: SealedSnapshot;
  readonly profile: CandidateExecutionProfile;
  readonly runnerManifestDigest: string;
}) {
  const { binding, item, snapshot, profile } = params;
  const stages = decodeRunnerManifestStages(new TextDecoder().decode(profile.runnerManifest));
  if (Option.isNone(stages) || Object.hasOwn(stages.value.stages, CANDIDATE_SCOPE_STAGE)) {
    return yield* candidateError(
      "CandidateVerification.profile",
      "The runner manifest does not declare a supported stage plan.",
    );
  }
  const maxEvidenceBytes = profile.maxEvidenceBytes ?? MAX_CANDIDATE_EVIDENCE_BYTES;
  const evidence = makeCandidateEvidence(maxEvidenceBytes);
  const results: Array<ReviewVerifyCheckResult> = [];
  const diagnostics: Array<ReviewDiagnosticItem> = [];
  let truncated = false;
  const pushDiagnostics = (items: ReadonlyArray<ReviewDiagnosticItem>) => {
    for (const entry of items) {
      if (diagnostics.length < MAX_VERIFY_DIAGNOSTICS) diagnostics.push(entry);
      else truncated = true;
    }
  };

  const scopeStartedMs = yield* Clock.currentTimeMillis;
  const scan = yield* scanCandidateDiff(
    snapshot,
    item,
    params.exemptFiles,
    binding.root,
    maxEvidenceBytes,
  );
  const scopeStatus = scan.findings.length === 0 ? "passed" : "failed";
  const scopeReport = encodeCandidateJson({
    stageId: CANDIDATE_SCOPE_STAGE,
    status: scopeStatus,
    rootMapping: { hostRoot: binding.root, guestRoot: snapshot.guestRoot },
    baseCommit: snapshot.baseCommit,
    baseTree: snapshot.baseTree,
    candidateCommit: snapshot.candidateCommit,
    candidateTree: snapshot.candidateTree,
    allowedFiles: item.files ?? [],
    exemptFiles: params.exemptFiles,
    inventory: scan.inventory,
    findings: scan.findings,
  });
  let aborted: string | undefined;
  const scopeArtifacts: Array<readonly [string, Uint8Array]> = [["report", scopeReport]];
  if (scan.patch !== undefined) scopeArtifacts.push(["patch", scan.patch]);
  if (!evidence.record(CANDIDATE_SCOPE_STAGE, scopeStatus, scopeArtifacts)) {
    aborted = "Candidate evidence exceeds the configured byte cap.";
    evidence.recordError(CANDIDATE_SCOPE_STAGE, "failed", aborted);
  }
  const scopeDurationMs = (yield* Clock.currentTimeMillis) - scopeStartedMs;
  pushDiagnostics(scan.findings.map(toForbiddenDiffDiagnostic));

  const candidateMedia = yield* sealCandidateMedia(
    "candidate",
    snapshot.guestRoot,
    snapshot.candidateFiles,
  );
  const baseMedia = yield* sealCandidateMedia(
    "base",
    profile.baseGuestRoot,
    snapshot.baseFiles.map((file) => ({
      ...file,
      guestPath: file.guestPath.startsWith(`${snapshot.guestRoot}\\`)
        ? profile.baseGuestRoot + file.guestPath.slice(snapshot.guestRoot.length)
        : file.guestPath,
    })),
  );
  const dependencyMedia =
    snapshot.externalFiles.length === 0
      ? []
      : [
          yield* sealCandidateMedia(
            "dependencies",
            profile.dependencyGuestRoot,
            snapshot.externalFiles,
          ),
        ];
  const media = [
    baseMedia,
    candidateMedia,
    profile.verifier,
    profile.toolchain,
    ...dependencyMedia,
  ];
  const plan = planCandidateStages(stages.value.stages, snapshot.changedPaths);

  const runStages = Effect.fn("CandidateVerification.runStages")(function* (guest: CandidateGuest) {
    for (const stage of plan) {
      const source = candidateStageSource(stage.id);
      const reportsResult = CANDIDATE_RESULT_SOURCES.has(stage.id);
      if (aborted !== undefined) {
        evidence.recordError(stage.id, "cancelled", `Not run after an earlier failure: ${aborted}`);
        if (reportsResult) {
          results.push({
            source,
            status: "cancelled",
            exitCode: null,
            durationMs: 0,
            errorCount: 0,
            warningCount: 0,
          });
        }
        continue;
      }
      if (stage.skipReason !== undefined) {
        evidence.record(stage.id, "skipped", [
          ["skip", encodeCandidateJson({ stageId: stage.id, reason: stage.skipReason })],
        ]);
        if (reportsResult) {
          results.push({
            source,
            status: "skipped",
            exitCode: null,
            durationMs: 0,
            errorCount: 0,
            warningCount: 0,
          });
        }
        continue;
      }
      const startedMs = yield* Clock.currentTimeMillis;
      const outcome = yield* (
        stage.kind === "read" ? guest.read(stage.id) : guest.exec(stage.id)
      ).pipe(Effect.result);
      const durationMs = (yield* Clock.currentTimeMillis) - startedMs;
      if (Result.isFailure(outcome)) {
        aborted = `${stage.id}: ${outcome.failure.detail}`;
        evidence.recordError(stage.id, "failed", outcome.failure.detail);
        pushDiagnostics([candidateStageDiagnostic(stage.id, aborted)]);
        if (reportsResult) {
          results.push({
            source,
            status: "failed",
            exitCode: null,
            durationMs,
            errorCount: 1,
            warningCount: 0,
            logTail: suffixByCodeUnits(aborted, MAX_LOG_TAIL_CHARS),
          });
        }
        continue;
      }
      const report = outcome.success;
      const { logTail, parsed } = parseAndPreviewCandidateStageOutput({
        stageId: stage.id,
        stdout: report.stdout.bytes,
        stderr: report.stderr.bytes,
        guestRoot: snapshot.guestRoot,
      });
      const errorCount = parsed?.errorCount ?? (report.exitCode === 0 ? 0 : 1);
      const status: CandidateCheckStatus =
        report.exitCode === 0 && (parsed?.errorCount ?? 0) === 0 ? "passed" : "failed";
      const stageDiagnostics = parsed?.diagnostics.map(toReviewDiagnosticItem) ?? [];
      const { stdout, stderr, ...observed } = report;
      const provenance = encodeCandidateJson({
        ...observed,
        stdoutDigest: stdout.digest,
        stderrDigest: stderr.digest,
        rootMapping: { hostRoot: binding.root, guestRoot: snapshot.guestRoot },
        durationMs,
      });
      const diagnosticsReport = encodeCandidateJson({
        stageId: stage.id,
        status,
        exitCode: report.exitCode,
        errorCount,
        warningCount: parsed?.warningCount ?? 0,
        totalDiagnostics: parsed?.totalDiagnostics ?? 0,
        truncated: parsed?.truncated ?? false,
        diagnostics: stageDiagnostics,
      });
      const stored = evidence.record(stage.id, status, [
        ["stdout", stdout.bytes],
        ["stderr", stderr.bytes],
        ["provenance", provenance],
        ["diagnostics", diagnosticsReport],
      ]);
      if (!stored) {
        aborted = `${stage.id}: Candidate evidence exceeds the configured byte cap.`;
        evidence.recordError(stage.id, "failed", aborted);
        pushDiagnostics([candidateStageDiagnostic(stage.id, aborted)]);
      } else if (status === "failed") {
        if (parsed?.truncated === true) truncated = true;
        pushDiagnostics(
          stageDiagnostics.some((entry) => entry.severity === "error")
            ? stageDiagnostics
            : [
                ...stageDiagnostics,
                candidateStageDiagnostic(
                  stage.id,
                  `Candidate stage "${stage.id}" exited with code ${report.exitCode}.`,
                ),
              ],
        );
      } else {
        pushDiagnostics(stageDiagnostics);
      }
      if (reportsResult) {
        results.push({
          source,
          status: stored ? status : "failed",
          exitCode: report.exitCode,
          durationMs,
          errorCount: stored ? errorCount : errorCount + 1,
          warningCount: parsed?.warningCount ?? 0,
          logTail,
        });
      }
    }
  });

  yield* withCandidateRunner(
    {
      inputId: snapshot.inputId,
      profileDigest: snapshot.profileDigest,
      runnerManifestDigest: params.runnerManifestDigest,
      pinnedCommand: binding.command,
      media,
    },
    { digest: snapshot.profileDigest, manifest: profile.runnerManifest },
    runStages,
  );

  if (scan.findings.length > 0) {
    const lintIndex = results.findIndex((check) => check.source === "lint");
    const lint = lintIndex >= 0 ? results[lintIndex] : undefined;
    const merged: ReviewVerifyCheckResult = {
      source: "lint",
      status: "failed",
      exitCode:
        lint?.exitCode === undefined || lint.exitCode === null || lint.exitCode === 0
          ? 1
          : lint.exitCode,
      durationMs: (lint?.durationMs ?? 0) + scopeDurationMs,
      errorCount: (lint?.errorCount ?? 0) + scan.findings.length,
      warningCount: lint?.warningCount ?? 0,
      logTail: diffFindingLogTail(scan.findings, lint?.logTail),
    };
    if (lintIndex >= 0) results[lintIndex] = merged;
    else results.push(merged);
  }

  const statuses = Object.values(evidence.checkStatuses);
  const passed =
    evidence.checkStatuses.verify_cmd === "passed" &&
    statuses.every((status) => status === "passed" || status === "skipped");
  const rootErrorSignature = passed
    ? undefined
    : (aborted !== undefined
        ? normalizeRootErrorSignature(aborted)
        : deriveDiffRootErrorSignature(diagnostics, results)
      ).slice(0, 1_000);
  return {
    status: passed ? ("passed" as const) : ("failed" as const),
    results,
    diagnostics,
    truncated,
    checks: evidence.checks,
    checkStatuses: evidence.checkStatuses,
    artifacts: evidence.artifacts,
    ...(rootErrorSignature !== undefined && rootErrorSignature.length > 0
      ? { rootErrorSignature }
      : {}),
  };
});

/**
 * Default immutable candidate backend: authorizes the binding against the original checklist
 * item, seals or restores the candidate, runs every stage in the operator guest, and links the
 * outcome durably before reporting it.
 */
export const makeCandidateVerificationBackend = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const constructedHost = yield* Effect.serviceOption(CandidateExecutionHost);
  const constructedAdapter = yield* Effect.serviceOption(CandidateGuestAdapter);
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(Digest.layerWebCrypto),
    );
  const storeFailure = (cause: unknown) =>
    candidateError(
      "CandidateVerification.store",
      typeof cause === "object" && cause !== null && "message" in cause
        ? String(cause.message)
        : "The candidate store could not be read.",
      cause,
    );

  const readReceipt: CandidateVerificationBackend["Service"]["readReceipt"] = Effect.fn(
    "CandidateVerification.defaultReadReceipt",
  )(function* (binding, receiptId) {
    yield* provide(authorizeCandidateBinding(binding));
    const record = yield* provide(
      readCandidateReceipt(binding.teamScope, binding.checklistItemId, receiptId),
    ).pipe(Effect.mapError(storeFailure));
    return record === undefined
      ? undefined
      : {
          teamThreadId: record.teamThreadId,
          policyHash: record.policyHash,
          receipt: record.receipt,
        };
  });

  const readArtifactPage: CandidateVerificationBackend["Service"]["readArtifactPage"] = Effect.fn(
    "CandidateVerification.defaultReadArtifactPage",
  )(function* (binding, input) {
    yield* provide(authorizeCandidateBinding(binding));
    const bytes = yield* provide(
      readCandidateArtifact(
        binding.teamScope,
        binding.checklistItemId,
        input.receiptId,
        input.artifactDigest,
      ),
    ).pipe(Effect.mapError(storeFailure));
    const offset = input.offset ?? 0;
    if (offset > bytes.byteLength) {
      return yield* candidateError(
        "CandidateVerification.readEvidence",
        "Evidence offset is past the end of the artifact.",
      );
    }
    const page = bytes.subarray(offset, offset + CANDIDATE_EVIDENCE_PAGE_BYTES);
    const end = offset + page.byteLength;
    return {
      bytesBase64: Buffer.from(page).toString("base64"),
      nextOffset: end < bytes.byteLength ? end : null,
      sha256: input.artifactDigest,
    };
  });

  const verify: CandidateVerificationBackend["Service"]["verify"] = Effect.fn(
    "CandidateVerification.defaultVerify",
  )(function* (binding, selector, runId) {
    const { item, exemptFiles } = yield* provide(authorizeCandidateBinding(binding));
    const host = Option.orElse(
      yield* Effect.serviceOption(CandidateExecutionHost),
      () => constructedHost,
    );
    const adapter = Option.orElse(
      yield* Effect.serviceOption(CandidateGuestAdapter),
      () => constructedAdapter,
    );
    if (Option.isNone(host) || Option.isNone(adapter)) return yield* candidateUnavailable();
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const scope = binding.teamScope;
    const store = teamCandidateSnapshotStore(scope, fileSystem, path);
    const withStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      provide(effect.pipe(Effect.provideService(CandidateSnapshotStore, store)));
    const index = yield* provide(readTeamCandidateIndex(scope, binding.checklistItemId)).pipe(
      Effect.mapError(storeFailure),
    );
    const target =
      selector.receiptId === undefined
        ? undefined
        : yield* provide(
            readCandidateReceipt(scope, binding.checklistItemId, selector.receiptId),
          ).pipe(Effect.mapError(storeFailure));
    if (
      selector.receiptId !== undefined &&
      (target === undefined ||
        target.teamThreadId !== scope.teamThreadId ||
        target.policyHash !== binding.policyHash ||
        target.manifest.baseCommit !== binding.baseCommit ||
        target.manifest.targetReceiptId !== undefined)
    ) {
      return yield* candidateDenied();
    }
    const profileDigest = target?.receipt.profileDigest ?? selector.profileDigest;
    if (profileDigest === undefined) return yield* candidateDenied();
    const profile = yield* host.value.resolveProfile(binding, profileDigest);
    if (
      profile === undefined ||
      profile.verifier.kind !== "verifier" ||
      profile.toolchain.kind !== "toolchain" ||
      profile.verifier.digest !== profile.snapshot.manifest.verifierDigest ||
      profile.toolchain.digest !== profile.snapshot.manifest.toolchainDigest
    ) {
      return yield* candidateError(
        "CandidateVerification.profile",
        "The candidate execution profile is not approved for this checklist item.",
      );
    }
    const snapshotBinding = {
      root: binding.root,
      sourceDirectoryId: binding.sourceDirectoryId,
      baseCommit: binding.baseCommit,
      policyHash: binding.policyHash,
      authority: binding.authority,
    };
    let snapshot: SealedSnapshot;
    if (target !== undefined) {
      snapshot = yield* withStore(
        restoreCandidateSnapshot(snapshotBinding, target.manifest.inputId, profile.snapshot),
      );
    } else {
      const commit = selector.commit;
      if (commit === undefined || binding.authority !== "select-and-replay") {
        return yield* candidateDenied();
      }
      const source = yield* host.value.resolveSelection(binding, commit);
      if (source === undefined) {
        return yield* candidateError(
          "CandidateVerification.selection",
          "The candidate commit is not authorized by the trusted source registrar.",
        );
      }
      snapshot = yield* withStore(
        prepareCandidateSnapshot(
          { ...snapshotBinding, ...source, authority: "select-and-replay" },
          { commit, profileDigest },
          profile.snapshot,
        ),
      );
    }
    const runnerManifestDigest = sha256Hex(profile.runnerManifest);
    const verifierDigest = sha256Hex(
      `ec-candidate-verifier/v1\n${snapshot.profileDigest}\n${runnerManifestDigest}`,
    );
    if (
      snapshot.profileDigest !== profileDigest ||
      (target !== undefined &&
        (snapshot.inputId !== target.manifest.inputId ||
          snapshot.candidateCommit !== target.manifest.commit ||
          snapshot.candidateTree !== target.manifest.tree ||
          verifierDigest !== target.manifest.verifierDigest))
    ) {
      return yield* candidateError(
        "CandidateVerification.replay",
        "The restored candidate does not match the sealed receipt input.",
      );
    }
    const gate = yield* withStore(
      runCandidateGate({ binding, item, exemptFiles, snapshot, profile, runnerManifestDigest }),
    ).pipe(Effect.provideService(CandidateGuestAdapter, adapter.value));
    const itemBinding = {
      checklistItemId: binding.checklistItemId,
      callerThreadId: binding.callerThreadId,
      authority: binding.authority,
      root: binding.root,
      sourceDirectoryId: binding.sourceDirectoryId,
      baseCommit: binding.baseCommit,
      command: binding.command,
      policyHash: binding.policyHash,
    };
    const record = yield* provide(
      persistTeamCandidateAttempt(scope, itemBinding, {
        attemptId: runId,
        expectedSelectedReceiptId: index?.selectedReceiptId ?? null,
        ...(selector.receiptId === undefined ? {} : { targetReceiptId: selector.receiptId }),
        inputId: snapshot.inputId,
        commit: snapshot.candidateCommit,
        tree: snapshot.candidateTree,
        profileDigest: snapshot.profileDigest,
        verifierDigest,
        status: gate.status,
        checks: gate.checks,
        checkStatuses: gate.checkStatuses,
        artifacts: gate.artifacts,
        ...(gate.rootErrorSignature === undefined
          ? {}
          : { rootErrorSignature: gate.rootErrorSignature }),
      }),
    ).pipe(
      Effect.mapError((cause) =>
        candidateError("CandidateVerification.persist", cause.message, cause),
      ),
    );
    return {
      runId,
      cwd: TrimmedNonEmptyString.make(binding.root),
      status: record.manifest.status,
      startedAt,
      completedAt: DateTime.formatIso(yield* DateTime.now),
      checks: gate.results,
      diagnostics: gate.diagnostics,
      truncated: gate.truncated,
      candidateReceipt: record.receipt,
    };
  });

  return CandidateVerificationBackend.of({ verify, readReceipt, readArtifactPage });
});

type VerificationRunState = "running" | "cancelling" | "published";

interface ActiveVerificationRun {
  readonly publishGate: Semaphore.Semaphore;
  readonly runStateRef: Ref.Ref<VerificationRunState>;
  readonly fiber: Fiber.Fiber<ReviewVerifyDiffResult, ReviewVerificationError>;
  readonly cancelled: Ref.Ref<boolean>;
}

const beginVerificationCancellation = (active: ActiveVerificationRun) =>
  active.publishGate.withPermits(1)(
    Effect.gen(function* () {
      if ((yield* Ref.get(active.runStateRef)) === "published") return false;
      yield* Ref.set(active.runStateRef, "cancelling");
      yield* Ref.set(active.cancelled, true);
      return true;
    }),
  );

export class ReviewVerificationService extends Context.Service<
  ReviewVerificationService,
  {
    readonly verifyDiff: (
      input: ReviewVerifyDiffInput,
      options?: VerificationProtocolOptions,
    ) => Effect.Effect<ReviewVerifyDiffResult, ReviewVerificationError>;
    readonly cancelVerifyDiff: (
      input: ReviewCancelVerifyDiffInput,
    ) => Effect.Effect<ReviewCancelVerifyDiffResult, ReviewVerificationError>;
    readonly verify: (
      input: ScopedVerifyInput,
      options?: VerificationProtocolOptions,
    ) => Effect.Effect<ScopedVerifyResult, ReviewVerificationError>;
    readonly readCandidateEvidence: (
      input: CandidateEvidenceInput,
      binding: CandidateBinding,
    ) => Effect.Effect<CandidateEvidencePage, ReviewVerificationError>;
  }
>()("ec/review/ReviewVerificationService") {}

const VERIFY_PAGE_SNAPSHOT_TTL_MS = 15 * 60_000;
const VERIFY_PAGE_SNAPSHOT_LIMIT = 32;

interface VerifyPageSnapshot {
  readonly expiresAtMs: number;
  readonly issuedOffsets: Set<number>;
  readonly result: Omit<
    Parameters<typeof paginateAndCapScopedVerifyResult>[0],
    "offset" | "maxBytes"
  >;
}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const defaultCandidateBackend = yield* makeCandidateVerificationBackend;
  const simMemoryOption = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);

  const activeRuns = new Map<string, ActiveVerificationRun>();
  // Bounded page-0 results that continuation cursors read without re-running or re-counting.
  const verifyPageSnapshots = new Map<string, VerifyPageSnapshot>();
  const verifyConcurrencyGate = yield* Semaphore.make(MAX_CONCURRENT_SCOPED_VERIFY);
  const verifyCacheLocks = new Map<
    string,
    { readonly semaphore: Semaphore.Semaphore; waiters: number }
  >();

  const withVerifyCacheLock = <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const fresh = yield* Semaphore.make(1);
        let entry = verifyCacheLocks.get(key);
        if (entry === undefined) {
          entry = { semaphore: fresh, waiters: 0 };
          verifyCacheLocks.set(key, entry);
        }
        entry.waiters += 1;
        return entry;
      }),
      (entry) => entry.semaphore.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.waiters -= 1;
          if (entry.waiters === 0 && verifyCacheLocks.get(key) === entry) {
            verifyCacheLocks.delete(key);
          }
        }),
    );

  const withVerifyExecutionSlot = <A, E, R>(
    keys: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    const sortedUnique = [...new Set(keys)].sort();
    const bounded = verifyConcurrencyGate.withPermits(1)(effect);
    return sortedUnique.reduceRight((acc, key) => withVerifyCacheLock(key, acc), bounded);
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const entries = [...activeRuns.values()];
      activeRuns.clear();
      yield* Effect.forEach(
        entries,
        (entry) =>
          Effect.gen(function* () {
            if (yield* beginVerificationCancellation(entry)) yield* Fiber.interrupt(entry.fiber);
          }),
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
    readonly verbatimWindowsShell?: boolean;
  }) {
    const childCommand = input.verbatimWindowsShell
      ? ChildProcess.make(input.command, [], {
          cwd: input.cwd,
          env: input.env,
          extendEnv: false,
          shell: true,
          forceKillAfter: "1 second",
        })
      : yield* resolveSpawnCommand(input.command, input.args, {
          cwd: input.cwd,
          env: input.env,
          extendEnv: false,
        }).pipe(
          Effect.map((resolved) =>
            ChildProcess.make(resolved.command, resolved.args, {
              cwd: input.cwd,
              env: input.env,
              extendEnv: false,
              shell: resolved.shell,
              forceKillAfter: "1 second",
            }),
          ),
        );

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

  const hasNodePackageManifest = Effect.fn("ReviewVerificationService.hasNodePackageManifest")(
    function* (stepCwd: string, workspaceRoot: string, hasAffectedPackages: boolean) {
      if (hasAffectedPackages) return true;
      if (
        yield* fileSystem
          .exists(path.join(stepCwd, "package.json"))
          .pipe(Effect.orElseSucceed(() => false))
      ) {
        return true;
      }
      if (
        stepCwd !== workspaceRoot &&
        (yield* fileSystem
          .exists(path.join(workspaceRoot, "package.json"))
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        return true;
      }
      return yield* fileSystem
        .exists(path.join(workspaceRoot, "pnpm-workspace.yaml"))
        .pipe(Effect.orElseSucceed(() => false));
    },
  );

  const runVpStepOrSkip = Effect.fn("ReviewVerificationService.runVpStepOrSkip")(function* (input: {
    readonly source: ReviewDiagnosticSource;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly workspaceRoot: string;
    readonly env: Record<string, string>;
    readonly requirePackageManifest: boolean;
    readonly hasAffectedPackages?: boolean;
  }) {
    if (
      input.requirePackageManifest &&
      !(yield* hasNodePackageManifest(
        input.cwd,
        input.workspaceRoot,
        input.hasAffectedPackages ?? false,
      ))
    ) {
      return { kind: "skipped" as const };
    }
    const stepResult = yield* runSpawnedStep({
      source: input.source,
      command: "vp",
      args: input.args,
      cwd: input.cwd,
      env: input.env,
    }).pipe(
      Effect.map((step) => ({ kind: "executed" as const, step })),
      Effect.catchIf(
        (err) => isCommandNotFoundCause(err.cause),
        () => Effect.succeed({ kind: "skipped" as const }),
      ),
    );
    if (stepResult.kind === "skipped") {
      return stepResult;
    }
    if (isVpCommandNotFoundOutput(stepResult.step)) {
      return { kind: "skipped" as const };
    }
    return stepResult;
  });

  const resolveDirectoryTypecheckSpec = Effect.fn(
    "ReviewVerificationService.resolveDirectoryTypecheckSpec",
  )(function* (stepCwd: string): Effect.fn.Return<ScopedVerifyCommandSpec | undefined> {
    const manifestText = yield* fileSystem
      .readFileString(path.join(stepCwd, "package.json"))
      .pipe(Effect.orElseSucceed(() => null));
    if (manifestText !== null && hasPackageTypecheckScript(manifestText)) {
      return { stepCwd, command: "vp", args: ["run", "typecheck"] };
    }
    for (const configFile of VITE_CONFIG_FILES) {
      const configText = yield* fileSystem
        .readFileString(path.join(stepCwd, configFile))
        .pipe(Effect.orElseSucceed(() => null));
      if (configText !== null && hasViteTypecheckTask(configText)) {
        return { stepCwd, command: "vp", args: ["run", "typecheck"] };
      }
    }
    const hasTsconfig = yield* fileSystem
      .exists(path.join(stepCwd, "tsconfig.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasTsconfig) {
      return {
        stepCwd,
        command: "vp",
        args: ["exec", "tsc", "--noEmit", "--pretty", "false"],
      };
    }
    return undefined;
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
      const commands: Array<ScopedVerifyCommandSpec> = [];

      for (const dir of candidateDirs) {
        const stepCwd = dir === "." ? workspaceRoot : path.join(workspaceRoot, ...dir.split("/"));
        const spec = yield* resolveDirectoryTypecheckSpec(stepCwd);
        if (spec !== undefined) {
          commands.push(spec);
        }
      }
      return commands;
    },
  );

  // The package directories whose typecheck compiles the checklist item's TypeScript ([] when it
  // has none). `undefined` when an entry cannot be pinned to packages: the whole workspace, or a
  // root-owned directory or glob holding packages that a root command need not compile.
  const resolveChecklistTypecheckDirs = Effect.fn(
    "ReviewVerificationService.resolveChecklistTypecheckDirs",
  )(function* (scopeRoot: string, checklistScope: ReadonlyArray<string>) {
    const required = new Set<string>();
    let workspacePackageDirs: ReadonlyArray<string> | undefined;
    for (const entry of checklistScope) {
      const relative = toWorkspaceRelativePosixPath(scopeRoot, entry.replace(/[\\/]+$/, ""));
      if (relative === undefined) return undefined;
      const segments = relative.split("/");
      const globAt = segments.findIndex((segment) => CHECKLIST_GLOB_SEGMENT.test(segment));
      const literal = (globAt === -1 ? segments : segments.slice(0, globAt)).join("/");
      if (literal === "") return undefined;
      const isTree =
        globAt !== -1 ||
        (yield* fileSystem.stat(path.join(scopeRoot, ...segments)).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
        ));
      const dirs = resolveDirectTypecheckDirs(scopeRoot, [
        isTree ? `${literal}/${CHECKLIST_TREE_PROBE_FILE}` : literal,
      ]);
      if (isTree && dirs.includes(".")) {
        // A root manifest change affects every package, so this lists them all.
        workspacePackageDirs ??= resolveAffectedVerificationPlan(scopeRoot, [
          "package.json",
        ]).typecheckDirs;
        if (workspacePackageDirs.some((dir) => dir.startsWith(`${literal}/`))) return undefined;
      }
      for (const dir of dirs) required.add(dir);
    }
    return [...required];
  });

  // A typecheck covers the item only when it ran in each package that owns the item's TypeScript.
  // A root command does not stand in for a package beneath it.
  const typecheckCoversChecklist = Effect.fn("ReviewVerificationService.typecheckCoversChecklist")(
    function* (
      scopeRoot: string,
      checklistScope: ReadonlyArray<string>,
      executedStepCwds: ReadonlyArray<string>,
      platform: NodeJS.Platform,
    ) {
      const required = yield* resolveChecklistTypecheckDirs(scopeRoot, checklistScope);
      if (required === undefined || required.length === 0) return false;
      const fold = (dir: string) =>
        platform === "win32" || platform === "darwin" ? dir.toLowerCase() : dir;
      const executed = new Set(
        executedStepCwds.flatMap((stepCwd) => {
          const relative = toWorkspaceRelativePosixPath(scopeRoot, stepCwd);
          return relative === undefined ? [] : [fold(relative === "" ? "." : relative)];
        }),
      );
      return required.every((dir) => executed.has(fold(dir)));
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

  const isGitWorktreeCheckout = Effect.fn("ReviewVerificationService.isGitWorktreeCheckout")(
    function* (effectiveRoot: string) {
      const dotGitPath = path.join(effectiveRoot, ".git");
      const stat = yield* fileSystem.stat(dotGitPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null || stat.type !== "File") return false;
      const content = yield* fileSystem
        .readFileString(dotGitPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (content === null) return false;
      const match = GITDIR_LINE_RE.exec(content);
      if (match === null) return false;
      const gitDir = match[1]!.trim().replace(/\\/g, "/");
      return WORKTREE_GITDIR_RE.test(gitDir);
    },
  );

  const runOptionalGit = (input: GitVcsDriver.ExecuteGitInput) =>
    git.execute(input).pipe(
      Effect.orElseSucceed(() => null),
      Effect.catchDefect(() => Effect.succeed(null)),
    );

  const readDiffEvidenceGit = Effect.fn("ReviewVerificationService.readDiffEvidenceGit")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: { readonly maxOutputBytes?: number; readonly expectedExitCode?: number },
  ) {
    const result = yield* runOptionalGit({
      operation: "ReviewVerificationService.readDiffEvidenceGit",
      cwd,
      args,
      env: { LC_ALL: "C" },
      allowNonZeroExit: true,
      ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    });
    if (result === null) return { error: "Git read failed or exceeded its output limit." };
    if (result.stdoutTruncated) return { error: "Git output was truncated." };
    if (Number(result.exitCode) !== (options?.expectedExitCode ?? 0)) {
      return {
        error:
          suffixByCodeUnits(result.stderr.trim(), MAX_LOG_TAIL_CHARS) ||
          `Git exited ${result.exitCode}.`,
      };
    }
    return { stdout: result.stdout };
  });

  const resolveDiffBase = Effect.fn("ReviewVerificationService.resolveDiffBase")(function* (
    cwd: string,
    explicitRef: string | undefined,
  ): Effect.fn.Return<ResolvedDiffBase> {
    const ref = explicitRef ?? "HEAD";
    const resolved = yield* readDiffEvidenceGit(cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{tree}`,
    ]);
    const tree = resolved.stdout?.trim();
    if (tree !== undefined && FULL_HEX_SHA_RE.test(tree)) return { tree };

    if (explicitRef === undefined) {
      const symbolicHead = yield* readDiffEvidenceGit(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
      const branchRef = symbolicHead.stdout?.trim();
      if (branchRef?.startsWith("refs/heads/")) {
        const branchMissing = yield* readDiffEvidenceGit(
          cwd,
          ["show-ref", "--verify", "--quiet", "--", branchRef],
          { expectedExitCode: 1 },
        );
        if (branchMissing.stdout === "") {
          const platform = yield* HostProcess.Platform;
          const empty = yield* readDiffEvidenceGit(cwd, [
            "hash-object",
            "-t",
            "tree",
            platform === "win32" ? "NUL" : "/dev/null",
          ]);
          const emptyTree = empty.stdout?.trim();
          if (emptyTree !== undefined && FULL_HEX_SHA_RE.test(emptyTree))
            return { tree: emptyTree };
        }
      }
    }
    return { error: `Could not resolve comparison base "${ref}". ${resolved.error ?? ""}`.trim() };
  });

  const readScopedDiffRoot = Effect.fn("ReviewVerificationService.readScopedDiffRoot")(function* (
    cwd: string,
  ) {
    const result = yield* readDiffEvidenceGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (result.stdout !== undefined) return result.stdout.replace(/\n$/, "") || null;
    if (
      isNonRepositoryGitStderr(result.error) ||
      result.error.includes("must be run in a work tree") ||
      !(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return null;
    }
    return yield* new ReviewVerificationError({
      operation: "ReviewVerificationService.readScopedDiffRoot",
      detail: result.error,
    });
  });

  const loadDiffWorkspace = Effect.fn("ReviewVerificationService.loadDiffWorkspace")(function* (
    cwd: string,
    requestedBase: string | undefined,
    linkedItem: LinkedChecklistItemSnapshot | undefined,
    hasExplicitPaths = false,
  ) {
    const base =
      linkedItem === undefined
        ? undefined
        : yield* resolveDiffBase(cwd, linkedItem.baseSha?.trim() ?? requestedBase);
    const comparisonRef = base?.tree ?? requestedBase;
    const changed =
      base?.error !== undefined
        ? { files: [], worktreeRoot: null }
        : linkedItem === undefined && hasExplicitPaths
          ? { files: [], worktreeRoot: yield* readScopedDiffRoot(cwd) }
          : yield* git
              .listReviewChangedPaths({
                cwd,
                ...(comparisonRef !== undefined ? { baseRef: comparisonRef } : {}),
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
    const root =
      changed.worktreeRoot === null ? null : yield* canonicalizePath(changed.worktreeRoot);
    const worktreeState =
      root === null
        ? "missing"
        : (yield* isAllowedWorkspacePath(root))
          ? "available"
          : "outside_workspace";
    return {
      base,
      effectiveRoot: worktreeState === "available" && root !== null ? root : cwd,
      worktreeState,
      planningFiles: worktreeState === "outside_workspace" ? [] : changed.files,
    } as const;
  });

  const scanDiffEvidence = Effect.fn("ReviewVerificationService.scanDiffEvidence")(
    function* (params: {
      readonly effectiveRoot: string;
      readonly worktreeState: "available" | "missing" | "outside_workspace";
      readonly baseRef?: string;
      readonly base?: ResolvedDiffBase | undefined;
      readonly scopedPaths?: ReadonlyArray<string> | undefined;
      readonly unchanged?: ReadonlySet<string> | undefined;
      readonly linkedItem?: LinkedChecklistItemSnapshot | undefined;
    }) {
      const { effectiveRoot, linkedItem, scopedPaths } = params;
      const pathspec = (files: ReadonlyArray<string>) =>
        files.map((file) => `:(top,literal)${file}`);
      const paths = linkedItem === undefined ? (scopedPaths ?? []) : [];
      // Only inventories collected with the patches can establish which paths are out of scope.
      let trackedFiles: ReadonlyArray<string> = [];
      let untrackedFiles: ReadonlyArray<string> = [];
      const violations: Array<VerificationDiffFinding> = [];
      const rechecks: Array<Effect.Effect<void>> = [];
      const unreadablePatchError = "Git patch contains NUL bytes.";
      const platform = yield* HostProcess.Platform;
      const incomplete = (detail: string, file = ".") => {
        violations.push({
          file,
          rule: "diff_evidence_incomplete",
          message: `Incomplete Git diff evidence: ${detail}`,
        });
      };
      const scanPatch = (diffText: string) => {
        for (const violation of scanForbiddenDiffPatterns({
          diffText,
          ...(linkedItem?.acceptanceCriteria !== undefined
            ? { acceptanceCriteria: linkedItem.acceptanceCriteria }
            : {}),
        })) {
          violations.push(violation);
        }
      };

      const readGit = (
        args: ReadonlyArray<string>,
        options?: { readonly maxOutputBytes?: number; readonly expectedExitCode?: number },
      ) => readDiffEvidenceGit(effectiveRoot, args, options);
      if (params.base?.error !== undefined) {
        incomplete(params.base.error);
      } else if (params.worktreeState === "outside_workspace") {
        incomplete("The Git worktree is outside the authorized workspace.");
      } else if (params.worktreeState === "missing") {
        if (linkedItem !== undefined) incomplete("The checkout's Git worktree is unavailable.");
      } else {
        const base = params.base ?? (yield* resolveDiffBase(effectiveRoot, params.baseRef));
        const baseSha = base.tree;
        if (baseSha === undefined) {
          incomplete(base.error);
        } else {
          const diffArgs = [
            "-c",
            "core.quotePath=false",
            "-c",
            "diff.suppressBlankEmpty=false",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-relative",
            "--no-abbrev",
            "--full-index",
            "--submodule=short",
            "--ignore-submodules=none",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--find-renames",
            "--raw",
            "-z",
          ];
          const readTrackedPatch = Effect.fn("ReviewVerificationService.readTrackedPatch")(
            function* (files: ReadonlyArray<string>, maxOutputBytes?: number) {
              const args = [...diffArgs, "--patch", baseSha, "--", ...pathspec(files)];
              const result = yield* readGit(
                args,
                maxOutputBytes !== undefined ? { maxOutputBytes } : undefined,
              );
              if (result.stdout === undefined) return { ok: false as const, error: result.error };
              const parsed = splitRawDiffPatch(result.stdout);
              const changes =
                parsed === undefined ? undefined : parseRawDiffInventory(parsed.inventory);
              if (parsed === undefined || changes === undefined) {
                return {
                  ok: false as const,
                  error: "Git did not return a complete raw inventory and patch.",
                };
              }
              const onlyBinaryAssets = changes.every((change) =>
                change.files.every((file) => BINARY_ASSET_PATH_RE.test(file)),
              );
              // Inspect the patch, not the NUL-delimited inventory. A mixed aggregate
              // falls back to per-file reads to attribute unreadable content.
              if (!onlyBinaryAssets && parsed.patch.includes("\0")) {
                return { ok: false as const, error: unreadablePatchError };
              }
              if (onlyBinaryAssets || !BINARY_PATCH_NOTICE_RE.test(parsed.patch)) {
                return { ok: true as const, ...parsed, changes };
              }
              // A binary notice can come from attributes, not just from the file's bytes.
              // Retry one change at a time so unrelated binary assets keep their normal patch form.
              if (changes.length !== 1) {
                return {
                  ok: false as const,
                  error: "Git returned binary notices in the tracked patch.",
                };
              }
              const textResult = yield* readGit(
                [...diffArgs, "--patch", "--text", baseSha, "--", ...pathspec(files)],
                { maxOutputBytes: maxOutputBytes ?? MAX_STEP_OUTPUT_BYTES },
              );
              const textPatch =
                textResult.stdout === undefined ? undefined : splitRawDiffPatch(textResult.stdout);
              if (
                textPatch === undefined ||
                textPatch.inventory !== parsed.inventory ||
                !TEXT_PATCH_HUNK_RE.test(textPatch.patch) ||
                BINARY_PATCH_NOTICE_RE.test(textPatch.patch)
              ) {
                return {
                  ok: false as const,
                  error:
                    `Could not recover a complete text patch. ${textResult.error ?? ""}`.trim(),
                };
              }
              if (textPatch.patch.includes("\0")) {
                return { ok: false as const, error: unreadablePatchError };
              }
              return { ok: true as const, ...textPatch, changes };
            },
          );
          const collectTrackedFiles = (
            changes: NonNullable<ReturnType<typeof parseRawDiffInventory>>,
          ) => changes.flatMap(({ files }) => files);
          const reconcile = (
            before: NonNullable<ReturnType<typeof parseRawDiffInventory>>,
            after: NonNullable<ReturnType<typeof parseRawDiffInventory>>,
          ) => {
            const beforeRecords = new Set(before.map(({ record }) => record));
            const afterRecords = new Set(after.map(({ record }) => record));
            const mismatch =
              after.find(({ record }) => !beforeRecords.has(record)) ??
              before.find(({ record }) => !afterRecords.has(record));
            if (mismatch !== undefined) {
              incomplete(
                "The tracked inventory changed while Git patches were being read.",
                mismatch.files.at(-1),
              );
            }
            return mismatch === undefined;
          };

          const recheckTrackedPatch = Effect.fn("ReviewVerificationService.recheckTrackedPatch")(
            function* (
              files: ReadonlyArray<string>,
              changes: NonNullable<ReturnType<typeof parseRawDiffInventory>>,
              fingerprint: string,
              maxOutputBytes?: number,
            ) {
              const file =
                files.at(-1) ?? (changes.length === 1 ? changes[0]?.files.at(-1) : undefined);
              const current = yield* readTrackedPatch(files, maxOutputBytes);
              if (!current.ok) {
                incomplete(`Could not recheck tracked patch. ${current.error}`, file);
                return;
              }
              if (
                reconcile(changes, current.changes) &&
                (yield* fingerprintPatch(current.patch)) !== fingerprint
              ) {
                incomplete("Tracked content changed while Git patches were being read.", file);
              }
              return current.changes;
            },
          );
          const aggregate = yield* readTrackedPatch(paths);
          if (aggregate.ok) {
            trackedFiles = collectTrackedFiles(aggregate.changes);
            scanPatch(aggregate.patch);
            if (linkedItem !== undefined) {
              // Raw entries alone have zero destination IDs for unstaged changes.
              const fingerprint = yield* fingerprintPatch(aggregate.patch);
              rechecks.push(
                Effect.gen(function* () {
                  const current = yield* recheckTrackedPatch(paths, aggregate.changes, fingerprint);
                  if (current !== undefined) trackedFiles = collectTrackedFiles(current);
                }),
              );
            }
          } else {
            const inventoryArgs = [...diffArgs, baseSha, "--", ...pathspec(paths)];
            const inventory = yield* readGit(inventoryArgs);
            const changes =
              inventory.stdout === undefined ? undefined : parseRawDiffInventory(inventory.stdout);
            if (changes === undefined) {
              incomplete(`Could not list changed tracked paths. ${inventory.error ?? ""}`.trim());
            } else if (changes.length === 0) {
              incomplete(`Could not read tracked patch. ${aggregate.error}`);
            } else {
              trackedFiles = collectTrackedFiles(changes);
              for (const change of changes) {
                const patch = yield* readTrackedPatch(change.files, MAX_STEP_OUTPUT_BYTES);
                if (!patch.ok || patch.patch === "") {
                  incomplete(
                    `Could not read tracked patch. ${patch.ok ? "The changed path returned an empty patch." : patch.error}`,
                    change.files.at(-1),
                  );
                } else {
                  reconcile([change], patch.changes);
                  scanPatch(patch.patch);
                  if (linkedItem !== undefined) {
                    rechecks.push(
                      recheckTrackedPatch(
                        change.files,
                        patch.changes,
                        yield* fingerprintPatch(patch.patch),
                        MAX_STEP_OUTPUT_BYTES,
                      ).pipe(Effect.asVoid),
                    );
                  }
                }
              }
              rechecks.push(
                Effect.gen(function* () {
                  const finalInventory = yield* readGit(inventoryArgs);
                  if (finalInventory.stdout === inventory.stdout) return;
                  const finalChanges =
                    finalInventory.stdout === undefined
                      ? undefined
                      : parseRawDiffInventory(finalInventory.stdout);
                  if (finalChanges === undefined) {
                    incomplete(
                      `Could not recheck changed tracked paths. ${finalInventory.error ?? ""}`.trim(),
                    );
                  } else {
                    trackedFiles = collectTrackedFiles(finalChanges);
                    reconcile(changes, finalChanges);
                  }
                }),
              );
            }
          }
        }

        const readUntrackedPaths = () =>
          readGit(["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspec(paths)]);
        const untracked = yield* readUntrackedPaths();
        const files =
          untracked.stdout !== undefined ? readNullTerminatedFields(untracked.stdout) : undefined;
        if (files === undefined) {
          incomplete(`Could not list untracked paths. ${untracked.error ?? ""}`.trim());
        } else {
          untrackedFiles =
            paths.length === 0
              ? files
              : files.filter((file) => GitVcsDriver.matchesScopedReviewPath(file, paths));
          for (const file of untrackedFiles) {
            if (file.endsWith("/")) {
              incomplete("Could not read untracked directory as a file.", file);
              continue;
            }
            if (baseSha === undefined) continue;
            const baseEntry = yield* readGit([
              "--literal-pathspecs",
              "ls-tree",
              "--full-tree",
              "--name-only",
              "-z",
              baseSha,
              "--",
              file,
            ]);
            if (baseEntry.stdout === undefined) {
              incomplete(
                `Could not check untracked path against the comparison base. ${baseEntry.error}`,
                file,
              );
              continue;
            }
            if (baseEntry.stdout !== "") {
              incomplete(
                "Git lists this path as untracked, but it exists in the comparison base.",
                file,
              );
              continue;
            }
            const readUntrackedPatch = (asText: boolean) =>
              readGit(
                [
                  "-c",
                  "core.quotePath=false",
                  "diff",
                  "--no-index",
                  ...(asText ? ["--text"] : []),
                  "--no-color",
                  "--no-ext-diff",
                  "--no-textconv",
                  "--full-index",
                  "--src-prefix=a/",
                  "--dst-prefix=b/",
                  "--",
                  "/dev/null",
                  `./${file}`,
                ],
                { maxOutputBytes: MAX_STEP_OUTPUT_BYTES, expectedExitCode: 1 },
              );
            const readUntrackedEvidence = Effect.fn(
              "ReviewVerificationService.readUntrackedEvidence",
            )(function* () {
              const patch = yield* readUntrackedPatch(false);
              if (patch.stdout === undefined || BINARY_ASSET_PATH_RE.test(file)) return patch;
              if (patch.stdout.includes("\0")) {
                return { stdout: undefined, error: unreadablePatchError };
              }
              if (!BINARY_PATCH_NOTICE_RE.test(patch.stdout)) return patch;

              const textPatch = yield* readUntrackedPatch(true);
              if (textPatch.stdout?.includes("\0")) {
                return { stdout: undefined, error: unreadablePatchError };
              }
              return textPatch.stdout !== undefined &&
                TEXT_PATCH_HUNK_RE.test(textPatch.stdout) &&
                !BINARY_PATCH_NOTICE_RE.test(textPatch.stdout)
                ? textPatch
                : {
                    error:
                      `Could not recover a complete text patch. ${textPatch.error ?? ""}`.trim(),
                  };
            });
            const patch = yield* readUntrackedEvidence();
            if (!patch.stdout) {
              incomplete(
                `Could not read untracked patch. ${patch.error ?? "Git returned an empty patch."}`,
                file,
              );
            } else {
              scanPatch(patch.stdout);
              if (linkedItem !== undefined) {
                const fingerprint = yield* fingerprintPatch(patch.stdout);
                rechecks.push(
                  Effect.gen(function* () {
                    const current = yield* readUntrackedEvidence();
                    if (!current.stdout) {
                      incomplete(
                        `Could not recheck untracked patch. ${current.error ?? "Git returned an empty patch."}`,
                        file,
                      );
                    } else if ((yield* fingerprintPatch(current.stdout)) !== fingerprint) {
                      incomplete(
                        "Untracked content changed while Git patches were being read.",
                        file,
                      );
                    }
                  }),
                );
              }
            }
          }
        }
        for (const recheck of rechecks) yield* recheck;
        if (linkedItem !== undefined && files !== undefined) {
          const current = yield* readUntrackedPaths();
          if (current.stdout !== untracked.stdout) {
            const finalFiles =
              current.stdout === undefined ? undefined : readNullTerminatedFields(current.stdout);
            if (finalFiles === undefined) {
              incomplete(`Could not recheck untracked paths. ${current.error ?? ""}`.trim());
            } else {
              const before = new Set(files);
              const after = new Set(finalFiles);
              const mismatch =
                finalFiles.find((file) => !before.has(file)) ??
                files.find((file) => !after.has(file));
              untrackedFiles = finalFiles;
              incomplete(
                "The untracked inventory changed while Git patches were being read.",
                mismatch,
              );
            }
          }
        }
      }

      return [
        ...violations,
        ...scanForbiddenDiffPatterns({
          diffText: "",
          changedFiles: [
            ...trackedFiles,
            ...untrackedFiles.map((file) => file.replace(/\/+$/, "")),
          ].filter((file) => !params.unchanged?.has(file)),
          root: effectiveRoot,
          platform,
          ...(linkedItem?.files !== undefined ? { allowedFiles: linkedItem.files } : {}),
          ...(linkedItem?.exemptFiles !== undefined ? { exemptFiles: linkedItem.exemptFiles } : {}),
          ...(linkedItem !== undefined ? { checklistItemId: linkedItem.id } : {}),
        }),
      ];
    },
  );

  const resolveChecklistProtocolContext = Effect.fn(
    "ReviewVerificationService.resolveChecklistProtocolContext",
  )(function* (
    options: VerificationProtocolOptions | undefined,
    inputThreadId: ThreadId | undefined,
    inputChecklistItemId: string | undefined,
  ) {
    let teamScope = options?.teamScope;
    if (teamScope === undefined && options?.teamThreadId !== undefined) {
      teamScope = yield* teamScratchpadScope(options.teamThreadId).pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(Path.Path, path),
      );
    }

    const callerThreadId = options?.callerThreadId ?? inputThreadId;
    const delegatedTask =
      teamScope !== undefined && callerThreadId !== undefined
        ? yield* findTeamDelegatedTaskContextByChildThread(teamScope, callerThreadId).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;

    const isIndependentReviewer =
      options?.isIndependentReviewer === true ||
      isIndependentReviewerRole(delegatedTask?.ownerRole);

    const checklistItemId =
      options?.checklistItemId ??
      inputChecklistItemId ??
      delegatedTask?.checklistItemId ??
      options?.checklistItem?.id;

    let linkedItem: LinkedChecklistItemSnapshot | undefined = options?.checklistItem;
    let storedItem: TeamScratchpadChecklistItem | undefined;
    let initialDirtyFiles: ReadonlyArray<string> | undefined;
    if (teamScope !== undefined && checklistItemId !== undefined) {
      const checklist = yield* readTeamChecklist(teamScope, {
        projectEvidence: false,
        baselineItemId: checklistItemId,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => undefined),
      );
      const matched = checklist?.items.find((entry) => entry.id === checklistItemId);
      if (matched !== undefined) {
        storedItem = matched;
        initialDirtyFiles = checklist?.initialDirtyFiles;
        const hostPlatform = yield* HostProcess.Platform;
        const siblingExemptFiles = computeSiblingExemptFiles(
          matched,
          checklist?.items ?? [],
          hostPlatform,
        );
        const resolvedBaseSha = matched.baseSha ?? delegatedTask?.baseSha ?? undefined;
        linkedItem = {
          id: matched.id,
          ...(matched.files !== undefined ? { files: matched.files } : {}),
          ...(siblingExemptFiles.length > 0 ? { exemptFiles: siblingExemptFiles } : {}),
          ...(matched.acceptanceCriteria !== undefined
            ? { acceptanceCriteria: matched.acceptanceCriteria }
            : {}),
          ...(resolvedBaseSha !== undefined ? { baseSha: resolvedBaseSha } : {}),
          ...(matched.verifyCmd !== undefined ? { verifyCmd: matched.verifyCmd } : {}),
        };
      }
    }

    return {
      teamScope,
      checklistItemId,
      isIndependentReviewer,
      linkedItem,
      storedItem,
      initialDirtyFiles,
      callerThreadId,
      isolation: options?.isolation,
    };
  });

  const executeCircuitBreakerRollback = Effect.fn(
    "ReviewVerificationService.executeCircuitBreakerRollback",
  )(function* (params: {
    readonly effectiveRoot: string;
    readonly baseSha: string;
    readonly files: ReadonlyArray<string> | undefined;
    readonly isolation: "worktree" | "shared" | undefined;
  }) {
    const skippedEntries: Array<string> = [];
    const trimmedSha = params.baseSha.trim();
    if (!FULL_HEX_SHA_RE.test(trimmedSha)) return skippedEntries;
    if (!(yield* isAllowedWorkspacePath(params.effectiveRoot))) return skippedEntries;

    const isIsolatedWorktree =
      params.isolation !== "shared" && (yield* isGitWorktreeCheckout(params.effectiveRoot));

    if (isIsolatedWorktree) {
      yield* runOptionalGit({
        operation: "ReviewVerificationService.circuitBreakerReset",
        cwd: params.effectiveRoot,
        args: ["reset", "--hard", trimmedSha],
        allowNonZeroExit: true,
      });
      yield* runOptionalGit({
        operation: "ReviewVerificationService.circuitBreakerClean",
        cwd: params.effectiveRoot,
        args: ["clean", "-fd"],
        allowNonZeroExit: true,
      });
      return skippedEntries;
    }

    // Shared checkouts restore only literal files and directory subtrees. Git pathspec globs differ
    // from checklist globs, so glob and whole-workspace entries are reported instead of restored.
    const confinedFiles: Array<string> = [];
    for (const entry of params.files ?? []) {
      const trimmed = entry.trim();
      const relative = path.isAbsolute(trimmed)
        ? path.relative(params.effectiveRoot, trimmed)
        : trimmed;
      const literal = relative
        .replaceAll("\\", "/")
        .replace(/\/+$/, "")
        .replace(/\/\*\*$/, "");
      const normalized = GitVcsDriver.normalizeScopedReviewPaths([literal]);
      const relPath = normalized.ok ? normalized.paths[0] : undefined;
      if (
        /[*?]/.test(literal) ||
        relPath === undefined ||
        !KnownWorkspaces.isWithinRoot(
          path,
          path.resolve(params.effectiveRoot, ...relPath.split("/")),
          params.effectiveRoot,
        )
      ) {
        if (trimmed.length > 0) skippedEntries.push(trimmed);
        continue;
      }
      const pathspec = `:(literal)${relPath}`;
      if (!confinedFiles.includes(pathspec)) confinedFiles.push(pathspec);
    }
    if (confinedFiles.length === 0) return skippedEntries;

    const batch = yield* runOptionalGit({
      operation: "ReviewVerificationService.circuitBreakerScopedRestore",
      cwd: params.effectiveRoot,
      args: ["checkout", trimmedSha, "--", ...confinedFiles],
      allowNonZeroExit: true,
    });
    if (batch !== null && Number(batch.exitCode) !== 0 && confinedFiles.length > 1) {
      for (const relPath of confinedFiles) {
        yield* runOptionalGit({
          operation: "ReviewVerificationService.circuitBreakerScopedRestoreFile",
          cwd: params.effectiveRoot,
          args: ["checkout", trimmedSha, "--", relPath],
          allowNonZeroExit: true,
        });
      }
    }
    return skippedEntries;
  });

  const recordVerificationProtocolOutcome = Effect.fn(
    "ReviewVerificationService.recordVerificationProtocolOutcome",
  )(function* (params: {
    readonly protocolContext: {
      readonly teamScope: TeamScratchpadScope | undefined;
      readonly checklistItemId: string | undefined;
      readonly isIndependentReviewer: boolean;
      readonly linkedItem: LinkedChecklistItemSnapshot | undefined;
      readonly isolation: "worktree" | "shared" | undefined;
    };
    readonly effectiveRoot: string;
    readonly passed: boolean;
    readonly rootErrorSignature: string;
    readonly evidenceKind: VerificationEvidence["kind"];
    readonly summary: string;
    readonly command?: string | undefined;
    readonly checkoutAttemptFence?: CheckoutAttemptFence;
  }) {
    const { teamScope, checklistItemId, isIndependentReviewer, linkedItem, isolation } =
      params.protocolContext;
    if (teamScope === undefined || checklistItemId === undefined || isIndependentReviewer) {
      return undefined;
    }

    const recordedAt = DateTime.formatIso(yield* DateTime.now);
    const trimmedSummary =
      params.summary.trim().slice(0, 1_000) || (params.passed ? "passed" : "failed");
    const trimmedCommand = params.command?.trim().slice(0, 1_000);
    const evidence: VerificationEvidence = {
      kind: params.evidenceKind,
      passed: params.passed,
      summary: TrimmedNonEmptyString.make(trimmedSummary),
      ...(trimmedCommand !== undefined && trimmedCommand.length > 0
        ? { command: TrimmedNonEmptyString.make(trimmedCommand) }
        : {}),
      recordedAt,
    };

    const attempt = yield* recordChecklistVerificationAttempt(
      teamScope,
      {
        id: checklistItemId,
        passed: params.passed,
        ...(!params.passed && params.rootErrorSignature.length > 0
          ? { rootErrorSignature: params.rootErrorSignature }
          : {}),
        evidence,
      },
      params.checkoutAttemptFence,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => undefined),
    );
    if (attempt === undefined || attempt.superseded) return undefined;

    const baseSha = attempt.item.baseSha ?? linkedItem?.baseSha;
    const rollbackSkippedEntries =
      attempt.circuitBreakerJustTripped &&
      baseSha !== undefined &&
      FULL_HEX_SHA_RE.test(baseSha.trim())
        ? yield* executeCircuitBreakerRollback({
            effectiveRoot: params.effectiveRoot,
            baseSha,
            files: attempt.item.files ?? linkedItem?.files,
            isolation,
          })
        : [];

    return {
      rollbackSkippedEntries,
      checkoutEvidence: attempt.checkoutEvidence,
      circuitBreakerTripped: attempt.circuitBreakerTripped,
      circuitBreakerJustTripped: attempt.circuitBreakerJustTripped,
      circuitBreakerSummary: attempt.item.circuitBreakerSummary,
      fallbackFile: attempt.item.files?.[0] ?? linkedItem?.files?.[0] ?? "",
    };
  });

  const verifyDiff: ReviewVerificationService["Service"]["verifyDiff"] = Effect.fn(
    "ReviewVerificationService.verifyDiff",
  )(function* (input, options) {
    if (input.candidate !== undefined) {
      return yield* verifyCandidateDiff(input, options?.candidateBinding, defaultCandidateBackend);
    }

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
      if (normalized.paths.length === 0) {
        return yield* new ReviewVerificationError({
          operation: "ReviewVerificationService.verifyDiff",
          detail:
            "Explicit 'paths' selection must contain at least one path; omit 'paths' to verify the full diff.",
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
    // The display cap must not hide the non-typecheck error that keys a strike signature.
    let firstNonTypecheckError: ReviewDiagnosticItem | undefined;
    let cancelAttempt: Effect.Effect<void, ReviewVerificationError> = Effect.void;
    let mergeParallelStageResults: (cancelledNowMs?: number) => void = () => {};
    const cancelledRef = yield* Ref.make(false);
    const publishGate = yield* Semaphore.make(1);
    const runStateRef = yield* Ref.make<VerificationRunState>("running");

    const appendDiagnostics = (
      items: ReadonlyArray<ReviewDiagnosticItem>,
      stepTruncated: boolean,
    ) => {
      if (stepTruncated) diagnosticsTruncated = true;
      for (const item of items) {
        if (seenDiagnosticIds.has(item.id)) continue;
        seenDiagnosticIds.add(item.id);
        if (
          firstNonTypecheckError === undefined &&
          item.source !== "typecheck" &&
          item.severity === "error"
        ) {
          firstNonTypecheckError = item;
        }
        if (collectedDiagnostics.length < MAX_VERIFY_DIAGNOSTICS) {
          collectedDiagnostics.push(item);
        } else {
          diagnosticsTruncated = true;
        }
      }
    };

    const buildParsedGate = (params: {
      readonly source: ReviewDiagnosticSource;
      readonly exitCode: number;
      readonly durationMs: number;
      readonly parsed: VerifyDiagnosticsResult;
      readonly useScopedDiagnostics: boolean;
      readonly logTail: string | undefined;
      readonly fallbackFile: string;
      readonly outputTruncated?: boolean | undefined;
      // A nonzero step printed no parsed error of its own, so other output cannot explain it.
      readonly unexplainedStepFailure?: boolean | undefined;
    }): {
      readonly check: ReviewVerifyCheckResult;
      readonly diagnostics: ReadonlyArray<ReviewDiagnosticItem>;
      readonly stepTruncated: boolean;
    } => {
      const diagnostics = params.parsed.diagnostics.map(toReviewDiagnosticItem);
      let errorCount = params.parsed.errorCount;
      const warningCount = params.parsed.warningCount;
      const outOfScopeErrorCount = params.parsed.outOfScopeErrorCount;

      // Output cut at the capture limit may have hidden an in-scope error.
      const failedSolelyOutOfScope =
        params.exitCode !== 0 &&
        params.outputTruncated !== true &&
        params.unexplainedStepFailure !== true &&
        params.useScopedDiagnostics &&
        errorCount === 0 &&
        outOfScopeErrorCount > 0;
      const unparsedCrash = params.exitCode !== 0 && errorCount === 0 && !failedSolelyOutOfScope;

      const stepTruncated = params.parsed.truncated || params.outputTruncated === true;
      if (unparsedCrash) {
        errorCount = 1;
        // Never assign an unparsed, truncated, or unexplained typecheck failure to a target
        // file or promote clipped logTail text into a diagnostic message.
        const syntheticFile = params.source === "typecheck" ? "" : params.fallbackFile;
        const syntheticMessage =
          params.source === "typecheck"
            ? params.outputTruncated === true
              ? `Typecheck output exceeded the capture limit before all diagnostics could be parsed (exit code ${params.exitCode}).`
              : params.unexplainedStepFailure === true
                ? `Typecheck command exited with code ${params.exitCode} without a parsed error in its output.`
                : summarizeCommandFailure(params.source, params.exitCode, undefined)
            : summarizeCommandFailure(params.source, params.exitCode, params.logTail);
        diagnostics.push(
          syntheticFailureDiagnostic(params.source, syntheticFile, syntheticMessage),
        );
      }

      const status: ReviewVerifyCheckResult["status"] = errorCount > 0 ? "failed" : "passed";
      return {
        check: {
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
        },
        diagnostics,
        stepTruncated,
      };
    };

    const runWorkflow = Effect.gen(function* () {
      const protocolContext = yield* resolveChecklistProtocolContext(
        options,
        input.threadId,
        input.checklistItemId,
      );
      const linkedItem = protocolContext.linkedItem;
      // Typecheck errors outside the item's files are baseline noise: they never key the strike
      // signature, and a run whose only failure is such noise or unparsed output is no strike.
      const checklistScope =
        linkedItem?.files !== undefined && linkedItem.files.length > 0
          ? linkedItem.files
          : undefined;
      const explicitPaths = normalizedPaths;
      const hasExplicitPaths = normalizedPaths !== undefined;
      const optOutFullDirtyDiff = !hasExplicitPaths && input.scopedOnly === false;
      const usesLinkedScope =
        checklistScope !== undefined && !hasExplicitPaths && !optOutFullDirtyDiff;
      // Only a full diff run can record a checklist attempt or SIM outcome.
      const isPartialRun = hasExplicitPaths || input.scopedOnly === true;
      const { storedItem, teamScope, callerThreadId } = protocolContext;
      const leaderRoot = options?.leaderCheckoutRoot;
      const pinnedCmd = storedItem?.verifyCmd?.trim();
      const pinnedBase = storedItem?.baseSha;
      const checkoutAttempt = yield* Effect.gen(function* () {
        if (
          teamScope === undefined ||
          callerThreadId !== teamScope.teamThreadId ||
          protocolContext.isIndependentReviewer ||
          storedItem === undefined ||
          isPartialRun ||
          input.verifyCmd !== undefined ||
          input.baseRef !== undefined ||
          pinnedCmd === undefined ||
          pinnedCmd.length === 0 ||
          pinnedBase === undefined ||
          !FULL_HEX_SHA_RE.test(pinnedBase) ||
          leaderRoot === undefined ||
          candidateCwd !== leaderRoot
        )
          return undefined;
        const attempt = {
          policy: checkoutPolicy(storedItem, leaderRoot, linkedItem?.exemptFiles),
          root: leaderRoot,
        };
        const provideStore = <A, E>(
          effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
        ) =>
          effect.pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
        const fence = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const token = yield* provideStore(
              startCheckoutEvidence(teamScope, storedItem.id, attempt),
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ReviewVerificationError({
                    operation: "ReviewVerificationService.startCheckoutEvidence",
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
            cancelAttempt = provideStore(
              cancelCheckoutEvidence(teamScope, storedItem.id, token),
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ReviewVerificationError({
                    operation: "ReviewVerificationService.cancelCheckoutEvidence",
                    detail: cause.message,
                    cause,
                  }),
              ),
              Effect.uninterruptible,
            );
            return { ...attempt, token };
          }),
        );
        const { revision, unchanged } = yield* capturePinnedCheckout(
          git.execute,
          leaderRoot,
          pinnedBase,
          protocolContext.initialDirtyFiles,
        );
        const revalidateEvidence = (
          evidence: NonNullable<ReviewVerifyDiffResult["checkoutEvidence"]>,
        ) =>
          provideStore(
            Effect.gen(function* () {
              const readDestination = options?.readLeaderCheckoutRoot;
              if (readDestination !== undefined && (yield* readDestination) !== evidence.root) {
                return { ...evidence, freshness: "stale" as const };
              }
              const current = yield* captureCheckoutRevision(git.execute, evidence.root);
              if (current === null) return { ...evidence, freshness: "unknown" as const };
              if (
                current.headSha !== evidence.headSha ||
                current.digest !== evidence.digest ||
                (readDestination !== undefined && (yield* readDestination) !== evidence.root)
              ) {
                return { ...evidence, freshness: "stale" as const };
              }
              return evidence;
            }),
          );
        const publicationFence = { ...fence, revalidateEvidence };
        const isActive = provideStore(
          isCheckoutAttemptActive(teamScope, storedItem.id, fence),
        ).pipe(Effect.orElseSucceed(() => false));
        const record = (evidence: NonNullable<ReviewVerifyDiffResult["checkoutEvidence"]>) =>
          provideStore(
            recordCheckoutEvidenceWithResult(teamScope, storedItem.id, {
              ...publicationFence,
              evidence,
            }),
          ).pipe(Effect.orElseSucceed(() => undefined));
        return {
          fence: publicationFence,
          isActive,
          record,
          revision,
          unchanged,
          baseSha: pinnedBase,
          command: pinnedCmd,
        };
      });
      const diffWorkspace = yield* loadDiffWorkspace(
        candidateCwd,
        input.baseRef,
        linkedItem,
        hasExplicitPaths,
      );
      const { effectiveRoot } = diffWorkspace;
      const unchanged =
        checkoutAttempt !== undefined
          ? checkoutAttempt.unchanged
          : protocolContext.initialDirtyFiles && pinnedBase && effectiveRoot === leaderRoot
            ? (yield* capturePinnedCheckout(
                git.execute,
                effectiveRoot,
                pinnedBase,
                protocolContext.initialDirtyFiles,
                "scope",
              )).unchanged
            : undefined;
      const platform = yield* HostProcess.Platform;
      const targetFiles =
        explicitPaths !== undefined
          ? explicitPaths.flatMap((entry) => {
              const rel = toWorkspaceRelativePosixPath(effectiveRoot, entry);
              return rel === undefined || rel === "" ? [] : [rel];
            })
          : usesLinkedScope
            ? diffWorkspace.planningFiles.filter((file) =>
                isChangedFileInChecklistScope(file, checklistScope, effectiveRoot, platform),
              )
            : optOutFullDirtyDiff
              ? diffWorkspace.planningFiles
              : diffWorkspace.planningFiles.filter(
                  (file) =>
                    !unchanged?.has(file) ||
                    isChangedFileInChecklistScope(
                      file,
                      linkedItem?.files ?? [],
                      effectiveRoot,
                      platform,
                    ),
                );
      const useScopedDiagnostics = input.scopedOnly ?? hasExplicitPaths;
      const scopedFiles = useScopedDiagnostics ? targetFiles : undefined;
      const fallbackFile = targetFiles[0] ?? "";

      const plan = resolveAffectedVerificationPlan(effectiveRoot, targetFiles);
      const effectiveTypecheckDirs =
        input.scopedOnly !== false &&
        (hasExplicitPaths || input.scopedOnly === true || usesLinkedScope) &&
        targetFiles.length > 0 &&
        targetFiles.every(isDocsOrTestOnlyFile)
          ? resolveDirectTypecheckDirs(effectiveRoot, targetFiles)
          : plan.typecheckDirs;
      const hostEnv = yield* HostProcess.Environment;
      const sanitizedEnv = buildSanitizedVerificationEnv(hostEnv);

      type ParallelVerifySource = "typecheck" | "lint" | "test" | "cargo" | "verify_cmd";
      interface ParallelStageOutcome {
        readonly check: ReviewVerifyCheckResult;
        readonly diagnostics: ReadonlyArray<ReviewDiagnosticItem>;
        readonly stepTruncated: boolean;
        readonly typecheckOutputTruncated?: boolean;
        readonly firstAttributableTypecheck?: ReviewDiagnosticItem | undefined;
      }
      const parallelVerifySources: ReadonlyArray<ParallelVerifySource> = [
        "typecheck",
        "lint",
        "test",
        "cargo",
        "verify_cmd",
      ];
      const parallelStageStarts = new Map<ParallelVerifySource, number>();
      const parallelStageResults = new Map<ParallelVerifySource, ParallelStageOutcome>();
      let parallelPhaseMerged = false;
      let typecheckOutputTruncated = false;
      let firstAttributableTypecheck: ReviewDiagnosticItem | undefined;

      mergeParallelStageResults = (cancelledNowMs?: number) => {
        if (parallelPhaseMerged) return;
        parallelPhaseMerged = true;
        for (const source of parallelVerifySources) {
          const outcome = parallelStageResults.get(source);
          if (outcome !== undefined) {
            completedChecks.push(outcome.check);
            appendDiagnostics(outcome.diagnostics, outcome.stepTruncated);
            if (source === "typecheck") {
              if (outcome.typecheckOutputTruncated) typecheckOutputTruncated = true;
              if (outcome.firstAttributableTypecheck !== undefined) {
                firstAttributableTypecheck = outcome.firstAttributableTypecheck;
              }
            }
            continue;
          }
          const startedAtMs = parallelStageStarts.get(source);
          if (cancelledNowMs !== undefined && startedAtMs !== undefined) {
            completedChecks.push({
              source,
              status: "cancelled",
              exitCode: null,
              durationMs: Math.max(0, cancelledNowMs - startedAtMs),
              errorCount: 0,
              warningCount: 0,
            });
          }
        }
      };

      const skippedStageOutcome = (
        source: ParallelVerifySource,
        durationMs = 0,
      ): ParallelStageOutcome => ({
        check: {
          source,
          status: "skipped",
          exitCode: null,
          durationMs,
          errorCount: 0,
          warningCount: 0,
        },
        diagnostics: [],
        stepTruncated: false,
      });

      const verifyCacheRoot =
        (yield* resolveEnclosingWorkspaceRoot(effectiveRoot)) ?? effectiveRoot;

      const runParallelStage = Effect.fn("runParallelStage")(function* (
        source: ParallelVerifySource,
        run: (stageStartMs: number) => Effect.Effect<ParallelStageOutcome, ReviewVerificationError>,
      ) {
        const stageStartMs = yield* Clock.currentTimeMillis;
        parallelStageStarts.set(source, stageStartMs);
        return yield* run(stageStartMs).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              parallelStageResults.set(source, outcome);
              parallelStageStarts.delete(source);
            }),
          ),
          Effect.tapError(() =>
            Effect.sync(() => {
              parallelStageStarts.delete(source);
            }),
          ),
        );
      });

      const runTypecheckStage = Effect.fn("runTypecheckStage")(function* (
        stageStartMs: number,
      ): Effect.fn.Return<ParallelStageOutcome, ReviewVerificationError> {
        const typecheckCommands =
          targetFiles.length === 0
            ? []
            : yield* resolveTypecheckCommands(
                effectiveRoot,
                effectiveTypecheckDirs,
                plan.lintFiles,
              );
        if (typecheckCommands.length === 0) {
          return skippedStageOutcome("typecheck");
        }
        return yield* withVerifyExecutionSlot(
          scopedVerifyCacheKeys("typecheck", verifyCacheRoot, platform),
          Effect.gen(function* () {
            let stageOutputTruncated = false;
            let stageUnexplainedStep = false;
            let stageAttributable: ReviewDiagnosticItem | undefined;
            const rewrittenChunks: Array<string> = [];
            const stdoutLogs: Array<string> = [];
            const stderrLogs: Array<string> = [];
            let worstExitCode = 0;
            let executedCount = 0;
            for (const cmd of typecheckCommands) {
              const outcome =
                cmd.command === "vp"
                  ? yield* runVpStepOrSkip({
                      source: "typecheck",
                      args: cmd.args,
                      cwd: cmd.stepCwd,
                      workspaceRoot: effectiveRoot,
                      env: sanitizedEnv,
                      requirePackageManifest: true,
                      hasAffectedPackages: plan.affectedPackages.length > 0,
                    })
                  : yield* runSpawnedStep({
                      source: "typecheck",
                      command: cmd.command,
                      args: cmd.args,
                      cwd: cmd.stepCwd,
                      env: sanitizedEnv,
                    }).pipe(Effect.map((step) => ({ kind: "executed" as const, step })));
              if (outcome.kind === "skipped") continue;
              executedCount += 1;
              const stepResult = outcome.step;
              if (stepResult.exitCode !== 0 && worstExitCode === 0) {
                worstExitCode = stepResult.exitCode;
              }
              if (stepResult.outputTruncated) stageOutputTruncated = true;
              stdoutLogs.push(stepResult.stdoutText);
              stderrLogs.push(stepResult.stderrText);
              const combinedStepText = [stepResult.stdoutText, stepResult.stderrText]
                .filter((part) => part.length > 0)
                .join("\n");
              const rewrittenStepText = rewriteTypeScriptSubdirPaths(
                path,
                effectiveRoot,
                cmd.stepCwd,
                combinedStepText,
              );
              if (
                isUnexplainedTypecheckStep(stepResult.exitCode, rewrittenStepText, effectiveRoot)
              ) {
                stageUnexplainedStep = true;
              }
              rewrittenChunks.push(rewrittenStepText);
            }
            const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - stageStartMs);
            if (executedCount === 0) {
              return skippedStageOutcome("typecheck", durationMs);
            }
            const typecheckOutput = rewrittenChunks.join("\n");
            // Only a full run records an outcome, and it is never path-scoped. Parse it uncapped
            // once so an in-scope error past the display cap still keys the strike.
            const fullParse = isPartialRun
              ? undefined
              : parseTypeScriptVerifyDiagnostics({
                  output: typecheckOutput,
                  workspaceRoot: effectiveRoot,
                  maxDiagnostics: Number.POSITIVE_INFINITY,
                });
            const parsed =
              fullParse === undefined
                ? parseTypeScriptVerifyDiagnostics({
                    output: typecheckOutput,
                    workspaceRoot: effectiveRoot,
                    ...(scopedFiles !== undefined ? { scopedFiles } : {}),
                  })
                : {
                    ...fullParse,
                    diagnostics: fullParse.diagnostics.slice(0, MAX_VERIFY_DIAGNOSTICS),
                    truncated: fullParse.diagnostics.length > MAX_VERIFY_DIAGNOSTICS,
                  };
            const attributable = fullParse?.diagnostics.find(
              (diag) =>
                diag.severity === "error" &&
                hasDiagnosticLocation(diag) &&
                (checklistScope === undefined ||
                  isChangedFileInChecklistScope(
                    diag.file,
                    checklistScope,
                    effectiveRoot,
                    platform,
                  )),
            );
            if (attributable !== undefined) {
              stageAttributable = toReviewDiagnosticItem(attributable);
            }
            const built = buildParsedGate({
              source: "typecheck",
              exitCode: worstExitCode,
              durationMs,
              parsed,
              useScopedDiagnostics,
              logTail: extractLogTail(stdoutLogs.join("\n"), stderrLogs.join("\n")),
              fallbackFile,
              outputTruncated: stageOutputTruncated,
              unexplainedStepFailure: stageUnexplainedStep,
            });
            return {
              ...built,
              typecheckOutputTruncated: stageOutputTruncated,
              firstAttributableTypecheck: stageAttributable,
            };
          }),
        );
      });

      const runLintStage = Effect.fn("runLintStage")(function* (
        stageStartMs: number,
      ): Effect.fn.Return<ParallelStageOutcome, ReviewVerificationError> {
        if (plan.lintFiles.length === 0) {
          return skippedStageOutcome("lint");
        }
        return yield* withVerifyExecutionSlot(
          scopedVerifyCacheKeys("lint", verifyCacheRoot, platform),
          Effect.gen(function* () {
            const lintOutcome = yield* runVpStepOrSkip({
              source: "lint",
              args: ["lint", "--format", "json", ...plan.lintFiles],
              cwd: effectiveRoot,
              workspaceRoot: effectiveRoot,
              env: sanitizedEnv,
              requirePackageManifest: true,
              hasAffectedPackages: plan.affectedPackages.length > 0,
            });
            const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - stageStartMs);
            if (lintOutcome.kind === "skipped") {
              return skippedStageOutcome("lint", durationMs);
            }
            const stepResult = lintOutcome.step;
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
            return buildParsedGate({
              source: "lint",
              exitCode: stepResult.exitCode,
              durationMs,
              parsed,
              useScopedDiagnostics,
              logTail: extractLogTail(stepResult.stdoutText, stepResult.stderrText),
              fallbackFile,
              outputTruncated: stepResult.outputTruncated,
            });
          }),
        );
      });

      const runTestStage = Effect.fn("runTestStage")(function* (
        stageStartMs: number,
      ): Effect.fn.Return<ParallelStageOutcome, ReviewVerificationError> {
        if (plan.vitestFiles.length === 0 && plan.nodeTestFiles.length === 0) {
          return skippedStageOutcome("test");
        }
        return yield* withVerifyExecutionSlot(
          scopedVerifyCacheKeys("test", verifyCacheRoot, platform),
          Effect.gen(function* () {
            const testOutputs: Array<string> = [];
            const stdoutLogs: Array<string> = [];
            const stderrLogs: Array<string> = [];
            let worstExitCode = 0;
            let ranAnyTestCommand = false;

            if (plan.vitestFiles.length > 0) {
              const vitestOutcome = yield* runVpStepOrSkip({
                source: "test",
                args: ["test", "run", "--passWithNoTests", ...plan.vitestFiles],
                cwd: effectiveRoot,
                workspaceRoot: effectiveRoot,
                env: sanitizedEnv,
                requirePackageManifest: true,
                hasAffectedPackages: plan.affectedPackages.length > 0,
              });
              if (vitestOutcome.kind === "executed") {
                ranAnyTestCommand = true;
                const vitestStep = vitestOutcome.step;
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
            }

            if (plan.nodeTestFiles.length > 0) {
              ranAnyTestCommand = true;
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
                [nodeStep.stdoutText, nodeStep.stderrText]
                  .filter((part) => part.length > 0)
                  .join("\n"),
              );
            }

            const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - stageStartMs);
            if (!ranAnyTestCommand) {
              return skippedStageOutcome("test", durationMs);
            }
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
            return buildParsedGate({
              source: "test",
              exitCode: worstExitCode,
              durationMs,
              parsed,
              useScopedDiagnostics,
              logTail: extractLogTail(stdoutLogs.join("\n"), stderrLogs.join("\n")),
              fallbackFile: plan.vitestFiles[0] ?? plan.nodeTestFiles[0] ?? fallbackFile,
            });
          }),
        );
      });

      const cargoDirs = yield* resolveCargoDirectories(effectiveRoot, targetFiles);
      const runCargoStage = Effect.fn("runCargoStage")(function* (
        stageStartMs: number,
      ): Effect.fn.Return<ParallelStageOutcome, ReviewVerificationError> {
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

        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - stageStartMs);
        const parsed = parseCargoVerifyDiagnostics({
          output: cargoOutputs.join("\n"),
          workspaceRoot: effectiveRoot,
          ...(scopedFiles !== undefined ? { scopedFiles } : {}),
        });
        return buildParsedGate({
          source: "cargo",
          exitCode: worstExitCode,
          durationMs,
          parsed,
          useScopedDiagnostics,
          logTail: extractLogTail(stdoutLogs.join("\n"), stderrLogs.join("\n")),
          fallbackFile,
        });
      });

      const checklistCommand = storedItem?.verifyCmd ?? options?.checklistVerifyCmd;
      const verifyCmd = input.verifyCmd ?? checklistCommand;
      const skipChecklistCommand =
        isPartialRun && input.verifyCmd === undefined && checklistCommand !== undefined;
      const normalizedVerifyCmd = skipChecklistCommand
        ? {
            kind: "skip" as const,
            reason:
              "Path-scoped verification skipped the linked checklist command. Supply verifyCmd to include it.",
          }
        : verifyCmd !== undefined
          ? normalizeVerifyCmdForShell(verifyCmd)
          : undefined;

      const runVerifyCmdStage = (command: string) =>
        Effect.fn("runVerifyCmdStage")(function* (
          stageStartMs: number,
        ): Effect.fn.Return<ParallelStageOutcome, ReviewVerificationError> {
          const isWin32 = platform === "win32";
          let verifyCmdEnv = sanitizedEnv;
          if (isWin32) {
            let current = effectiveRoot;
            while (current.length > 0) {
              const binDir = path.join(current, "node_modules", ".bin");
              if (
                !binDir.includes(";") &&
                (yield* fileSystem
                  .exists(path.join(binDir, "vp.cmd"))
                  .pipe(Effect.orElseSucceed(() => false)))
              ) {
                verifyCmdEnv = prependWindowsPathEntry(sanitizedEnv, binDir);
                break;
              }
              const parent = path.dirname(current);
              if (parent === current || !(yield* isAllowedWorkspacePath(parent))) break;
              current = parent;
            }
          }
          const shellStep = isWin32
            ? usesWindowsCmdChainShell(command)
              ? yield* runSpawnedStep({
                  source: "verify_cmd",
                  command: `chcp 65001 >nul 2>nul & ${command}`,
                  args: [],
                  cwd: effectiveRoot,
                  env: verifyCmdEnv,
                  verbatimWindowsShell: true,
                })
              : yield* runSpawnedStep({
                  source: "verify_cmd",
                  command: "powershell.exe",
                  args: [
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    `${WINDOWS_POWERSHELL_UTF8_PREFIX}${command}`,
                  ],
                  cwd: effectiveRoot,
                  env: verifyCmdEnv,
                })
            : yield* runSpawnedStep({
                source: "verify_cmd",
                command: "/bin/sh",
                args: ["-c", command],
                cwd: effectiveRoot,
                env: sanitizedEnv,
              });
          const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - stageStartMs);
          const logTail = extractLogTail(shellStep.stdoutText, shellStep.stderrText);
          if (shellStep.exitCode === 0) {
            return {
              check: {
                source: "verify_cmd",
                status: "passed",
                exitCode: 0,
                durationMs,
                errorCount: 0,
                warningCount: 0,
                ...(logTail !== undefined ? { logTail } : {}),
              },
              diagnostics: [],
              stepTruncated: false,
            };
          }
          const message = summarizeCommandFailure("verify_cmd", shellStep.exitCode, logTail);
          return {
            check: {
              source: "verify_cmd",
              status: "failed",
              exitCode: shellStep.exitCode,
              durationMs,
              errorCount: 1,
              warningCount: 0,
              ...(logTail !== undefined ? { logTail } : {}),
            },
            diagnostics: [syntheticFailureDiagnostic("verify_cmd", fallbackFile, message)],
            stepTruncated: false,
          };
        });

      const parallelStages: Array<Effect.Effect<ParallelStageOutcome, ReviewVerificationError>> = [
        runParallelStage("typecheck", runTypecheckStage),
        runParallelStage("lint", runLintStage),
        runParallelStage("test", runTestStage),
      ];
      if (cargoDirs.length > 0) {
        parallelStages.push(runParallelStage("cargo", runCargoStage));
      }
      if (normalizedVerifyCmd?.kind === "skip") {
        parallelStageResults.set("verify_cmd", {
          check: {
            source: "verify_cmd",
            status: "skipped",
            exitCode: null,
            durationMs: 0,
            errorCount: 0,
            warningCount: 0,
            logTail: normalizedVerifyCmd.reason,
          },
          diagnostics: [],
          stepTruncated: false,
        });
      } else if (normalizedVerifyCmd?.kind === "run") {
        parallelStages.push(
          runParallelStage("verify_cmd", runVerifyCmdStage(normalizedVerifyCmd.command)),
        );
      }

      // Nonzero exits are check results. Execution errors must interrupt stuck siblings.
      // cargo and verify_cmd run outside verifyConcurrencyGate so they do not wait on host lanes.
      yield* Effect.all(parallelStages, {
        concurrency: parallelStages.length,
        discard: true,
      });
      mergeParallelStageResults();

      const forbiddenViolations = yield* scanDiffEvidence({
        ...diffWorkspace,
        ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
        scopedPaths: linkedItem === undefined ? explicitPaths : undefined,
        unchanged,
        linkedItem,
      });
      const scopedChecksStatus = completedChecks.some((check) => check.status === "failed")
        ? ("failed" as const)
        : completedChecks.some((check) => check.status === "passed")
          ? ("passed" as const)
          : undefined;
      if (forbiddenViolations.length > 0) {
        appendDiagnostics(forbiddenViolations.map(toForbiddenDiffDiagnostic), false);
        const lintCheckIndex = completedChecks.findIndex((check) => check.source === "lint");
        if (lintCheckIndex >= 0) {
          const existingLint = completedChecks[lintCheckIndex]!;
          completedChecks[lintCheckIndex] = {
            ...existingLint,
            status: "failed",
            exitCode:
              existingLint.exitCode === null || existingLint.exitCode === 0
                ? 1
                : existingLint.exitCode,
            errorCount: existingLint.errorCount + forbiddenViolations.length,
            logTail: diffFindingLogTail(forbiddenViolations, existingLint.logTail),
          };
        } else {
          completedChecks.push({
            source: "lint",
            status: "failed",
            exitCode: 1,
            durationMs: 0,
            errorCount: forbiddenViolations.length,
            warningCount: 0,
            logTail: diffFindingLogTail(forbiddenViolations),
          });
        }
      }

      const anyFailed = completedChecks.some((check) => check.status === "failed");
      const typecheckFailed = completedChecks.some(
        (check) => check.source === "typecheck" && check.status === "failed",
      );
      const unattributedTypecheckFailure =
        typecheckFailed &&
        firstAttributableTypecheck === undefined &&
        completedChecks.every((check) => check.status !== "failed" || check.source === "typecheck");
      const recordsOutcome = !isPartialRun && !unattributedTypecheckFailure;
      if (!isPartialRun && unattributedTypecheckFailure) {
        const typecheckIndex = completedChecks.findIndex((check) => check.source === "typecheck");
        const typecheckCheck = completedChecks[typecheckIndex]!;
        completedChecks[typecheckIndex] = {
          ...typecheckCheck,
          logTail: appendLogTail(
            typecheckCheck.logTail,
            checklistScope === undefined
              ? "Typecheck failed without a parsed error location, so this run is not recorded as a verification outcome."
              : typecheckOutputTruncated
                ? "Typecheck output exceeded the capture limit before any error in the checklist item's files was parsed, so this run is not a checklist strike or passing evidence."
                : "No parsed typecheck error is in the checklist item's files, so this run is not a checklist strike or passing evidence.",
          ),
        };
      }
      // An unattributed typecheck failure (or its constant log tail) must not key the signature.
      const rootErrorSignature = anyFailed
        ? deriveDiffRootErrorSignature(
            [firstAttributableTypecheck, firstNonTypecheckError].filter(
              (diag) => diag !== undefined,
            ),
            firstAttributableTypecheck === undefined
              ? completedChecks.filter((check) => check.source !== "typecheck")
              : completedChecks,
          )
        : "";
      const activeBeforeSim = checkoutAttempt === undefined || (yield* checkoutAttempt.isActive);
      if (
        activeBeforeSim &&
        !(yield* Ref.get(cancelledRef)) &&
        recordsOutcome &&
        options?.isIndependentReviewer !== true &&
        options?.verifiedRun !== undefined &&
        (anyFailed || completedChecks.length > 0)
      ) {
        const result = anyFailed ? "fail" : "pass";
        const digest = sha256Hex(
          encodeVerifyEvidenceKey({
            cwd: effectiveRoot,
            baseRef: input.baseRef ?? null,
            paths: input.paths ?? [],
            command:
              normalizedVerifyCmd?.kind === "run" ? normalizedVerifyCmd.command : "ec_verify_diff",
          }),
        ).slice(0, 24);
        yield* recordSimRunOutcomeBestEffort(simMemoryOption, options.verifiedRun, {
          source: "verify",
          key: `verify_diff:${result}:${digest}`,
          result,
          summary: anyFailed
            ? rootErrorSignature || "verifyDiff failed"
            : `verifyDiff passed (${completedChecks.length} checks)`,
          at: DateTime.formatIso(yield* DateTime.now),
        });
      }
      if (yield* Ref.get(cancelledRef)) return yield* Effect.interrupt;
      const pendingCheckoutEvidence = yield* Effect.gen(function* () {
        if (
          checkoutAttempt?.revision == null ||
          diffWorkspace.worktreeState !== "available" ||
          effectiveRoot !== checkoutAttempt.revision.root ||
          normalizedVerifyCmd?.kind !== "run" ||
          normalizedVerifyCmd.strippedToolCalls ||
          verifyCmd?.trim() !== checkoutAttempt.command
        )
          return undefined;
        const commandCheck = completedChecks.find(({ source }) => source === "verify_cmd");
        if (commandCheck === undefined) return undefined;
        const before = checkoutAttempt.revision;
        const afterRoot =
          options?.readLeaderCheckoutRoot === undefined
            ? leaderRoot
            : yield* options.readLeaderCheckoutRoot;
        const after =
          afterRoot === before.root
            ? yield* captureCheckoutRevision(git.execute, before.root).pipe(
                Effect.provideService(Path.Path, path),
              )
            : null;
        const postCaptureRoot =
          options?.readLeaderCheckoutRoot === undefined
            ? leaderRoot
            : yield* options.readLeaderCheckoutRoot;
        const outcome = anyFailed ? ("failed" as const) : ("passed" as const);
        const allChecksPassed = completedChecks.every(
          (check) =>
            check.status === "skipped" ||
            (check.status === "passed" && check.exitCode === 0 && check.errorCount === 0),
        );
        const freshness =
          afterRoot !== before.root || postCaptureRoot !== before.root
            ? ("stale" as const)
            : after === null
              ? ("unknown" as const)
              : after.digest !== before.digest ||
                  outcome === "failed" ||
                  !allChecksPassed ||
                  commandCheck.status !== "passed" ||
                  commandCheck.exitCode !== 0
                ? ("stale" as const)
                : ("current" as const);
        const evidence = {
          runId: input.runId,
          root: TrimmedNonEmptyString.make(before.root),
          baseSha: TrimmedNonEmptyString.make(checkoutAttempt.baseSha),
          headSha: TrimmedNonEmptyString.make(before.headSha),
          digest: before.digest,
          recordedAt: DateTime.formatIso(yield* DateTime.now),
          outcome,
          freshness,
        };
        return evidence;
      });
      const completedAt = DateTime.formatIso(yield* DateTime.now);
      const attemptActive = checkoutAttempt === undefined || (yield* checkoutAttempt.isActive);
      const publication = yield* Effect.uninterruptible(
        publishGate.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* Ref.get(runStateRef)) !== "running" || (yield* Ref.get(cancelledRef))) {
              return undefined;
            }
            let evidence = pendingCheckoutEvidence;
            if (
              evidence?.freshness === "current" &&
              options?.readLeaderCheckoutRoot !== undefined
            ) {
              const publishRoot = yield* options.readLeaderCheckoutRoot;
              if (publishRoot !== evidence.root) evidence = { ...evidence, freshness: "stale" };
            }
            const breakerOutcome =
              !recordsOutcome || !attemptActive
                ? undefined
                : yield* recordVerificationProtocolOutcome({
                    protocolContext,
                    ...(checkoutAttempt === undefined
                      ? {}
                      : {
                          checkoutAttemptFence: {
                            ...checkoutAttempt.fence,
                            ...(evidence === undefined ? {} : { evidence }),
                          },
                        }),
                    effectiveRoot,
                    passed: !anyFailed,
                    rootErrorSignature,
                    evidenceKind: "diff_verified",
                    summary: anyFailed
                      ? rootErrorSignature || "verifyDiff failed"
                      : `verifyDiff passed (${completedChecks.length} checks)`,
                    command:
                      normalizedVerifyCmd?.kind === "run"
                        ? normalizedVerifyCmd.command
                        : "ec_verify_diff",
                  });
            const checkoutEvidence =
              !attemptActive || evidence === undefined
                ? undefined
                : recordsOutcome
                  ? breakerOutcome?.checkoutEvidence
                  : yield* checkoutAttempt!.record(evidence);
            yield* Ref.set(runStateRef, "published");
            return { breakerOutcome, checkoutEvidence };
          }),
        ),
      );
      if (publication === undefined) return yield* Effect.interrupt;
      const { breakerOutcome, checkoutEvidence } = publication;
      if (
        anyFailed &&
        breakerOutcome !== undefined &&
        breakerOutcome.circuitBreakerTripped &&
        breakerOutcome.circuitBreakerSummary !== undefined
      ) {
        const breakerDiag = circuitBreakerDiagnostic(
          breakerOutcome.fallbackFile || fallbackFile,
          breakerOutcome.circuitBreakerSummary,
        );
        if (!seenDiagnosticIds.has(breakerDiag.id)) {
          seenDiagnosticIds.add(breakerDiag.id);
          if (collectedDiagnostics.length >= MAX_VERIFY_DIAGNOSTICS) {
            collectedDiagnostics[collectedDiagnostics.length - 1] = breakerDiag;
          } else {
            collectedDiagnostics.unshift(breakerDiag);
          }
        }
        const failedIdx = completedChecks.findIndex((check) => check.status === "failed");
        if (failedIdx >= 0) {
          const failedCheck = completedChecks[failedIdx]!;
          const combinedTail = appendLogTail(
            failedCheck.logTail,
            breakerOutcome.circuitBreakerSummary,
          );
          completedChecks[failedIdx] = {
            ...failedCheck,
            logTail: combinedTail,
          };
        }
      }

      return {
        runId: input.runId,
        cwd: input.cwd,
        status: anyFailed ? ("failed" as const) : ("passed" as const),
        startedAt,
        completedAt,
        checks: completedChecks,
        diagnostics: collectedDiagnostics,
        truncated: diagnosticsTruncated,
        ...(forbiddenViolations.length > 0
          ? {
              ...(scopedChecksStatus !== undefined ? { scopedChecksStatus } : {}),
              scopeFindings: summarizeScopeFindings(forbiddenViolations),
            }
          : {}),
        ...(isPartialRun ? { partial: true } : {}),
        ...(checkoutEvidence === undefined ? {} : { checkoutEvidence }),
      } satisfies ReviewVerifyDiffResult;
    });

    const fiber = yield* Effect.forkDetach(runWorkflow);
    activeRuns.set(input.runId, { fiber, cancelled: cancelledRef, publishGate, runStateRef });

    const exit = yield* Fiber.await(fiber).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          const cancelling = yield* beginVerificationCancellation({
            fiber,
            cancelled: cancelledRef,
            publishGate,
            runStateRef,
          });
          if (cancelling) {
            yield* Fiber.interrupt(fiber);
            yield* cancelAttempt.pipe(Effect.ignore);
          }
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (activeRuns.get(input.runId)?.fiber === fiber) {
            activeRuns.delete(input.runId);
          }
        }),
      ),
    );

    const wasCancelled = yield* Ref.get(cancelledRef);
    if (Exit.isSuccess(exit) && !wasCancelled) return exit.value;

    if (wasCancelled || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))) {
      yield* cancelAttempt;
      const nowMs = yield* Clock.currentTimeMillis;
      mergeParallelStageResults(nowMs);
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

    if (Exit.isSuccess(exit)) return exit.value;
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
    const cancelled = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const cancelling = yield* beginVerificationCancellation(active);
        if (activeRuns.get(input.runId) === active) activeRuns.delete(input.runId);
        if (cancelling) yield* Fiber.interrupt(active.fiber);
        return cancelling;
      }),
    );
    return { runId: input.runId, cancelled };
  });

  const resolveEnclosingWorkspaceRoot = Effect.fn(
    "ReviewVerificationService.resolveEnclosingWorkspaceRoot",
  )(function* (candidateCwd: string): Effect.fn.Return<string | undefined> {
    let current = candidateCwd;
    while (true) {
      const hasWorkspaceManifest = yield* fileSystem
        .exists(path.join(current, "pnpm-workspace.yaml"))
        .pipe(Effect.orElseSucceed(() => false));
      const hasGitMarker =
        hasWorkspaceManifest ||
        (yield* fileSystem
          .exists(path.join(current, ".git"))
          .pipe(Effect.orElseSucceed(() => false)));
      if (hasGitMarker) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  });

  const normalizeScopedFilesForCwd = Effect.fn(
    "ReviewVerificationService.normalizeScopedFilesForCwd",
  )(function* (
    candidateCwd: string,
    inputFiles: ReadonlyArray<string> | undefined,
  ): Effect.fn.Return<ReadonlyArray<string> | undefined> {
    if (inputFiles === undefined || inputFiles.length === 0) return inputFiles;
    const enclosingRoot = yield* resolveEnclosingWorkspaceRoot(candidateCwd);
    if (enclosingRoot === undefined) return inputFiles;
    const relCwd = toWorkspaceRelativePosixPath(enclosingRoot, candidateCwd);
    if (relCwd === undefined || relCwd.length === 0) return inputFiles;
    const prefix = `${relCwd}/`;

    const normalized: Array<string> = [];
    for (const file of inputFiles) {
      if (path.isAbsolute(file)) {
        normalized.push(file);
        continue;
      }
      const posixFile = file.replace(/\\/g, "/").replace(/^\.\//, "");
      if (posixFile.startsWith(prefix)) {
        const directExists = yield* fileSystem
          .exists(path.resolve(candidateCwd, file))
          .pipe(Effect.orElseSucceed(() => false));
        const stripped = posixFile.slice(prefix.length);
        if (!directExists && stripped.length > 0) {
          normalized.push(stripped);
          continue;
        }
      }
      normalized.push(file);
    }
    return normalized;
  });

  const resolveScopedTypecheckCommands = Effect.fn(
    "ReviewVerificationService.resolveScopedTypecheckCommands",
  )(function* (
    candidateCwd: string,
    files: ReadonlyArray<string> | undefined,
  ): Effect.fn.Return<{
    readonly commands: ReadonlyArray<ScopedVerifyCommandSpec>;
    readonly manifestAbsent: boolean;
  }> {
    if (files !== undefined && files.length > 0) {
      const directDirs = resolveDirectTypecheckDirs(candidateCwd, files);
      if (directDirs.length === 0) {
        return { commands: [], manifestAbsent: false };
      }
      const commands = yield* resolveTypecheckCommands(candidateCwd, directDirs, []);
      return { commands, manifestAbsent: commands.length === 0 };
    }
    const spec = yield* resolveDirectoryTypecheckSpec(candidateCwd);
    if (spec !== undefined) {
      return { commands: [spec], manifestAbsent: false };
    }
    const hasManifest = yield* hasNodePackageManifest(candidateCwd, candidateCwd, false);
    return hasManifest
      ? {
          commands: [{ stepCwd: candidateCwd, command: "vp", args: ["run", "typecheck"] }],
          manifestAbsent: false,
        }
      : { commands: [], manifestAbsent: true };
  });

  const verify: ReviewVerificationService["Service"]["verify"] = Effect.fn(
    "ReviewVerificationService.verify",
  )(function* (input, options) {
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

    const files = yield* normalizeScopedFilesForCwd(candidateCwd, validatedFiles.files);
    const fallbackFile = files?.[0] ?? "";
    const maxBytes = input.maxBytes ?? DEFAULT_SCOPED_VERIFY_MAX_BYTES;
    const startMs = yield* Clock.currentTimeMillis;

    for (const [key, snapshot] of verifyPageSnapshots) {
      if (snapshot.expiresAtMs <= startMs) verifyPageSnapshots.delete(key);
    }
    const snapshotKey = sha256Hex(
      encodeVerifyEvidenceKey({
        callerThreadId: options?.callerThreadId ?? null,
        teamThreadId: options?.teamScope?.teamThreadId ?? options?.teamThreadId ?? null,
        checklistItemId: options?.checklistItemId ?? null,
        isIndependentReviewer: options?.isIndependentReviewer === true,
        mode: input.mode,
        cwd: candidateCwd,
        files: files ?? null,
        testName: input.testName ?? null,
        maxBytes,
      }),
    );
    const servePage = (snapshot: VerifyPageSnapshot, offset: number): ScopedVerifyResult => {
      const page = paginateAndCapScopedVerifyResult({ ...snapshot.result, offset, maxBytes });
      const nextOffset = offset + page.failures.length;
      if (nextOffset < snapshot.result.allFailures.length) snapshot.issuedOffsets.add(nextOffset);
      return page;
    };
    if (parsedCursor.offset > 0) {
      const snapshot = verifyPageSnapshots.get(snapshotKey);
      if (snapshot === undefined || !snapshot.issuedOffsets.has(parsedCursor.offset)) {
        return yield* new ReviewVerificationError({
          operation: "ReviewVerificationService.verify.invalidInput",
          detail: `Cursor "${input.cursor}" was not issued by a recent ec_verify run with the same caller and arguments, or it expired. Rerun ec_verify without cursor to start a new counted verification run.`,
        });
      }
      return servePage(snapshot, parsedCursor.offset);
    }

    const hostEnv = yield* HostProcess.Environment;
    const sanitizedEnv = buildSanitizedVerificationEnv(hostEnv);

    const protocolContext = yield* resolveChecklistProtocolContext(options, undefined, undefined);
    const linkedItem = protocolContext.linkedItem;
    const diffWorkspace =
      linkedItem === undefined
        ? undefined
        : yield* loadDiffWorkspace(candidateCwd, undefined, linkedItem);
    const evidenceKind: VerificationEvidence["kind"] =
      input.mode === "test"
        ? "test"
        : input.mode === "typecheck"
          ? "typecheck"
          : input.mode === "lint"
            ? "lint"
            : "diff_verified";

    const finalizeScopedVerify = Effect.fn("ReviewVerificationService.finalizeScopedVerify")(
      function* (params: {
        readonly passed: boolean;
        readonly failedSolelyOutOfScope?: boolean | undefined;
        readonly exitCode: number;
        readonly durationMs: number;
        readonly command: string;
        readonly counts: ScopedVerifyCounts;
        readonly allFailures: ReadonlyArray<ScopedVerifyFailure>;
        readonly rawOutputTruncated?: boolean;
        readonly vpUnavailable?: boolean;
        readonly skipProtocolOutcome?: boolean;
        // When set, only these failures (plus forbidden findings) key the strike signature.
        readonly attributableFailures?: ReadonlyArray<ScopedVerifyFailure>;
      }) {
        let passed = params.passed;
        let exitCode = params.exitCode;
        let counts = params.counts;
        const allFailures: Array<ScopedVerifyFailure> = [...params.allFailures];
        const effectiveRoot = diffWorkspace?.effectiveRoot ?? candidateCwd;
        const forbiddenFailures: Array<ScopedVerifyFailure> = [];
        let scopeFindings: VerificationScopeFindings | undefined;

        if (diffWorkspace !== undefined) {
          const forbiddenViolations = yield* scanDiffEvidence({ ...diffWorkspace, linkedItem });
          if (forbiddenViolations.length > 0) {
            scopeFindings = summarizeScopeFindings(forbiddenViolations);
            for (const violation of forbiddenViolations) {
              forbiddenFailures.push(toForbiddenDiffScopedFailure(violation));
            }
            allFailures.push(...forbiddenFailures);
            counts = {
              ...counts,
              errors: counts.errors + forbiddenViolations.length,
            };
            passed = false;
            exitCode = exitCode === 0 ? 1 : exitCode;
          }
        }

        // Preserve overall exit failure on unrelated package errors without tripping item rollback.
        const protocolPassed =
          passed || (params.failedSolelyOutOfScope === true && forbiddenFailures.length === 0);
        // A run that executed no tests is neither a pass receipt nor a strike by itself,
        // but forbidden diff violations found alongside it are still recorded on their own.
        const nonEvidenceRun = params.skipProtocolOutcome === true;
        if (
          !(params.vpUnavailable === true && protocolPassed) &&
          (!nonEvidenceRun || forbiddenFailures.length > 0)
        ) {
          const rootErrorSignature = !protocolPassed
            ? deriveScopedRootErrorSignature(
                nonEvidenceRun
                  ? forbiddenFailures
                  : params.attributableFailures !== undefined
                    ? [...params.attributableFailures, ...forbiddenFailures]
                    : allFailures,
                params.command,
                exitCode,
              )
            : "";
          const summary =
            protocolPassed && !passed
              ? `${input.mode} verify passed on target files (0 target errors; ${counts.unrelatedErrors ?? 0} unrelated errors)`
              : !protocolPassed
                ? rootErrorSignature || `${input.mode} verify failed`
                : `${input.mode} verify passed`;
          const breakerOutcome = yield* recordVerificationProtocolOutcome({
            protocolContext,
            effectiveRoot,
            passed: protocolPassed,
            rootErrorSignature,
            evidenceKind,
            summary,
            command: params.command || `ec_verify:${input.mode}`,
          });
          if (options?.isIndependentReviewer !== true && options?.verifiedRun !== undefined) {
            const result = protocolPassed ? "pass" : "fail";
            const digest = sha256Hex(
              encodeVerifyEvidenceKey({
                cwd: candidateCwd,
                files: files ?? [],
                testName: input.testName ?? null,
                command: params.command,
              }),
            ).slice(0, 24);
            yield* recordSimRunOutcomeBestEffort(simMemoryOption, options.verifiedRun, {
              source: "verify",
              key: `verify:${input.mode}:${result}:${digest}`,
              result,
              summary,
              at: DateTime.formatIso(yield* DateTime.now),
            });
          }
          if (
            !protocolPassed &&
            breakerOutcome !== undefined &&
            breakerOutcome.circuitBreakerTripped &&
            breakerOutcome.circuitBreakerSummary !== undefined
          ) {
            const skipped = breakerOutcome.rollbackSkippedEntries;
            allFailures.unshift({
              file: breakerOutcome.fallbackFile || fallbackFile,
              code: "circuit_breaker_tripped",
              message:
                skipped.length > 0
                  ? `${breakerOutcome.circuitBreakerSummary}\nRollback skipped glob or whole-workspace checklist entries; restore their files manually with git checkout: ${skipped.join(", ").slice(0, 500)}`
                  : breakerOutcome.circuitBreakerSummary,
            });
          }
        }

        const snapshot: VerifyPageSnapshot = {
          expiresAtMs: startMs + VERIFY_PAGE_SNAPSHOT_TTL_MS,
          issuedOffsets: new Set(),
          result: {
            passed,
            exitCode,
            durationMs: params.durationMs,
            command: params.command,
            counts,
            allFailures,
            ...(params.rawOutputTruncated !== undefined
              ? { rawOutputTruncated: params.rawOutputTruncated }
              : {}),
            ...(scopeFindings !== undefined
              ? {
                  commandOutcome: {
                    passed: params.passed,
                    exitCode: params.exitCode,
                    counts: params.counts,
                  },
                  scopeFindings,
                }
              : {}),
          },
        };
        const page = servePage(snapshot, 0);
        verifyPageSnapshots.delete(snapshotKey);
        if (snapshot.issuedOffsets.size > 0) {
          if (verifyPageSnapshots.size >= VERIFY_PAGE_SNAPSHOT_LIMIT) {
            const oldest = verifyPageSnapshots.keys().next();
            if (oldest.done !== true) verifyPageSnapshots.delete(oldest.value);
          }
          verifyPageSnapshots.set(snapshotKey, snapshot);
        }
        return page;
      },
    );

    const finishSkippedVpVerify = Effect.fn("ReviewVerificationService.finishSkippedVpVerify")(
      function* (command: string, includeTargetCounts = false) {
        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
        return yield* finalizeScopedVerify({
          passed: true,
          exitCode: 0,
          durationMs,
          command,
          counts: {
            total: 0,
            passed: 0,
            failed: 0,
            skipped: 1,
            errors: 0,
            warnings: 0,
            ...(includeTargetCounts && files !== undefined
              ? { targetFileErrors: 0, unrelatedErrors: 0 }
              : {}),
          },
          allFailures: [],
          vpUnavailable: true,
        });
      },
    );

    const hasTestTarget = input.testName !== undefined || (files !== undefined && files.length > 0);
    const describeTestTarget = () => {
      const target = [
        ...(input.testName !== undefined ? [`-t ${JSON.stringify(input.testName)}`] : []),
        ...(files !== undefined && files.length > 0 ? [`files ${files.join(", ")}`] : []),
      ];
      return target.length > 0 ? ` for ${target.join(" and ")}` : "";
    };

    const verifyPlatform = yield* HostProcess.Platform;
    const verifyCacheRoot = (yield* resolveEnclosingWorkspaceRoot(candidateCwd)) ?? candidateCwd;
    const verifyCacheKeys = scopedVerifyCacheKeys(input.mode, verifyCacheRoot, verifyPlatform);

    if (input.mode === "test") {
      const args: Array<string> = ["test", "run"];
      if (input.testName !== undefined) {
        args.push("-t", input.testName);
      }
      if (files !== undefined) {
        args.push(...files);
      }
      const spec: ScopedVerifyCommandSpec = { stepCwd: candidateCwd, command: "vp", args };
      const outcome = yield* withVerifyExecutionSlot(
        verifyCacheKeys,
        runVpStepOrSkip({
          source: "test",
          args: spec.args,
          cwd: spec.stepCwd,
          workspaceRoot: candidateCwd,
          env: sanitizedEnv,
          requirePackageManifest: false,
        }),
      );
      if (outcome.kind === "skipped") {
        const skippedCommand = formatScopedVerifyCommand([spec], candidateCwd);
        if (!hasTestTarget) return yield* finishSkippedVpVerify(skippedCommand);
        // An explicit target asked for specific tests; a missing runner must not read as a pass.
        return yield* finalizeScopedVerify({
          passed: false,
          exitCode: 127,
          durationMs: Math.max(0, (yield* Clock.currentTimeMillis) - startMs),
          command: skippedCommand,
          counts: { total: 0, passed: 0, failed: 0, skipped: 0, errors: 1, warnings: 0 },
          allFailures: [
            {
              file: fallbackFile,
              code: "vp_unavailable",
              message: `The vp test runner is unavailable in this checkout, so no targeted tests ran${describeTestTarget()}. Install dependencies (vp i, or node_modules/.bin/vp.cmd on Windows) and rerun. This run is not passing verification evidence.`,
            },
          ],
          skipProtocolOutcome: true,
        });
      }
      const step = outcome.step;
      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
      const parsed = parseScopedVitestOutput({
        stdout: step.stdoutText,
        stderr: step.stderrText,
        exitCode: step.exitCode,
        workspaceRoot: candidateCwd,
        fallbackFile,
        outputTruncated: step.outputTruncated,
      });
      const command = formatScopedVerifyCommand([spec], candidateCwd);
      const passed =
        step.exitCode === 0 && parsed.counts.errors === 0 && parsed.counts.failed === 0;
      const evidence = parsed.evidence;
      if (passed && evidence.kind === "inconclusive") {
        const reason =
          evidence.reason === "truncated"
            ? "its output exceeded the capture limit, so the trailing Vitest summary was not captured"
            : "its output had no recognizable Vitest summary (default, verbose, or dot reporter footer, or JSON reporter)";
        const advice =
          evidence.reason === "truncated"
            ? "Narrow the run with fewer files or a -t filter"
            : "Rerun with a reporter that prints the Vitest summary";
        return yield* finalizeScopedVerify({
          passed: true,
          exitCode: step.exitCode,
          durationMs,
          command,
          counts: { ...parsed.counts, warnings: parsed.counts.warnings + 1 },
          allFailures: [
            {
              file: fallbackFile,
              code: "test_evidence_inconclusive",
              message: `Test execution is unconfirmed${describeTestTarget()}: the runner exited 0, but ${reason}. ${advice}. This run is neither a failure nor passing verification evidence.`,
            },
          ],
          rawOutputTruncated: step.outputTruncated,
          skipProtocolOutcome: true,
        });
      }
      // Vitest exits 0 when filters skip or match no tests; that run proves nothing.
      const zeroExecution =
        passed &&
        (evidence.kind === "no_test_files" ||
          (evidence.kind === "summary" && evidence.executed === 0))
          ? evidence
          : undefined;
      if (zeroExecution !== undefined) {
        const reason =
          zeroExecution.kind === "summary" && zeroExecution.total > 0
            ? `all ${zeroExecution.total} collected tests were skipped`
            : "Vitest collected 0 tests";
        return yield* finalizeScopedVerify({
          passed: false,
          exitCode: step.exitCode,
          durationMs,
          command,
          counts: { ...parsed.counts, errors: parsed.counts.errors + 1 },
          allFailures: [
            {
              file: fallbackFile,
              code: "no_tests_executed",
              message: `No tests executed: ${reason}${describeTestTarget()}. Check the test name (Vitest matches -t as a regex against the full "describe > test" name) or the file paths, then rerun. This run is not passing verification evidence.`,
            },
          ],
          rawOutputTruncated: step.outputTruncated,
          skipProtocolOutcome: true,
        });
      }
      return yield* finalizeScopedVerify({
        passed,
        exitCode: step.exitCode,
        durationMs,
        command,
        counts: parsed.counts,
        allFailures: parsed.failures,
        rawOutputTruncated: step.outputTruncated,
      });
    }

    if (input.mode === "typecheck") {
      const resolved = yield* resolveScopedTypecheckCommands(candidateCwd, files);
      if (resolved.manifestAbsent) {
        return yield* finishSkippedVpVerify("", true);
      }
      // Inert explicit files select no command; that run still has to cover the checklist item.
      const commands = resolved.commands;
      const rewrittenChunks: Array<string> = [];
      const stdoutLogs: Array<string> = [];
      const stderrLogs: Array<string> = [];
      const executedStepCwds: Array<string> = [];
      let worstExitCode = 0;
      let rawOutputTruncated = false;
      let unexplainedStepFailure = false;

      if (commands.length > 0) {
        yield* withVerifyExecutionSlot(
          verifyCacheKeys,
          Effect.gen(function* () {
            for (const spec of commands) {
              const outcome =
                spec.command === "vp"
                  ? yield* runVpStepOrSkip({
                      source: "typecheck",
                      args: spec.args,
                      cwd: spec.stepCwd,
                      workspaceRoot: candidateCwd,
                      env: sanitizedEnv,
                      requirePackageManifest: false,
                    })
                  : yield* runSpawnedStep({
                      source: "typecheck",
                      command: spec.command,
                      args: spec.args,
                      cwd: spec.stepCwd,
                      env: sanitizedEnv,
                    }).pipe(Effect.map((step) => ({ kind: "executed" as const, step })));
              if (outcome.kind === "skipped") continue;
              executedStepCwds.push(spec.stepCwd);
              const step = outcome.step;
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
              const rewritten = rewriteTypeScriptSubdirPaths(
                path,
                candidateCwd,
                spec.stepCwd,
                combined,
              );
              if (isUnexplainedTypecheckStep(step.exitCode, rewritten, candidateCwd)) {
                unexplainedStepFailure = true;
              }
              rewrittenChunks.push(rewritten);
            }
          }),
        );
      }

      if (commands.length > 0 && executedStepCwds.length === 0) {
        return yield* finishSkippedVpVerify(
          formatScopedVerifyCommand(commands, candidateCwd),
          true,
        );
      }

      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
      const parsed = parseScopedTypecheckOutput({
        output: rewrittenChunks.join("\n"),
        stdout: stripTypeScriptSuggestionLines(stdoutLogs.join("\n")),
        stderr: stripTypeScriptSuggestionLines(stderrLogs.join("\n")),
        exitCode: worstExitCode,
        workspaceRoot: candidateCwd,
        fallbackFile,
        scopedFiles: files,
      });
      const passed =
        worstExitCode === 0 && parsed.counts.errors === 0 && parsed.counts.failed === 0;
      // A strike needs a parsed error in the checklist item's files. Without an item scope the
      // explicit target files, or else every parsed error, stand in for it.
      const checklistScope =
        linkedItem?.files !== undefined && linkedItem.files.length > 0
          ? linkedItem.files
          : undefined;
      const scopeRoot =
        diffWorkspace?.worktreeState === "available"
          ? diffWorkspace.effectiveRoot
          : ((yield* resolveEnclosingWorkspaceRoot(candidateCwd)) ?? candidateCwd);
      const platform = yield* HostProcess.Platform;
      const inChecklistScope = (file: string) =>
        checklistScope !== undefined &&
        isChangedFileInChecklistScope(
          path.resolve(candidateCwd, file),
          checklistScope,
          scopeRoot,
          platform,
        );
      // Explicit files elsewhere compile some other package, which proves nothing about the item,
      // and every package owning the item's TypeScript must have been checked.
      const coversChecklist =
        checklistScope === undefined
          ? executedStepCwds.length > 0
          : (yield* typecheckCoversChecklist(
              scopeRoot,
              checklistScope,
              executedStepCwds,
              platform,
            )) &&
            (files === undefined ||
              files.some(
                (file) =>
                  inChecklistScope(file) ||
                  checklistScope.some((entry) =>
                    isChangedFileInChecklistScope(
                      path.resolve(scopeRoot, entry),
                      [path.resolve(candidateCwd, file)],
                      scopeRoot,
                      platform,
                    ),
                  ),
              ));
      // Only `error` diagnostics attribute a failure; a warning on a crashed run does not.
      const { target: targetErrors, unrelated: unrelatedErrors } = parsed.errorFailures;
      const attributableFailures = passed
        ? []
        : (checklistScope !== undefined
            ? [...targetErrors, ...unrelatedErrors]
            : targetErrors
          ).filter(
            (failure) =>
              hasDiagnosticLocation(failure) &&
              (checklistScope === undefined || inChecklistScope(failure.file)),
          );
      const unattributed = !passed && attributableFailures.length === 0;
      const failedSolelyOutOfScope =
        unattributed &&
        coversChecklist &&
        !rawOutputTruncated &&
        !unexplainedStepFailure &&
        files !== undefined &&
        files.length > 0 &&
        targetErrors.length === 0 &&
        unrelatedErrors.length > 0;
      // Unrelated, cut-off, or off-target output is neither a strike nor a pass receipt.
      const inconclusive =
        (unattributed && !failedSolelyOutOfScope) || (passed && !coversChecklist);
      const unattributedNote: ReadonlyArray<ScopedVerifyFailure> =
        inconclusive && linkedItem !== undefined
          ? [
              {
                file: fallbackFile || (checklistScope?.[0] ?? ""),
                code: "typecheck_unattributed",
                message: `${
                  !coversChecklist
                    ? "The typecheck commands that ran do not cover every package that owns the checklist item's files, or the requested files are outside them"
                    : rawOutputTruncated
                      ? "Typecheck output exceeded the capture limit before any error in the checklist item's files was parsed"
                      : unexplainedStepFailure
                        ? "A typecheck command exited nonzero without a parsed error in its own output"
                        : "No parsed typecheck error is in the checklist item's files"
                }, so this run is neither a checklist strike nor passing verification evidence.`,
              },
            ]
          : [];
      return yield* finalizeScopedVerify({
        passed,
        failedSolelyOutOfScope,
        exitCode: worstExitCode,
        durationMs,
        command: formatScopedVerifyCommand(commands, candidateCwd),
        counts: {
          ...parsed.counts,
          total: parsed.counts.total + unattributedNote.length,
          warnings: parsed.counts.warnings + unattributedNote.length,
        },
        allFailures: [...parsed.failures, ...unattributedNote],
        rawOutputTruncated,
        skipProtocolOutcome: inconclusive,
        attributableFailures,
      });
    }

    if (input.mode === "lint") {
      const args: Array<string> = ["lint", "--format", "json"];
      if (files !== undefined) {
        args.push(...files);
      }
      const spec: ScopedVerifyCommandSpec = { stepCwd: candidateCwd, command: "vp", args };
      const outcome = yield* withVerifyExecutionSlot(
        verifyCacheKeys,
        runVpStepOrSkip({
          source: "lint",
          args: spec.args,
          cwd: spec.stepCwd,
          workspaceRoot: candidateCwd,
          env: sanitizedEnv,
          requirePackageManifest: false,
        }),
      );
      if (outcome.kind === "skipped") {
        return yield* finishSkippedVpVerify(formatScopedVerifyCommand([spec], candidateCwd));
      }
      const step = outcome.step;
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
      return yield* finalizeScopedVerify({
        passed,
        exitCode: step.exitCode,
        durationMs,
        command: formatScopedVerifyCommand([spec], candidateCwd),
        counts: parsed.counts,
        allFailures: parsed.failures,
        rawOutputTruncated: step.outputTruncated,
      });
    }

    const spec: ScopedVerifyCommandSpec = {
      stepCwd: candidateCwd,
      command: "vp",
      args: ["run", "check:changed"],
    };
    const outcome = yield* withVerifyExecutionSlot(
      verifyCacheKeys,
      runVpStepOrSkip({
        source: "verify_cmd",
        args: spec.args,
        cwd: spec.stepCwd,
        workspaceRoot: candidateCwd,
        env: sanitizedEnv,
        requirePackageManifest: false,
      }),
    );
    if (outcome.kind === "skipped") {
      return yield* finishSkippedVpVerify(formatScopedVerifyCommand([spec], candidateCwd));
    }
    const step = outcome.step;
    const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);
    const parsed = parseScopedCheckChangedOutput({
      stdoutText: step.stdoutText,
      stderrText: step.stderrText,
      exitCode: step.exitCode,
      workspaceRoot: candidateCwd,
      fallbackFile,
    });
    const passed = step.exitCode === 0 && parsed.counts.errors === 0 && parsed.counts.failed === 0;
    return yield* finalizeScopedVerify({
      passed,
      exitCode: step.exitCode,
      durationMs,
      command: formatScopedVerifyCommand([spec], candidateCwd),
      counts: parsed.counts,
      allFailures: parsed.failures,
      rawOutputTruncated: step.outputTruncated,
    });
  });

  return ReviewVerificationService.of({
    verifyDiff,
    cancelVerifyDiff,
    verify,
    readCandidateEvidence: Effect.fn("ReviewVerificationService.readCandidateEvidence")(
      (input: CandidateEvidenceInput, binding: CandidateBinding) =>
        readCandidateEvidence(input, binding, defaultCandidateBackend),
    ),
  });
});

export const layer = Layer.effect(ReviewVerificationService, make);
