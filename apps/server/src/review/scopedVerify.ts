import type {
  ScopedVerifyCommandOutcome,
  ScopedVerifyCounts,
  ScopedVerifyFailure,
  ScopedVerifyMode,
  ScopedVerifyResult,
  VerificationScopeFindings,
} from "@egresscode/contracts";
import { normalizeUtf8ProcessOutput } from "@egresscode/shared/shell";

import { normalizeScopedReviewPaths } from "../vcs/GitVcsDriver.ts";
import {
  normalizeDiagnosticFilePath,
  parseOxlintVerifyDiagnostics,
  parseTypeScriptVerifyDiagnostics,
  toWorkspaceRelativePosixPath,
  type VerifyDiagnostic,
} from "./verificationDiagnostics.ts";
import {
  fitJsonPrefix,
  jsonUtf8Bytes,
  prefixByCodeUnits,
  suffixByCodeUnits,
} from "./verificationOutput.ts";

export const DEFAULT_SCOPED_VERIFY_MAX_BYTES = 32_768;

const MAX_COMMAND_DISPLAY_CHARS = 512;
const MAX_FALLBACK_FAILURE_CHARS = 4_000;
const ANSI_ESCAPE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;:?]*[ -/]*[@-~]|\u001b[()][0-9AB]/g;

export interface ScopedVerifyCommandSpec {
  readonly stepCwd: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export interface ParsedScopedVerifyOutput {
  readonly counts: ScopedVerifyCounts;
  readonly failures: ReadonlyArray<ScopedVerifyFailure>;
}

export interface ParsedScopedTypecheckOutput extends ParsedScopedVerifyOutput {
  // Only failures backed by an `error` diagnostic, split by the target files. Warnings promoted
  // for a failed exit and captured output tails never attribute a failure to a file.
  readonly errorFailures: {
    readonly target: ReadonlyArray<ScopedVerifyFailure>;
    readonly unrelated: ReadonlyArray<ScopedVerifyFailure>;
  };
}

const stripAnsi = (value: string): string => value.replace(ANSI_ESCAPE, "");

const splitCleanLines = (output: Uint8Array | string): ReadonlyArray<string> =>
  stripAnsi(normalizeUtf8ProcessOutput(output)).split(/\r?\n/);

const verbatimFailureTail = (stdout: string, stderr: string): string => {
  const combined = [stderr.trim(), stdout.trim()].filter((part) => part.length > 0).join("\n");
  const stripped = stripAnsi(combined).trim();
  return suffixByCodeUnits(stripped, MAX_FALLBACK_FAILURE_CHARS);
};

export function validateScopedVerifyFiles(
  files: ReadonlyArray<string> | undefined,
):
  | { readonly ok: true; readonly files: ReadonlyArray<string> | undefined }
  | { readonly ok: false; readonly message: string } {
  if (files === undefined || files.length === 0) {
    return { ok: true, files: undefined };
  }
  for (const rawFile of files) {
    const trimmed = rawFile.trim();
    if (trimmed.startsWith("-")) {
      return {
        ok: false,
        message: `Invalid verification file "${rawFile}": paths must not start with "-".`,
      };
    }
  }
  const normalized = normalizeScopedReviewPaths(files);
  if (!normalized.ok) {
    return {
      ok: false,
      message: `Invalid verification file "${normalized.invalidPath}": ${normalized.reason}`,
    };
  }
  return { ok: true, files: normalized.paths };
}

export function validateScopedTestName(
  mode: ScopedVerifyMode,
  testName: string | undefined,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  if (testName === undefined) return { ok: true };
  if (mode !== "test") {
    return {
      ok: false,
      message: `testName is only supported for mode "test" (received mode "${mode}").`,
    };
  }
  if (/[\0\r\n]/.test(testName)) {
    return {
      ok: false,
      message: "testName must not contain NUL or newline characters.",
    };
  }
  return { ok: true };
}

export function parseScopedVerifyCursor(
  cursor: string | undefined,
):
  | { readonly ok: true; readonly offset: number }
  | { readonly ok: false; readonly message: string } {
  if (cursor === undefined) return { ok: true, offset: 0 };
  if (!/^(?:0|[1-9]\d*)$/.test(cursor)) {
    return {
      ok: false,
      message: `Invalid pagination cursor "${cursor}". Expected a non-negative integer.`,
    };
  }
  const parsed = Number(cursor);
  if (!Number.isSafeInteger(parsed)) {
    return {
      ok: false,
      message: `Invalid pagination cursor "${cursor}". Cursor exceeds safe integer bounds.`,
    };
  }
  return { ok: true, offset: parsed };
}

const formatArg = (arg: string): string => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg);

