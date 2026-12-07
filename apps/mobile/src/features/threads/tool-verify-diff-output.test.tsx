import { parseToolVerifyDiffOutput } from "@egresscode/client-runtime/work-log/tool-verify-diff";
import type { ReviewVerifyDiffResult } from "@egresscode/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { ToolVerifyDiffOutputView } from "./tool-verify-diff-output";

type NativeProps = {
  readonly children?: ReactNode;
  readonly className?: string;
  readonly accessibilityRole?: string;
  readonly accessibilityState?: { readonly expanded?: boolean };
};

vi.mock("react-native", () => ({
  View: ({ children, className }: NativeProps) => <div className={className}>{children}</div>,
  Text: ({ children, className }: NativeProps) => <span className={className}>{children}</span>,
  Pressable: ({ children, accessibilityRole, accessibilityState }: NativeProps) => (
    <button data-role={accessibilityRole} aria-expanded={accessibilityState?.expanded}>
      {children}
    </button>
  ),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children, className }: NativeProps) => <span className={className}>{children}</span>,
}));

// Resolves plurals and placeholders the way the GT runtime does for English.
vi.mock("gt-react-native", () => ({
  useGT:
    () =>
    (text: string, values: Record<string, string | number> = {}) =>
      text
        .replace(
          /\{count, plural, one \{(.+?)\} other \{(.+?)\}\}/,
          (_, one: string, other: string) => (values.count === 1 ? one : other),
        )
        .replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? "")),
}));

const text = (html: string) => html.replace(/<[^>]+>/g, "").replaceAll("&quot;", '"');

function result(overrides: Partial<ReviewVerifyDiffResult> = {}): ReviewVerifyDiffResult {
  return {
    runId: "run-1",
    cwd: "/repo",
    status: "failed",
    startedAt: "2026-12-06T10:00:00.000Z",
    completedAt: "2026-12-06T10:00:02.500Z",
    checks: [
      {
        source: "typecheck",
        status: "failed",
        exitCode: 2,
        durationMs: 1500,
        errorCount: 1,
        warningCount: 0,
        logTail: "error TS2307: Cannot find module",
      },
      {
        source: "lint",
        status: "passed",
        exitCode: 0,
        durationMs: 400,
        errorCount: 0,
        warningCount: 1,
        logTail: "lint ok",
      },
    ],
    diagnostics: [],
    truncated: true,
    ...overrides,
  };
}

const identity = {
  toolName: "ec_verify_diff",
  args: { baseRef: "2fef0f42c448c27887feea36793e4d3c1347bd5a", scopedOnly: true },
};

it("renders checks, metrics, and a failed log no diagnostic explains", () => {
  const parsed = parseToolVerifyDiffOutput(JSON.stringify(result()), identity);
  if (!parsed) throw new Error("Expected a verification card");
  const html = renderToStaticMarkup(<ToolVerifyDiffOutputView result={parsed} />);
  const shown = text(html);
  for (const label of [
    "Failed",
    "1/2 checks passed",
    "2.5s",
    "base=2fef0f42c448",
    "scoped",
    "truncated",
    "Typecheck",
    "1 error · exit 2 · 1.5s",
    "1 warning · 400ms",
    "error TS2307: Cannot find module",
  ]) {
    expect(shown).toContain(label);
  }
  expect(shown).not.toContain("lint ok");
  expect(html.match(/data-role="button"/g)).toHaveLength(2);
  expect(html).toContain('aria-expanded="true"');
});

it("explains recovered ACP output and keeps the cut-off log collapsed", () => {
  const output =
    "[Earlier output truncated]\n\n" +
    JSON.stringify({
      ...result({ diagnostics: [] }),
      checks: [
        { ...result().checks[1]!, logTail: "x".repeat(400) },
        { ...result().checks[0]!, source: "test" },
      ],
    }).slice(-500);
  const parsed = parseToolVerifyDiffOutput(output, identity);
  if (!parsed) throw new Error("Expected a recovered card");
  const shown = text(renderToStaticMarkup(<ToolVerifyDiffOutputView result={parsed} />));
  // A surviving failed check means the run failed, but the card says the status itself was cut.
  expect(parsed).toMatchObject({ status: "failed", statusKnown: false });
  expect(shown).toContain("Failed");
  expect(shown).toContain("status cut off");
  expect(shown).toContain("including the overall status");
  expect(shown).toContain("Log from an earlier check");
  expect(shown).not.toContain("xxxx");
  expect(shown).toContain("Tests");
});

it("keeps long non-SHA baseRef intact and opens failed log when diagnostics are only warnings", () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const parsed = parseToolVerifyDiffOutput(
      JSON.stringify(
        result({
          checks: [
            {
              source: "typecheck",
              status: "failed",
              exitCode: 2,
              durationMs: 500,
              errorCount: 0,
              warningCount: 1,
              logTail: "fatal typecheck log",
            },
            {
              source: "typecheck",
              status: "passed",
              exitCode: 0,
              durationMs: 100,
              errorCount: 0,
              warningCount: 0,
            },
          ],
          diagnostics: [
            {
              id: "dup",
              source: "typecheck",
              severity: "warning",
              file: "src/a.ts",
              message: "warn one",
            },
            {
              id: "dup",
              source: "typecheck",
              severity: "info",
              file: "src/b.ts",
              message: "info two",
            },
          ],
        }),
      ),
      { toolName: "ec_verify_diff", args: { baseRef: "origin/release-2026" } },
    );
    if (!parsed) throw new Error("Expected a verification card");
    const shown = text(renderToStaticMarkup(<ToolVerifyDiffOutputView result={parsed} />));
    expect(shown).toContain("base=origin/release-2026");
    expect(shown).toContain("fatal typecheck log");
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("same key");
  } finally {
    errorSpy.mockRestore();
  }
});
