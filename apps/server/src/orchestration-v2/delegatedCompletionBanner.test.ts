import { describe, expect, it } from "vite-plus/test";
import { formatDelegatedCompletionBanner } from "./delegatedCompletionBanner.ts";

const MARKER = "[truncated; call task_status for the full result]";
const OMITTED = "[summary omitted; call task_status for the full result]";
const FOOTER = "Some summaries were shortened; call task_status with a taskId for the full result.";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

const excerptOf = (banner: string, taskId: string) => {
  const header = banner.indexOf(`taskId: ${taskId};`);
  expect(header).toBeGreaterThanOrEqual(0);
  const start = banner.indexOf("Summary:\n", header) + "Summary:\n".length;
  const end = banner.indexOf("\n\n", start);
  return banner.slice(start, end === -1 ? undefined : end);
};

const task = (index: number, summary: string, role = "coder") => ({
  title: `Slice ${index}`,
  taskId: `task-${index}`,
  role,
  checklistItemId: `item-${index}`,
  status: "completed",
  receipt: "passed",
  threadLink: `[Slice ${index}](ec-thread://env-1/thread-${index})`,
  summary,
});

describe("formatDelegatedCompletionBanner", () => {
  it("formats short tasks exactly, with optional fields defaulted", () => {
    const banner = formatDelegatedCompletionBanner([
      {
        title: "Add banner",
        taskId: "task-1",
        role: "coder",
        checklistItemId: "s6-wake-banner",
        status: "completed",
        receipt: "passed",
        threadLink: "[Add banner](ec-thread://env-1/thread-1)",
        summary: "Implemented the formatter.\nAll tests pass.",
      },
      {
        title: "Inspect wake path",
        taskId: "task-2",
        status: "failed",
        threadLink: "[Inspect wake path](ec-thread://local/thread-2)",
        summary: "Could not finish.",
      },
    ]);

    expect(banner).toBe(
      [
        'Delegated task "Add banner" finished. taskId: task-1; role: coder; checklistItemId: s6-wake-banner; status: completed; receipt: passed.',
        "Thread: [Add banner](ec-thread://env-1/thread-1)",
        "Summary:",
        "Implemented the formatter.",
        "All tests pass.",
        "",
        'Delegated task "Inspect wake path" finished. taskId: task-2; role: unknown; status: failed; receipt: none.',
        "Thread: [Inspect wake path](ec-thread://local/thread-2)",
        "Summary:",
        "Could not finish.",
      ].join("\n"),
    );
  });

  it("normalizes CRLF summaries to LF", () => {
    const banner = formatDelegatedCompletionBanner([
      {
        ...task(
          1,
          "PASS: scoped tests green\r\nNo findings.\r\n\r\nChecked all criteria.\r\n",
          "reviewer",
        ),
        receipt: undefined,
      },
    ]);

    expect(banner).toBe(
      [
        'Delegated task "Slice 1" finished. taskId: task-1; role: reviewer; checklistItemId: item-1; status: completed; receipt: none.',
        "Thread: [Slice 1](ec-thread://env-1/thread-1)",
        "Summary:",
        "PASS: scoped tests green",
        "No findings.",
        "",
        "Checked all criteria.",
      ].join("\n"),
    );
    expect(banner).not.toContain("\r");
  });

  it("caps a 20,000-character summary at 2,500 characters including the marker", () => {
    const banner = formatDelegatedCompletionBanner([
      task(1, `Result line.\n${"a".repeat(20_000)}`),
    ]);
    const excerpt = excerptOf(banner, "task-1");

    expect(excerpt.length).toBeLessThanOrEqual(2_500);
    expect(excerpt.length).toBeGreaterThan(2_400);
    expect(excerpt.startsWith("Result line.\naaa")).toBe(true);
    expect(excerpt.endsWith(`\n${MARKER}`)).toBe(true);
    expect(banner.endsWith(`${MARKER}\n\n${FOOTER}`)).toBe(true);
    expect(utf8Bytes(banner)).toBeLessThanOrEqual(16_000);
  });

  it.each([10_240, 7_680])("keeps a review FAIL verdict within a %i-byte cap", (cap) => {
    const verdict = "FAIL: receipt wiring missing in ProviderTurnStartService";
    const tasks = [
      task(0, `${verdict}\n${"\u65e5".repeat(20_000)}`, "reviewer"),
      ...[1, 2, 3, 4, 5].map((index) => task(index, "\u65e5".repeat(20_000))),
    ];

    const banner = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: cap });

    expect(utf8Bytes(banner)).toBeLessThanOrEqual(cap);
    expect(excerptOf(banner, "task-0").startsWith(verdict)).toBe(true);
    for (const { taskId, threadLink } of tasks) {
      expect(banner).toContain(`taskId: ${taskId};`);
      expect(banner).toContain(`Thread: ${threadLink}\nSummary:\n`);
    }
    expect(banner.endsWith(`\n\n${FOOTER}`)).toBe(true);
  });

  it("shrinks excerpts to the verdict line or an omitted note when only headers fit", () => {
    const verdict = "FAIL: scope violation";
    const tasks = [
      task(0, `${verdict}\n${"r".repeat(5_000)}`, "reviewer"),
      task(1, "c".repeat(5_000)),
    ];
    const reserved = utf8Bytes(
      formatDelegatedCompletionBanner(
        tasks.map((entry, index) => ({ ...entry, summary: index === 0 ? verdict : OMITTED })),
      ),
    );

    const banner = formatDelegatedCompletionBanner(tasks, {
      inlineCapBytes: reserved + utf8Bytes(`\n\n${FOOTER}`),
    });

    expect(excerptOf(banner, "task-0")).toBe(verdict);
    expect(excerptOf(banner, "task-1")).toBe(OMITTED);
    expect(banner.endsWith(`\n\n${FOOTER}`)).toBe(true);
  });

  it("caps a long review verdict line at 200 characters and keeps it", () => {
    const verdictLine = `FAIL ${"x".repeat(400)}`;
    const banner = formatDelegatedCompletionBanner([
      task(1, `${verdictLine}\n${"y".repeat(20_000)}`, "reviewer"),
    ]);
    const excerpt = excerptOf(banner, "task-1");

    expect(excerpt.split("\n")[0]).toBe(verdictLine.slice(0, 200));
    expect(excerpt.split("\n")[1]?.startsWith("yyy")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(2_500);
  });

  it("fits 10 tasks within 10,240 bytes with every taskId and link present", () => {
    const tasks = Array.from({ length: 10 }, (_, index) => task(index, "z".repeat(20_000)));

    const banner = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: 10_240 });

    expect(utf8Bytes(banner)).toBeLessThanOrEqual(10_240);
    for (const { taskId, threadLink } of tasks) {
      expect(banner).toContain(`taskId: ${taskId};`);
      expect(banner).toContain(`Thread: ${threadLink}\n`);
    }
    expect(banner.split("Summary:\n")).toHaveLength(11);
    expect(banner).toMatch(/^[\x00-\x7f]*$/);
  });

  it("never splits a surrogate pair when truncating emoji", () => {
    const single = formatDelegatedCompletionBanner([task(1, `a${"\u{1f600}".repeat(5_000)}`)]);
    const excerpt = excerptOf(single, "task-1");

    expect(excerpt.length).toBeLessThanOrEqual(2_500);
    expect(excerpt.endsWith(MARKER)).toBe(true);
    expect(single).not.toMatch(LONE_SURROGATE);

    const tight = formatDelegatedCompletionBanner(
      [1, 2, 3, 4].map((index) => task(index, `b${"\u{1f600}".repeat(5_000)}`)),
      { inlineCapBytes: 7_680 },
    );

    expect(utf8Bytes(tight)).toBeLessThanOrEqual(7_680);
    expect(tight).not.toMatch(LONE_SURROGATE);
  });

  it("clamps the byte cap to 16,000 and fills it", () => {
    const tasks = Array.from({ length: 10 }, (_, index) => task(index, "\u65e5".repeat(20_000)));

    const banner = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: 50_000 });

    expect(utf8Bytes(banner)).toBeLessThanOrEqual(16_000);
    expect(utf8Bytes(banner)).toBeGreaterThan(15_500);
  });

  it("stays within a cap smaller than the headers", () => {
    const banner = formatDelegatedCompletionBanner([task(1, "\u{1f600}".repeat(100))], {
      inlineCapBytes: 101,
    });

    expect(utf8Bytes(banner)).toBeLessThanOrEqual(101);
    expect(banner).not.toMatch(LONE_SURROGATE);
  });

  it("keeps a 2,500-character summary intact and truncates a 2,501-character summary", () => {
    const exactSummary = "a".repeat(2_500);
    const exactBanner = formatDelegatedCompletionBanner([task(1, exactSummary)]);
    expect(excerptOf(exactBanner, "task-1")).toBe(exactSummary);
    expect(exactBanner).not.toContain(MARKER);
    expect(exactBanner).not.toContain(FOOTER);

    const overSummary = "b".repeat(2_501);
    const overBanner = formatDelegatedCompletionBanner([task(1, overSummary)]);
    const overExcerpt = excerptOf(overBanner, "task-1");
    expect(overExcerpt.length).toBeLessThanOrEqual(2_500);
    expect(overExcerpt.endsWith(`\n${MARKER}`)).toBe(true);
    expect(overBanner.endsWith(`\n\n${FOOTER}`)).toBe(true);
  });

  it("does not split a surrogate pair when capping a review verdict line at 200 characters", () => {
    const verdictLine = `FAIL ${"\u{1f600}".repeat(120)}`;
    const banner = formatDelegatedCompletionBanner([
      task(1, `${verdictLine}\n${"y".repeat(5_000)}`, "reviewer"),
    ]);
    const firstLine = excerptOf(banner, "task-1").split("\n")[0]!;

    expect(firstLine.length).toBeLessThanOrEqual(200);
    expect(firstLine.startsWith("FAIL ")).toBe(true);
    expect(banner).not.toMatch(LONE_SURROGATE);
    expect(banner.endsWith(`\n\n${FOOTER}`)).toBe(true);
  });

  it("keeps short summaries intact under tight byte caps instead of replacing with omitted", () => {
    const tasks = [task(1, "Done."), task(2, "x".repeat(5_000))];
    const minBannerBytes =
      utf8Bytes(formatDelegatedCompletionBanner([task(1, "Done."), task(2, OMITTED)])) +
      utf8Bytes(`\n\n${FOOTER}`);

    const banner = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: minBannerBytes });

    expect(utf8Bytes(banner)).toBeLessThanOrEqual(minBannerBytes);
    expect(excerptOf(banner, "task-1")).toBe("Done.");
    expect(excerptOf(banner, "task-2")).toBe(OMITTED);
    expect(banner.endsWith(`\n\n${FOOTER}`)).toBe(true);
  });

  it("fits the exact byte cap during binary search and clamps negative caps", () => {
    const tasks = [task(1, "a".repeat(3_000)), task(2, "b".repeat(3_000))];
    const candidate = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: 1_000 });
    const exactCap = utf8Bytes(candidate);

    const exactBanner = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: exactCap });
    expect(exactBanner).toBe(candidate);
    expect(utf8Bytes(exactBanner)).toBe(exactCap);

    const negativeBanner = formatDelegatedCompletionBanner([task(1, "Done.")], {
      inlineCapBytes: -50,
    });
    expect(negativeBanner).toBe("");
  });

  it("trims header metadata and requires a word boundary for review verdicts", () => {
    const banner = formatDelegatedCompletionBanner([
      {
        title: "Trimmed",
        taskId: "task-1",
        role: "  reviewer  ",
        checklistItemId: "  item-1  ",
        status: "completed",
        receipt: "   ",
        threadLink: "[Trimmed](ec-thread://env-1/thread-1)",
        summary: `PASSING ${"x".repeat(250)}`,
      },
    ]);

    expect(banner).toContain(
      'Delegated task "Trimmed" finished. taskId: task-1; role: reviewer; checklistItemId: item-1; status: completed; receipt: none.',
    );
    expect(excerptOf(banner, "task-1")).toBe(`PASSING ${"x".repeat(250)}`);
    expect(banner).not.toContain(FOOTER);
  });

  it("preserves 51-55 byte intact short summaries during tight-cap binary search", () => {
    const shortSummary = "x".repeat(54);
    const tasks = [
      task(1, shortSummary),
      task(2, "\u65e5".repeat(5_000)),
      task(3, "\u65e5".repeat(5_000)),
      task(4, "\u65e5".repeat(5_000)),
    ];
    const minBannerBytes =
      utf8Bytes(
        formatDelegatedCompletionBanner([
          task(1, shortSummary),
          task(2, OMITTED),
          task(3, OMITTED),
          task(4, OMITTED),
        ]),
      ) + utf8Bytes(`\n\n${FOOTER}`);

    const banner = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: minBannerBytes + 1 });

    expect(utf8Bytes(banner)).toBeLessThanOrEqual(minBannerBytes + 1);
    expect(excerptOf(banner, "task-1")).toBe(shortSummary);
  });

  it("keeps omitted instead of an empty truncated line for leading surrogate pairs at tight caps", () => {
    const tasks = [
      task(1, "\u{1f600}".repeat(5_000)),
      task(2, "\u65e5".repeat(5_000)),
      task(3, "\u65e5".repeat(5_000)),
      task(4, "\u65e5".repeat(5_000)),
    ];
    const minBannerBytes =
      utf8Bytes(
        formatDelegatedCompletionBanner([
          task(1, OMITTED),
          task(2, OMITTED),
          task(3, OMITTED),
          task(4, OMITTED),
        ]),
      ) + utf8Bytes(`\n\n${FOOTER}`);

    const banner = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: minBannerBytes + 1 });

    expect(utf8Bytes(banner)).toBeLessThanOrEqual(minBannerBytes + 1);
    expect(excerptOf(banner, "task-1")).toBe(OMITTED);
    expect(banner).not.toContain(`Summary:\n\n${MARKER}`);
    expect(banner).not.toMatch(LONE_SURROGATE);
  });

  it("renders receipt-backed verification checks and next action for mixed batched wakes", () => {
    const banner = formatDelegatedCompletionBanner([
      {
        title: "Pass slice",
        taskId: "task-pass",
        role: "coder",
        checklistItemId: "item-pass",
        status: "completed",
        receipt: "passed",
        evidence: {
          receiptStatus: "passed",
          checks: [
            { source: "typecheck", passed: true, exitCode: 0, errorCount: 0 },
            {
              source: "test",
              passed: true,
              exitCode: 0,
              errorCount: 0,
              summary: "14/14 passed",
            },
          ],
        },
        threadLink: "[Pass slice](ec-thread://env-1/thread-pass)",
        summary: "Implemented pass slice.",
      },
      {
        title: "Fail slice",
        taskId: "task-fail",
        role: "coder",
        checklistItemId: "item-fail",
        status: "completed",
        receipt: "failed",
        evidence: {
          receiptStatus: "failed",
          checks: [
            { source: "lint", passed: true, exitCode: 0, errorCount: 0 },
            {
              source: "test",
              passed: false,
              exitCode: 1,
              errorCount: 2,
              summary: "2 failed",
            },
          ],
        },
        threadLink: "[Fail slice](ec-thread://env-1/thread-fail)",
        summary: "Tests failed.",
      },
      {
        title: "Absent receipt slice",
        taskId: "task-absent",
        role: "coder",
        checklistItemId: "item-absent",
        status: "completed",
        evidence: { receiptStatus: "none" },
        threadLink: "[Absent receipt slice](ec-thread://env-1/thread-absent)",
        summary: "Claimed done without receipt.",
      },
      {
        title: "Invalid receipt slice",
        taskId: "task-invalid",
        role: "coder",
        checklistItemId: "item-invalid",
        status: "completed",
        evidence: { receiptStatus: "invalid" },
        threadLink: "[Invalid receipt slice](ec-thread://env-1/thread-invalid)",
        summary: "Mismatched receipt.",
      },
    ]);

    expect(banner).toContain("Verification: passed: typecheck, test.");
    expect(banner).toContain("Next action: Review passed candidate.");
    expect(banner).toContain("Verification: failed: test (exit=1, err=2); passed: lint.");
    expect(banner).toContain("Next action: Fix failed check (test) and re-verify.");
    expect(banner).toContain("Verification: unknown (no completion receipt recorded).");
    expect(banner).toContain("Verification: unknown (receipt invalid or mismatched).");
    expect(banner).toContain(
      "Next action: Verify missing evidence before accepting or continuing.",
    );
    expect(banner).not.toContain("14/14 passed");
    expect(banner).not.toContain("2 failed");
  });

  it("never erases failing checks of the same source, strips raw summaries, reports failed receipts with passing checks, and uses neutral reviewer next actions", () => {
    const banner = formatDelegatedCompletionBanner([
      {
        title: "Same source mixed",
        taskId: "task-same-src",
        role: "coder",
        status: "completed",
        receipt: "failed",
        evidence: {
          receiptStatus: "failed",
          checks: [
            {
              source: "test",
              passed: false,
              exitCode: 1,
              errorCount: 2,
              summary: "RAW_CMD_FAIL_SHOULD_NOT_LEAK",
            },
            {
              source: "test",
              passed: true,
              exitCode: 0,
              errorCount: 0,
              summary: "RAW_CMD_PASS_SHOULD_NOT_LEAK",
            },
            {
              source: "test",
              passed: true,
              exitCode: 0,
              errorCount: 0,
            },
          ],
        },
        threadLink: "[Same source mixed](ec-thread://env-1/thread-same-src)",
        summary: "Second test passed after first failed.",
      },
      {
        title: "Cancelled after pass",
        taskId: "task-cancelled-pass",
        role: "coder",
        status: "cancelled",
        receipt: "failed",
        evidence: {
          receiptStatus: "failed",
          checks: [{ source: "typecheck", passed: true, exitCode: 0, errorCount: 0 }],
        },
        threadLink: "[Cancelled after pass](ec-thread://env-1/thread-cancelled-pass)",
        summary: "Cancelled mid-run.",
      },
      {
        title: "Reviewer fail verdict",
        taskId: "task-review-fail",
        role: "reviewer",
        status: "completed",
        receipt: "passed",
        evidence: {
          receiptStatus: "passed",
          checks: [
            {
              source: "test",
              passed: true,
              exitCode: 0,
              errorCount: 0,
              summary: "vp test run foo.test.ts",
            },
          ],
        },
        threadLink: "[Reviewer fail verdict](ec-thread://env-1/thread-review-fail)",
        summary: "FAIL\nBlocker: broken auth check.",
      },
      {
        title: "Reviewer read-only",
        taskId: "task-review-readonly",
        role: "security-reviewer",
        status: "completed",
        receipt: "passed",
        evidence: {
          receiptStatus: "passed",
          checks: [],
        },
        threadLink: "[Reviewer read-only](ec-thread://env-1/thread-review-readonly)",
        summary: "Looks solid overall.",
      },
      {
        title: "Failed without receipt",
        taskId: "task-failed-none",
        role: "coder",
        status: "failed",
        evidence: { receiptStatus: "none" },
        threadLink: "[Failed without receipt](ec-thread://env-1/thread-failed-none)",
        summary: "Process exited.",
      },
    ]);

    expect(banner).toContain(
      "Verification: failed: test (exit=1, err=2); passed: test (2 passed).",
    );
    expect(banner).toContain("Next action: Fix failed check (test) and re-verify.");
    expect(banner).not.toContain("RAW_CMD_FAIL_SHOULD_NOT_LEAK");
    expect(banner).not.toContain("RAW_CMD_PASS_SHOULD_NOT_LEAK");
    expect(banner).not.toContain("vp test run foo.test.ts");

    expect(banner).toContain("Verification: failed (receipt status failed; passed: typecheck).");
    expect(banner).not.toContain("receipt status failed; no checks recorded");
    expect(banner).toContain("Next action: Inspect child cancelled status");

    expect(banner).toContain("Verification: checks passed: test (verdict separate from checks).");
    expect(banner).toContain(
      "Verification: no checks recorded on receipt (verdict separate from checks).",
    );
    expect(banner).toContain("Next action: Read the reviewer verdict.");
    expect(banner).not.toContain("Review passed candidate.");
    expect(banner).toContain(
      "Next action: Inspect child failure and verify missing evidence before retrying or accepting.",
    );
  });

  it("preserves task identity and thread links ahead of evidence lines under tight byte caps", () => {
    const tasks = Array.from({ length: 8 }, (_, index) => ({
      ...task(index, "x".repeat(4_000)),
      evidence: {
        receiptStatus: "passed" as const,
        checks: [
          { source: "test", passed: true, exitCode: 0, errorCount: 0, summary: "all green" },
        ],
      },
    }));
    const baselineHeaders = utf8Bytes(
      formatDelegatedCompletionBanner(
        tasks.map((entry) => ({ ...entry, evidence: undefined, summary: OMITTED })),
      ) + `\n\n${FOOTER}`,
    );

    const banner = formatDelegatedCompletionBanner(tasks, { inlineCapBytes: baselineHeaders + 10 });

    expect(utf8Bytes(banner)).toBeLessThanOrEqual(baselineHeaders + 10);
    for (const { taskId, threadLink } of tasks) {
      expect(banner).toContain(`taskId: ${taskId};`);
      expect(banner).toContain(`Thread: ${threadLink}`);
    }
  });
});