export function formatScopedVerifyCommand(
  commands: ReadonlyArray<ScopedVerifyCommandSpec>,
  baseCwd: string,
): string {
  const rendered = commands
    .map((spec) => {
      const cmdLine = [spec.command, ...spec.args.map(formatArg)].join(" ");
      if (spec.stepCwd === baseCwd) return cmdLine;
      const rel = normalizeDiagnosticFilePath(baseCwd, spec.stepCwd);
      return rel.length > 0 ? `[${rel}] ${cmdLine}` : cmdLine;
    })
    .join(" && ");
  if (rendered.length <= MAX_COMMAND_DISPLAY_CHARS) return rendered;
  return `${prefixByCodeUnits(rendered, MAX_COMMAND_DISPLAY_CHARS - 3)}...`;
}

const diagnosticToFailure = (diag: VerifyDiagnostic): ScopedVerifyFailure => ({
  file: diag.file,
  ...(diag.line !== undefined ? { line: diag.line } : {}),
  ...(diag.column !== undefined ? { column: diag.column } : {}),
  ...(diag.code !== undefined ? { code: diag.code } : {}),
  message: diag.message,
});

const diagnosticsToFailuresAndCounts = (input: {
  readonly diagnostics: ReadonlyArray<VerifyDiagnostic>;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly fallbackFile: string;
  readonly modeLabel: string;
}): ParsedScopedVerifyOutput => {
  const errorItems = input.diagnostics.filter((item) => item.severity === "error");
  const warningItems = input.diagnostics.filter((item) => item.severity === "warning");
  const failures: Array<ScopedVerifyFailure> = errorItems.map(diagnosticToFailure);
  let errors = input.errorCount;

  if (input.exitCode !== 0 && failures.length === 0) {
    if (warningItems.length > 0) {
      for (const warning of warningItems) {
        failures.push(diagnosticToFailure(warning));
      }
      errors = warningItems.length;
    } else {
      const tail = verbatimFailureTail(input.stdout, input.stderr);
      failures.push({
        file: input.fallbackFile,
        message: tail.length > 0 ? tail : `${input.modeLabel} exited with code ${input.exitCode}.`,
      });
      errors = 1;
    }
  }

  return {
    counts: {
      total: errors + input.warningCount,
      passed: 0,
      failed: errors,
      skipped: 0,
      errors,
      warnings: input.warningCount,
    },
    failures,
  };
};

const buildNormalizedTargetSet = (
  workspaceRoot: string,
  scopedFiles: ReadonlyArray<string>,
): ReadonlySet<string> =>
  new Set(
    scopedFiles.flatMap((file) => {
      const relative = toWorkspaceRelativePosixPath(workspaceRoot, file);
      if (relative !== undefined && relative !== "") return [relative];
      const normalized = normalizeDiagnosticFilePath(workspaceRoot, file);
      return normalized !== "" ? [normalized] : [];
    }),
  );

const matchesNormalizedTargets = (file: string, targets: ReadonlySet<string>): boolean => {
  if (file === "") return true;
  if (targets.has(file)) return true;
  for (const target of targets) {
    if (file.startsWith(`${target}/`)) return true;
  }
  return false;
};

export function parseScopedTypecheckOutput(input: {
  readonly output: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly workspaceRoot: string;
  readonly fallbackFile: string;
  readonly scopedFiles?: ReadonlyArray<string> | undefined;
}): ParsedScopedTypecheckOutput {
  const parsed = parseTypeScriptVerifyDiagnostics({
    output: input.output,
    workspaceRoot: input.workspaceRoot,
    maxDiagnostics: Number.POSITIVE_INFINITY,
  });
  const base = diagnosticsToFailuresAndCounts({
    diagnostics: parsed.diagnostics,
    errorCount: parsed.errorCount,
    warningCount: parsed.warningCount,
    exitCode: input.exitCode,
    stdout: input.stdout,
    stderr: input.stderr,
    fallbackFile: input.fallbackFile,
    modeLabel: "typecheck",
  });
  // Error diagnostics lead base.failures; promoted warnings or an output tail follow them.
  const errorBackedCount = parsed.errorCount;

  if (input.scopedFiles === undefined || input.scopedFiles.length === 0) {
    return {
      ...base,
      errorFailures: { target: base.failures.slice(0, errorBackedCount), unrelated: [] },
    };
  }

  const targetSet = buildNormalizedTargetSet(input.workspaceRoot, input.scopedFiles);
  const targetFailures: Array<ScopedVerifyFailure> = [];
  const unrelatedFailures: Array<ScopedVerifyFailure> = [];
  const targetErrors: Array<ScopedVerifyFailure> = [];
  const unrelatedErrors: Array<ScopedVerifyFailure> = [];
  for (const [index, failure] of base.failures.entries()) {
    const inTarget = matchesNormalizedTargets(failure.file, targetSet);
    (inTarget ? targetFailures : unrelatedFailures).push(failure);
    if (index < errorBackedCount) (inTarget ? targetErrors : unrelatedErrors).push(failure);
  }

  return {
    counts: {
      ...base.counts,
      targetFileErrors: targetFailures.length,
      unrelatedErrors: unrelatedFailures.length,
    },
    failures: [...targetFailures, ...unrelatedFailures],
    errorFailures: { target: targetErrors, unrelated: unrelatedErrors },
  };
}

