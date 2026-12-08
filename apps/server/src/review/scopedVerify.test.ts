import { describe, expect, it } from "@effect/vitest";

import {
  paginateAndCapScopedVerifyResult,
  parseScopedTypecheckOutput,
  parseScopedVitestOutput,
} from "./scopedVerify.ts";

const FOOTER_PASS_3 =
  " Test Files  1 passed (1)\n      Tests  3 passed (3)\n   Start at  10:00:00\n   Duration  1.20s\n";
const JSON_PASS_3 =
  '{"numTotalTests":3,"numPassedTests":3,"numFailedTests":0,"numPendingTests":0,"numTodoTests":0,"success":true}';

const parse = (input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly outputTruncated?: boolean;
}) =>
  parseScopedVitestOutput({
    stdout: input.stdout ?? "",
    stderr: input.stderr ?? "",
    exitCode: input.exitCode ?? 0,
    workspaceRoot: "/repo",
    fallbackFile: "apps/server/src/target.test.ts",
    ...(input.outputTruncated !== undefined ? { outputTruncated: input.outputTruncated } : {}),
  });

const executed = (total: number, passed: number, skipped = 0, failed = 0) => ({
  kind: "summary" as const,
  total,
  passed,
  failed,
  skipped,
  executed: passed + failed,
  unhandledErrors: 0,
});