export function parseScopedLintOutput(input: {
  readonly stdoutBytes: Uint8Array;
  readonly stdoutText: string;
  readonly stderrText: string;
  readonly exitCode: number;
  readonly workspaceRoot: string;
  readonly fallbackFile: string;
}): ParsedScopedVerifyOutput {
  const trimmedStdout = input.stdoutText.trim();
  const lintParseOutput =
    trimmedStdout.startsWith("{") || trimmedStdout.startsWith("[")
      ? input.stdoutBytes
      : [input.stdoutText, input.stderrText].filter((part) => part.length > 0).join("\n");
  const parsed = parseOxlintVerifyDiagnostics({
    output: lintParseOutput,
    workspaceRoot: input.workspaceRoot,
    maxDiagnostics: Number.POSITIVE_INFINITY,
  });
  return diagnosticsToFailuresAndCounts({
    diagnostics: parsed.diagnostics,
    errorCount: parsed.errorCount,
    warningCount: parsed.warningCount,
    exitCode: input.exitCode,
    stdout: input.stdoutText,
    stderr: input.stderrText,
    fallbackFile: input.fallbackFile,
    modeLabel: "lint",
  });
}

interface MutableVitestFailure {
  readonly file: string;
  readonly testName?: string;
  readonly detailed: boolean;
  line?: number;
  column?: number;
  fallbackLine?: number;
  fallbackColumn?: number;
  messageLines: Array<string>;
  diffLines: Array<string>;
  inDiff: boolean;
  capturingMessage: boolean;
  sawStack: boolean;
}

const VITEST_DIVIDER = /^\s*(?:⎯{3,}|-{10,}|={10,})/;
const VITEST_SUMMARY_ROW = /^\s*(?:Test Files|Tests|Errors|Start at|Duration)\s+/;
// Supports legacy `|project| ` tags and Vitest 5 unpiped `project  ` workspace badges.
const VITEST_FAIL_BLOCK =
  /^\s*FAIL\s+(?:(?:\|[^|]+\|\s+)|(?:[^>\s]+(?: [^>\s]+)*\s{2,}))?(\S+?\.[cm]?[jt]sx?)(?:\s+\[[^\]]*\])?(?:\s*>\s*(.+))?\s*$/;
const VITEST_INLINE_FAIL =
  /^\s*[×✗]\s+(?:(?:\|[^|]+\|\s+)|(?:[^>\s]+(?: [^>\s]+)*\s{2,}))?(\S+?\.[cm]?[jt]sx?)\s*>\s*(.+?)(?:\s+\d+(?:\.\d+)?\s*(?:ms|s))?\s*$/;
const VITEST_DIFF_START =
  /^\s*(?:-\s*Expected\b|\+\s*Received\b|(?:Expected|Received|Difference):)/;
const VITEST_ERROR_LINE =
  /^\s*((?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Serialized\s+\w+\s*Error|Unhandled Rejection|Unhandled Error|Error|Failed to load|Transform failed)\b.*)$/;
const VITEST_STACK_ARROW = /^\s*❯\s+(?:.*\s+)?\(?([^\s()]+):(\d+):(\d+)\)?\s*$/;
const VITEST_STACK_ARROW_FALLBACK =
  /^\s*[>?]\s+(?:.*\s+)?\(?([^\s()]*[./\\][^\s()]*):(\d+):(\d+)\)?\s*$/;
const VITEST_STACK_AT = /^\s*at\s+.+?\(?([^\s()]+):(\d+):(\d+)\)?\s*$/;
const VITEST_CODE_FRAME = /^\s*(?:\d+\s*\||\|\s*\^)/;

const applyVitestBodyLine = (
  block: MutableVitestFailure,
  line: string,
  workspaceRoot: string,
): void => {
  const stack =
    VITEST_STACK_ARROW.exec(line) ??
    VITEST_STACK_ARROW_FALLBACK.exec(line) ??
    VITEST_STACK_AT.exec(line);
  if (stack !== null) {
    block.inDiff = false;
    block.capturingMessage = false;
    block.sawStack = true;
    const stackFile = normalizeDiagnosticFilePath(workspaceRoot, stack[1]!);
    const stackLine = Number(stack[2]);
    const stackCol = Number(stack[3]);
    const matchesBlockFile = block.file === "" || stackFile === block.file;
    if (block.line === undefined && matchesBlockFile) {
      block.line = stackLine;
      block.column = stackCol;
    } else if (block.fallbackLine === undefined) {
      block.fallbackLine = stackLine;
      block.fallbackColumn = stackCol;
    }
    return;
  }

  if (block.sawStack && VITEST_CODE_FRAME.test(line)) {
    return;
  }

  if (VITEST_DIFF_START.test(line)) {
    block.inDiff = true;
    block.capturingMessage = false;
    block.diffLines.push(line);
    return;
  }

  if (block.inDiff) {
    block.diffLines.push(line);
    return;
  }

  const inlineArrow = /^\s*→\s+(.+)$/.exec(line);
  if (inlineArrow !== null && block.messageLines.length === 0) {
    block.messageLines.push(inlineArrow[1]!.trim());
    return;
  }

  const errorLine = VITEST_ERROR_LINE.exec(line);
  if (errorLine !== null) {
    if (block.messageLines.length === 0) {
      block.messageLines.push(errorLine[1]!.trim());
      block.capturingMessage = true;
    }
    return;
  }

  if (block.capturingMessage) {
    if (line.trim() === "") {
      block.capturingMessage = false;
    } else {
      block.messageLines.push(line.trimEnd());
    }
  }
};

/**
 * What a Vitest run's output proves about test execution. `inconclusive` means the output
 * cannot show whether tests ran, which is neither a zero-test result nor a pass.
 */
export type VitestRunEvidence =
  | {
      readonly kind: "summary";
      readonly total: number;
      readonly passed: number;
      readonly failed: number;
      readonly skipped: number;
      readonly executed: number;
      readonly unhandledErrors: number;
    }
  | { readonly kind: "no_test_files" }
  | { readonly kind: "inconclusive"; readonly reason: "truncated" | "unrecognized" };

type VitestSummaryEvidence = Extract<VitestRunEvidence, { readonly kind: "summary" }>;

const VITEST_SUMMARY_COUNTER = /^(\d+) (failed|passed|expected fail|skipped|todo)$/;
const VITEST_FOOTER_ROW = /^ *(Test Files|Tests) {2}(\S.*?)\s*$/;
const VITEST_SUMMARY_ERRORS_ROW = /^ *Errors {2}(\d+) errors?\s*$/;
// Vitest prints these only as standalone banners when no test file is selected.
const VITEST_NO_FILES_BANNER =
  /^(?:No test files found|No failed tests found|No affected test files found|No changed files found), exiting with code \d+$/;
// Rows Vitest may print between its `Test Files` and `Tests` summary rows.
const VITEST_SUMMARY_PAIR_GAP = 2;
const VITEST_SUMMARY_TRAILER_ROWS = 3;

type VitestSummaryCounters = {
  readonly total: number;
  readonly counters: ReadonlyMap<string, number>;
};

// Matches the exact `getStateString` grammar: `no tests`, or counters joined by ` | ` plus `(N)`.
const parseVitestSummaryCounters = (body: string): VitestSummaryCounters | undefined => {
  if (body === "no tests") return { total: 0, counters: new Map() };
  const totalMatch = /^(.+?) \((\d+)\)$/.exec(body);
  if (totalMatch === null) return undefined;
  const counters = new Map<string, number>();
  let sum = 0;
  for (const segment of totalMatch[1]!.split(" | ")) {
    const counter = VITEST_SUMMARY_COUNTER.exec(segment);
    if (counter === null || counters.has(counter[2]!)) return undefined;
    counters.set(counter[2]!, Number(counter[1]));
    sum += Number(counter[1]);
  }
  const total = Number(totalMatch[2]);
  return sum <= total ? { total, counters } : undefined;
};

const parseVitestSummaryRow = (
  line: string,
  label: "Test Files" | "Tests",
): VitestSummaryCounters | undefined => {
  const row = VITEST_FOOTER_ROW.exec(line);
  return row !== null && row[1] === label ? parseVitestSummaryCounters(row[2]!) : undefined;
};

const vitestFooterEvidence = (
  lines: ReadonlyArray<string>,
  testsIndex: number,
): VitestSummaryEvidence | undefined => {
  const tests = parseVitestSummaryRow(lines[testsIndex]!, "Tests");
  if (tests === undefined) return undefined;
  const pairStart = Math.max(0, testsIndex - 1 - VITEST_SUMMARY_PAIR_GAP);
  const paired = lines
    .slice(pairStart, testsIndex)
    .some((line) => parseVitestSummaryRow(line, "Test Files") !== undefined);
  if (!paired) return undefined;
  let unhandledErrors = 0;
  for (const line of lines.slice(testsIndex + 1, testsIndex + 1 + VITEST_SUMMARY_TRAILER_ROWS)) {
    const errors = VITEST_SUMMARY_ERRORS_ROW.exec(line);
    if (errors !== null) unhandledErrors = Number(errors[1]);
  }
  const count = (name: string) => tests.counters.get(name) ?? 0;
  const passed = count("passed") + count("expected fail");
  const failed = count("failed");
  return {
    kind: "summary",
    total: tests.total,
    passed,
    failed,
    skipped: count("skipped") + count("todo"),
    executed: passed + failed,
    unhandledErrors,
  };
};

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const vitestJsonReportEvidence = (line: string): VitestSummaryEvidence | undefined => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes('"numTotalTests"')) return undefined;
  let report: unknown;
  try {
    report = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof report !== "object" || report === null) return undefined;
  const fields = report as Record<string, unknown>;
  const { numTotalTests, numPassedTests, numFailedTests } = fields;
  const numPendingTests = fields.numPendingTests ?? 0;
  const numTodoTests = fields.numTodoTests ?? 0;
  if (
    !isCount(numTotalTests) ||
    !isCount(numPassedTests) ||
    !isCount(numFailedTests) ||
    !isCount(numPendingTests) ||
    !isCount(numTodoTests)
  ) {
    return undefined;
  }
  return {
    kind: "summary",
    total: numTotalTests,
    passed: numPassedTests,
    failed: numFailedTests,
    skipped: numPendingTests + numTodoTests,
    executed: numPassedTests + numFailedTests,
    unhandledErrors: 0,
  };
};