describe("parseScopedVitestOutput run evidence", () => {
  it.each([
    {
      name: "default footer",
      stdout: FOOTER_PASS_3,
      evidence: executed(3, 3),
    },
    {
      name: "default footer with unrelated loose Tests/Test Files log lines on stdout",
      stdout: `Tests completed (3)\nTest Files loaded (4)\n${FOOTER_PASS_3}`,
      evidence: executed(3, 3),
    },
    {
      name: "default footer with misleading stderr counters after stdout",
      stdout: FOOTER_PASS_3,
      stderr:
        "Tests completed (3)\n      Tests  1 skipped (1)\nNo test files found, exiting with code 0\n",
      evidence: executed(3, 3),
    },
    {
      name: "default footer that follows an earlier logged fake footer",
      stdout: ` Test Files  1 skipped (1)\n      Tests  3 skipped (3)\nlog\n${FOOTER_PASS_3}`,
      evidence: executed(3, 3),
    },
    {
      name: "footer with filters between Test Files and Tests and an Errors row",
      stdout:
        " Test Files  1 passed (1)\n   Affected  1 of 4 test files\n      Tests  1 passed | 1 expected fail | 2 todo (4)\n     Errors  2 errors\n",
      evidence: {
        kind: "summary" as const,
        total: 4,
        passed: 2,
        failed: 0,
        skipped: 2,
        executed: 2,
        unhandledErrors: 2,
      },
    },
    {
      name: "JSON reporter with unrelated loose log lines",
      stdout: `Tests completed (3)\nNo test files found for fixture\nTest Files  1 skipped (1)\n${JSON_PASS_3}\n`,
      evidence: executed(3, 3),
    },
    {
      name: "JSON reporter with all tests pending",
      stdout:
        '{"numTotalTests":3,"numPassedTests":0,"numFailedTests":0,"numPendingTests":3,"numTodoTests":0}\n',
      evidence: executed(3, 0, 3),
    },
    {
      name: "all-skipped default footer",
      stdout: " Test Files  1 skipped (1)\n      Tests  96 skipped (96)\n",
      evidence: executed(96, 0, 96),
    },
    {
      name: "a file that registers no tests",
      stdout: " Test Files  1 skipped (1)\n      Tests  no tests\n",
      evidence: executed(0, 0),
    },
    {
      name: "standalone passWithNoTests banner",
      stdout:
        "No test files found, exiting with code 0\n\nfilter: apps/server/src/target.test.ts\n",
      evidence: { kind: "no_test_files" as const },
    },
    {
      name: "a banner-like log line that is not the standalone banner",
      stdout: "No test files found for fixture\n",
      evidence: { kind: "inconclusive" as const, reason: "unrecognized" as const },
    },
    {
      name: "a Tests row without its paired Test Files row",
      stdout: "      Tests  3 skipped (3)\n",
      evidence: { kind: "inconclusive" as const, reason: "unrecognized" as const },
    },
    {
      name: "a Tests row whose segments are not runner counters",
      stdout: " Test Files  1 passed (1)\n      Tests  completed fine (3)\n",
      evidence: { kind: "inconclusive" as const, reason: "unrecognized" as const },
    },
    {
      name: "silent output",
      stdout: "",
      evidence: { kind: "inconclusive" as const, reason: "unrecognized" as const },
    },
    {
      name: "a truncated head whose only summary is a misleading log",
      stdout: ` Test Files  1 skipped (1)\n      Tests  3 skipped (3)\n${"x".repeat(64)}`,
      outputTruncated: true,
      evidence: { kind: "inconclusive" as const, reason: "truncated" as const },
    },
  ])("classifies $name", (scenario) => {
    const parsed = parse(scenario);
    expect(parsed.evidence).toStrictEqual(scenario.evidence);
  });

  it("keeps reported counts from the trusted summary instead of unrelated log lines", () => {
    const parsed = parse({
      stdout: FOOTER_PASS_3,
      stderr: "Tests completed (7)\n      Tests  9 skipped (9)\n",
    });
    expect(parsed.counts).toStrictEqual({
      total: 3,
      passed: 3,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
  });

  it("does not trust counts from a truncated failing run", () => {
    const parsed = parse({
      stdout: ` Test Files  1 passed (1)\n      Tests  40 passed (40)\n${"x".repeat(64)}`,
      stderr: "",
      exitCode: 1,
      outputTruncated: true,
    });
    expect(parsed.counts.total).toBe(1);
    expect(parsed.counts.passed).toBe(0);
    expect(parsed.counts.errors).toBe(1);
  });
});

describe("parseScopedTypecheckOutput error attribution", () => {
  const parseTypecheck = (output: string) =>
    parseScopedTypecheckOutput({
      output,
      stdout: output,
      stderr: "",
      exitCode: 2,
      workspaceRoot: "/repo",
      fallbackFile: "apps/app/src/target.ts",
      scopedFiles: ["apps/app/src/target.ts"],
    });

  it("reports a warning on a failed run without treating it as an error", () => {
    const parsed = parseTypecheck("apps/app/src/target.ts(1,14): warning TS377035: Warn.\n");
    expect(parsed.counts.errors).toBe(1);
    expect(parsed.failures.map((failure) => failure.code)).toEqual(["TS377035"]);
    expect(parsed.errorFailures).toEqual({ target: [], unrelated: [] });
  });

  it("splits error diagnostics by the target files", () => {
    const parsed = parseTypecheck(
      [
        "apps/app/src/target.ts(1,14): error TS2322: In scope.",
        "apps/app/src/target.ts(2,1): warning TS377035: Warn.",
        "apps/app/src/other.ts(1,1): error TS2304: Unrelated.",
      ].join("\n"),
    );
    expect(parsed.errorFailures.target.map((failure) => failure.code)).toEqual(["TS2322"]);
    expect(parsed.errorFailures.unrelated.map((failure) => failure.code)).toEqual(["TS2304"]);
    expect(parsed.counts.targetFileErrors).toBe(1);
    expect(parsed.counts.unrelatedErrors).toBe(1);
  });
});

describe("paginateAndCapScopedVerifyResult scope findings cap", () => {
  const counts = { total: 39, passed: 39, failed: 0, skipped: 0, errors: 0, warnings: 0 };
  const commandOutcome = { passed: true, exitCode: 0, counts };

  it.each([
    ["ascii", "nested/"],
    ["multibyte", "ネスト/"],
  ] as const)("keeps every %s page within maxBytes with cursor progress", (_label, segment) => {
    const maxBytes = 512;
    const paths = Array.from(
      { length: 10 },
      (_, index) => `unrelated/${segment.repeat(21)}file-${index}.ts`,
    );
    const allFailures = paths.map((file) => ({
      file,
      code: "out_of_scope_file",
      message: `${file} is outside the checklist item's file scope.`,
    }));
    const scopeFindings = {
      count: 12,
      paths,
      pathsTruncated: true,
      rules: ["out_of_scope_file"],
    };

    const pages = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard += 1) {
      const page = paginateAndCapScopedVerifyResult({
        passed: false,
        exitCode: 1,
        durationMs: 1234,
        command: "vp test run apps/server/src/review/ReviewVerificationService.test.ts",
        counts: { ...counts, failed: 10, errors: 10 },
        allFailures,
        offset,
        maxBytes,
        commandOutcome,
        scopeFindings,
      });
      pages.push({ offset, page });
      const next = /cursor="(\d+)"/.exec(page.continuationHint ?? "")?.[1];
      if (next === undefined) break;
      expect(Number(next)).toBeGreaterThan(offset);
      offset = Number(next);
    }

    for (const { page } of pages) {
      expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(maxBytes);
      expect(page.failures.length).toBeGreaterThan(0);
      expect(page.commandOutcome).toEqual(commandOutcome);
      expect(page.scopeFindings?.count).toBe(12);
      expect(page.scopeFindings?.pathsTruncated).toBe(true);
      expect(page.scopeFindings?.paths.length ?? 0).toBeLessThan(paths.length);
    }
    const last = pages.at(-1)!;
    expect(last.offset + last.page.failures.length).toBe(allFailures.length);
  });
});