// The runner's own summary is the last one it writes, so later rows win over earlier log lines.
const lastVitestEvidenceInStream = (
  lines: ReadonlyArray<string>,
): Exclude<VitestRunEvidence, { readonly kind: "inconclusive" }> | undefined => {
  let last: Exclude<VitestRunEvidence, { readonly kind: "inconclusive" }> | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const evidence =
      vitestFooterEvidence(lines, index) ??
      vitestJsonReportEvidence(line) ??
      (VITEST_NO_FILES_BANNER.test(line.trim()) ? { kind: "no_test_files" as const } : undefined);
    if (evidence !== undefined) last = evidence;
  }
  return last;
};

/**
 * Reads execution evidence from the default, verbose, and dot reporter footer, the JSON
 * reporter, or the no-test-files banner. Stdout, where Vitest writes its summary, wins over
 * stderr. A truncated capture keeps only the head, so any summary in it may be a log line.
 */
const parseVitestRunEvidence = (input: {
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
}): VitestRunEvidence => {
  if (input.outputTruncated) return { kind: "inconclusive", reason: "truncated" };
  return (
    lastVitestEvidenceInStream(splitCleanLines(input.stdout)) ??
    lastVitestEvidenceInStream(splitCleanLines(input.stderr)) ?? {
      kind: "inconclusive",
      reason: "unrecognized",
    }
  );
};

const trimBlankEdges = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start += 1;
  while (end > start && lines[end - 1]!.trim() === "") end -= 1;
  return lines.slice(start, end);
};

export function parseScopedVitestOutput(input: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly workspaceRoot: string;
  readonly fallbackFile: string;
  readonly outputTruncated?: boolean;
}): ParsedScopedVerifyOutput & { readonly evidence: VitestRunEvidence } {
  const combined = [input.stdout, input.stderr].filter((part) => part.length > 0).join("\n");
  const lines = splitCleanLines(combined);
  const evidence = parseVitestRunEvidence({
    stdout: input.stdout,
    stderr: input.stderr,
    outputTruncated: input.outputTruncated ?? false,
  });
  const summary = evidence.kind === "summary" ? evidence : undefined;

  const blocks: Array<MutableVitestFailure> = [];
  let activeGroup: Array<MutableVitestFailure> = [];
  let groupAcceptsHeader = false;

  const startSingleBlock = (block: MutableVitestFailure) => {
    blocks.push(block);
    activeGroup = [block];
    groupAcceptsHeader = false;
  };

  const pushDetailedHeader = (block: MutableVitestFailure) => {
    blocks.push(block);
    if (groupAcceptsHeader && activeGroup.length > 0) {
      activeGroup.push(block);
    } else {
      activeGroup = [block];
    }
    groupAcceptsHeader = true;
  };

  for (const line of lines) {
    if (VITEST_DIVIDER.test(line) || VITEST_SUMMARY_ROW.test(line)) {
      activeGroup = [];
      groupAcceptsHeader = false;
      continue;
    }

    const failBlock = VITEST_FAIL_BLOCK.exec(line);
    if (failBlock !== null) {
      const file = normalizeDiagnosticFilePath(input.workspaceRoot, failBlock[1]!);
      const rawName = failBlock[2]?.trim();
      pushDetailedHeader({
        file,
        ...(rawName !== undefined && rawName.length > 0 ? { testName: rawName } : {}),
        detailed: true,
        messageLines: [],
        diffLines: [],
        inDiff: false,
        capturingMessage: false,
        sawStack: false,
      });
      continue;
    }

    const inlineFail = VITEST_INLINE_FAIL.exec(line);
    if (inlineFail !== null) {
      const file = normalizeDiagnosticFilePath(input.workspaceRoot, inlineFail[1]!);
      const rawName = inlineFail[2]!.trim();
      startSingleBlock({
        file,
        ...(rawName.length > 0 ? { testName: rawName } : {}),
        detailed: false,
        messageLines: [],
        diffLines: [],
        inDiff: false,
        capturingMessage: false,
        sawStack: false,
      });
      continue;
    }

    if (activeGroup.length > 0) {
      groupAcceptsHeader = false;
      for (const block of activeGroup) {
        applyVitestBodyLine(block, line, input.workspaceRoot);
      }
      continue;
    }

    const orphanError = VITEST_ERROR_LINE.exec(line);
    if (orphanError !== null && /^Unhandled/.test(orphanError[1]!)) {
      startSingleBlock({
        file: "",
        detailed: true,
        messageLines: [orphanError[1]!.trim()],
        diffLines: [],
        inDiff: false,
        capturingMessage: true,
        sawStack: false,
      });
    }
  }

  // Merge inline progress failures with detailed FAIL blocks so each failing test appears once.
  const merged = new Map<string, ScopedVerifyFailure>();
  const orderedKeys: Array<string> = [];
  for (const block of blocks) {
    const key = `${block.file}\0${block.testName ?? ""}`;
    const diffText = trimBlankEdges(block.diffLines).join("\n");
    const messageText = block.messageLines.join("\n").trim();
    const resolvedLine = block.line ?? block.fallbackLine;
    const resolvedColumn = block.line !== undefined ? block.column : block.fallbackColumn;
    const candidate: ScopedVerifyFailure = {
      ...(block.testName !== undefined ? { testName: block.testName } : {}),
      file: block.file,
      ...(resolvedLine !== undefined ? { line: resolvedLine } : {}),
      ...(resolvedColumn !== undefined ? { column: resolvedColumn } : {}),
      message: messageText.length > 0 ? messageText : "test failed",
      ...(diffText.length > 0 ? { assertionDiff: diffText } : {}),
    };

    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, candidate);
      orderedKeys.push(key);
    } else if (block.detailed) {
      merged.set(key, {
        ...existing,
        ...candidate,
        ...(candidate.line === undefined && existing.line !== undefined
          ? { line: existing.line }
          : {}),
        ...(candidate.column === undefined && existing.column !== undefined
          ? { column: existing.column }
          : {}),
        ...(candidate.assertionDiff === undefined && existing.assertionDiff !== undefined
          ? { assertionDiff: existing.assertionDiff }
          : {}),
      });
    }
  }

  const failures: Array<ScopedVerifyFailure> = orderedKeys.map((key) => merged.get(key)!);
  if (input.exitCode !== 0 && failures.length === 0) {
    const tail = verbatimFailureTail(input.stdout, input.stderr);
    failures.push({
      file: input.fallbackFile,
      message: tail.length > 0 ? tail : `Vitest exited with code ${input.exitCode}.`,
    });
  }

  const failedCount = summary !== undefined ? summary.failed : failures.length;
  const errorCount =
    summary !== undefined
      ? Math.max(summary.failed, failures.length) + summary.unhandledErrors
      : failures.length > 0
        ? failures.length
        : input.exitCode !== 0
          ? 1
          : 0;

  return {
    counts: {
      total: summary !== undefined ? summary.total : failedCount,
      passed: summary !== undefined ? summary.passed : 0,
      failed: failedCount,
      skipped: summary !== undefined ? summary.skipped : 0,
      errors: errorCount,
      warnings: 0,
    },
    failures,
    evidence,
  };
}

export function parseScopedCheckChangedOutput(input: {
  readonly stdoutText: string;
  readonly stderrText: string;
  readonly exitCode: number;
  readonly workspaceRoot: string;
  readonly fallbackFile: string;
}): ParsedScopedVerifyOutput {
  const combined = [input.stdoutText, input.stderrText]
    .filter((part) => part.length > 0)
    .join("\n");
  const tsParsed = parseTypeScriptVerifyDiagnostics({
    output: combined,
    workspaceRoot: input.workspaceRoot,
    maxDiagnostics: Number.POSITIVE_INFINITY,
  });
  // Exclude Vitest inline failure lines so oxlint's text parser does not treat `×`/`✗` test rows as lint errors.
  const lintOutput = splitCleanLines(combined)
    .filter((line) => !VITEST_INLINE_FAIL.test(line))
    .join("\n");
  const lintParsed = parseOxlintVerifyDiagnostics({
    output: lintOutput,
    workspaceRoot: input.workspaceRoot,
    maxDiagnostics: Number.POSITIVE_INFINITY,
  });
  const vitestParsed = parseScopedVitestOutput({
    stdout: input.stdoutText,
    stderr: input.stderrText,
    exitCode: 0,
    workspaceRoot: input.workspaceRoot,
    fallbackFile: input.fallbackFile,
  });

  const seen = new Set<string>();
  const failures: Array<ScopedVerifyFailure> = [];
  const pushUnique = (failure: ScopedVerifyFailure) => {
    const key = [
      failure.file,
      failure.line ?? 0,
      failure.column ?? 0,
      failure.testName ?? "",
      failure.code ?? "",
      failure.message,
    ].join("\0");
    if (seen.has(key)) return;
    seen.add(key);
    failures.push(failure);
  };

  for (const diag of tsParsed.diagnostics) {
    if (diag.severity === "error") pushUnique(diagnosticToFailure(diag));
  }
  for (const diag of lintParsed.diagnostics) {
    if (diag.severity === "error") pushUnique(diagnosticToFailure(diag));
  }
  for (const failure of vitestParsed.failures) {
    pushUnique(failure);
  }

  if (input.exitCode !== 0 && failures.length === 0) {
    const tail = verbatimFailureTail(input.stdoutText, input.stderrText);
    failures.push({
      file: input.fallbackFile,
      message: tail.length > 0 ? tail : `check:changed exited with code ${input.exitCode}.`,
    });
  }

  const warnings = tsParsed.warningCount + lintParsed.warningCount;
  const errors =
    failures.length > 0
      ? Math.max(
          failures.length,
          tsParsed.errorCount + lintParsed.errorCount + vitestParsed.counts.errors,
        )
      : input.exitCode !== 0
        ? 1
        : 0;

  const failed = vitestParsed.counts.failed > 0 ? vitestParsed.counts.failed : errors;
  const minTotal = vitestParsed.counts.passed + failed + vitestParsed.counts.skipped;

  return {
    counts: {
      total:
        vitestParsed.counts.total > 0
          ? Math.max(vitestParsed.counts.total, minTotal)
          : errors + warnings,
      passed: vitestParsed.counts.passed,
      failed,
      skipped: vitestParsed.counts.skipped,
      errors,
      warnings,
    },
    failures,
  };
}

function fitSingleFailureToBudget(
  failure: ScopedVerifyFailure,
  maxBytes: number,
): ScopedVerifyFailure {
  const entry = { ...failure };
  for (const field of ["assertionDiff", "testName", "code", "message", "file"] as const) {
    if (jsonUtf8Bytes(entry) <= maxBytes) break;
    const value = entry[field];
    if (value === undefined) continue;
    entry[field] = "";
    const available = maxBytes - jsonUtf8Bytes(entry);
    if (available >= 0) {
      entry[field] = fitJsonPrefix(value, available, "\n... [truncated]");
      break;
    }
    if (field !== "message" && field !== "file") delete entry[field];
  }
  return entry;
}

function fitScopeFindings(
  findings: VerificationScopeFindings,
  maxBytes: number,
): VerificationScopeFindings | undefined {
  if (jsonUtf8Bytes(findings) <= maxBytes) return findings;
  let fitted: VerificationScopeFindings = { ...findings, paths: [], pathsTruncated: true };
  if (jsonUtf8Bytes(fitted) > maxBytes) fitted = { ...fitted, rules: [] };
  if (jsonUtf8Bytes(fitted) > maxBytes) return undefined;
  const paths: Array<string> = [];
  for (const candidate of findings.paths) {
    if (jsonUtf8Bytes({ ...fitted, paths: [...paths, candidate] }) <= maxBytes) {
      paths.push(candidate);
    }
  }
  return { ...fitted, paths };
}

// Room kept for the minimum failure's line, column, and text beside the scope sample.
const SCOPE_FINDINGS_FAILURE_RESERVE_BYTES = 32;

export function paginateAndCapScopedVerifyResult(params: {
  readonly passed: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly command: string;
  readonly counts: ScopedVerifyCounts;
  readonly allFailures: ReadonlyArray<ScopedVerifyFailure>;
  readonly offset: number;
  readonly maxBytes: number;
  readonly rawOutputTruncated?: boolean | undefined;
  readonly commandOutcome?: ScopedVerifyCommandOutcome | undefined;
  readonly scopeFindings?: VerificationScopeFindings | undefined;
}): ScopedVerifyResult {
  const maxBytes = Math.max(512, params.maxBytes);
  const totalFailures = params.allFailures.length;
  const rawTruncated = params.rawOutputTruncated === true;
  const scopeSummary =
    params.counts.targetFileErrors !== undefined && params.counts.unrelatedErrors !== undefined
      ? `Target files: ${params.counts.targetFileErrors} error(s); unrelated package files: ${params.counts.unrelatedErrors} error(s).`
      : undefined;
  const rawTruncationNote = rawTruncated
    ? "Raw command output exceeded capture limit; counts may be incomplete."
    : undefined;
  const outcome = params.commandOutcome;
  const scopeNote =
    outcome !== undefined && params.scopeFindings !== undefined
      ? `Command ${outcome.passed ? "passed" : "failed"} (exit ${outcome.exitCode}; ${
          outcome.counts.total === 0 && outcome.counts.passed === 0 && outcome.counts.failed === 0
            ? `${outcome.counts.errors} error(s)`
            : `${outcome.counts.passed} passed, ${outcome.counts.failed} failed`
        }). Result also includes ${params.scopeFindings.count} live diff finding(s) outside the command run.`
      : undefined;
  const formatHint = (detail: string | undefined, isTruncated: boolean): string | undefined => {
    const parts: Array<string> = [];
    if (scopeNote !== undefined) {
      parts.push(scopeNote);
    }
    if (scopeSummary !== undefined && (isTruncated || (params.counts.unrelatedErrors ?? 0) > 0)) {
      parts.push(scopeSummary);
    }
    if (rawTruncationNote !== undefined) {
      parts.push(rawTruncationNote);
    }
    if (detail !== undefined && detail.length > 0) {
      parts.push(detail);
    }
    return parts.length > 0 ? parts.join(" ") : undefined;
  };
  const baseCommand = fitJsonPrefix(params.command, Math.floor(maxBytes / 3), "...");

  const envelopeWithoutScope = {
    passed: params.passed,
    exitCode: params.exitCode,
    durationMs: params.durationMs,
    command: baseCommand,
    counts: params.counts,
    ...(params.commandOutcome !== undefined ? { commandOutcome: params.commandOutcome } : {}),
  };
  const firstFailure = params.allFailures[Math.min(params.offset, totalFailures - 1)];
  const minimalPageBytes = jsonUtf8Bytes({
    ...envelopeWithoutScope,
    command: "",
    failures: [
      {
        file: "",
        message: "",
        ...(firstFailure?.line !== undefined ? { line: firstFailure.line } : {}),
        ...(firstFailure?.column !== undefined ? { column: firstFailure.column } : {}),
      },
    ],
    truncated: true,
    continuationHint: `Re-run with cursor="${totalFailures}".`,
    scopeFindings: null,
  });
  const scopeFindings =
    params.scopeFindings === undefined
      ? undefined
      : fitScopeFindings(
          params.scopeFindings,
          Math.min(
            Math.floor(maxBytes / 4),
            maxBytes - minimalPageBytes - SCOPE_FINDINGS_FAILURE_RESERVE_BYTES,
          ),
        );
  const baseEnvelope = {
    ...envelopeWithoutScope,
    ...(scopeFindings !== undefined ? { scopeFindings } : {}),
  };

  const fitPageHeader = (
    minimumFailures: ScopedVerifyResult["failures"],
    truncated: boolean,
    hint: string | undefined,
    compactHint?: string,
  ): ScopedVerifyResult => {
    const base = { ...baseEnvelope, command: "", failures: minimumFailures, truncated };
    let page: ScopedVerifyResult = hint === undefined ? base : { ...base, continuationHint: hint };
    if (jsonUtf8Bytes(page) > maxBytes) {
      page = compactHint === undefined ? base : { ...base, continuationHint: compactHint };
    }
    // Shed optional context before the cursor hint so pagination keeps making progress.
    for (const key of ["scopeFindings", "commandOutcome", "continuationHint"] as const) {
      if (jsonUtf8Bytes(page) <= maxBytes) break;
      const { [key]: _dropped, ...rest } = page;
      page = rest;
    }
    return {
      ...page,
      command: fitJsonPrefix(baseCommand, Math.max(0, maxBytes - jsonUtf8Bytes(page)), "..."),
    };
  };

  if (params.offset >= totalFailures) {
    const cursorDetail =
      params.offset > 0 && totalFailures > 0
        ? `Cursor offset ${params.offset} is past the end of ${totalFailures} failure(s).`
        : undefined;
    const hint = formatHint(cursorDetail, rawTruncated);
    return fitPageHeader([], rawTruncated, hint);
  }

  const remaining = params.allFailures.slice(params.offset);
  const fullHint = formatHint(undefined, rawTruncated);
  const fullCandidate: ScopedVerifyResult = {
    ...baseEnvelope,
    failures: remaining,
    truncated: rawTruncated,
    ...(fullHint !== undefined ? { continuationHint: fullHint } : {}),
  };
  if (jsonUtf8Bytes(fullCandidate) <= maxBytes) {
    return fullCandidate;
  }

  const makeHint = (includedCount: number): string => {
    const nextOffset = params.offset + includedCount;
    const detail =
      nextOffset < totalFailures
        ? `Showing failures ${params.offset + 1}-${nextOffset} of ${totalFailures} (cap ${maxBytes}B). Re-run with cursor="${nextOffset}" for remaining failures.`
        : `Failure details truncated to fit ${maxBytes}B response cap.`;
    return formatHint(detail, true) ?? detail;
  };

  const packed: Array<ScopedVerifyFailure> = [];
  for (const failure of remaining) {
    const nextList = [...packed, failure];
    const candidate: ScopedVerifyResult = {
      ...baseEnvelope,
      failures: nextList,
      truncated: true,
      continuationHint: makeHint(nextList.length),
    };
    if (jsonUtf8Bytes(candidate) <= maxBytes) {
      packed.push(failure);
    } else {
      break;
    }
  }

  if (packed.length > 0) {
    return {
      ...baseEnvelope,
      failures: packed,
      truncated: true,
      continuationHint: makeHint(packed.length),
    };
  }

  const first = remaining[0]!;
  const minimum = {
    file: "",
    message: "",
    ...(first.line !== undefined ? { line: first.line } : {}),
    ...(first.column !== undefined ? { column: first.column } : {}),
  };
  const next = params.offset + 1;
  const page = fitPageHeader(
    [minimum],
    true,
    makeHint(1),
    next < totalFailures ? `Re-run with cursor="${next}".` : undefined,
  );
  const entryBytes = maxBytes - jsonUtf8Bytes(page) + jsonUtf8Bytes(minimum);
  return { ...page, failures: [fitSingleFailureToBudget(first, entryBytes)] };
}
