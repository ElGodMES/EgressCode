import { parseToolDiffOutput } from "@egresscode/client-runtime/work-log/tool-diff";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { ToolCallArgsView, ToolDiffOutputView } from "./tool-diff-output";

type NativeProps = {
  readonly children?: ReactNode;
  readonly className?: string;
  readonly style?: { readonly fontVariant?: ReadonlyArray<string> };
};

vi.mock("react-native", () => ({
  View: ({ children, className }: NativeProps) => <div className={className}>{children}</div>,
  Text: ({ children, className, style }: NativeProps) => (
    <span className={className} data-native="" data-variant={style?.fontVariant?.join(" ")}>
      {children}
    </span>
  ),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children, className, style }: NativeProps) => (
    <span className={className} data-variant={style?.fontVariant?.join(" ")}>
      {children}
    </span>
  ),
}));

vi.mock("gt-react-native", () => ({
  T: ({ children }: NativeProps) => children,
}));

function renderDiff(output: string, options?: Parameters<typeof parseToolDiffOutput>[1]) {
  const diff = parseToolDiffOutput(output, options);
  if (!diff) throw new Error("Expected a valid diff fixture");
  return renderToStaticMarkup(<ToolDiffOutputView diff={diff} />);
}

it("keeps metadata readable and delegates language blocks to the existing renderer", () => {
  const sha = "68f3b7ddedc608a4d15c7bae13a3051c1aa81950";
  const html = renderToStaticMarkup(
    <ToolCallArgsView
      toolName="js"
      args={[
        ["offset", "200"],
        ["baseRef", sha],
        ["branch", "origin/main"],
        ["paths", '["a.ts","b.ts"]'],
        ["html", "<p>Hi</p>"],
        ["code", "let a = 1;"],
        ["query", '{"depth":1}'],
      ]}
      renderCodeBlock={(value, language) => <pre data-language={language}>{value}</pre>}
    />,
  );
  expect(html).toMatch(/text-foreground-muted[^"]*">offset<\/span>/);
  expect(html).toContain('data-variant="tabular-nums">200</span>');
  expect(
    Array.from(html.matchAll(/bg-adaptive-neutral-500-a10-a16[^"]*">([^<]+)/g), ([, text]) => text),
  ).toEqual([sha, "origin/main", "a.ts", "b.ts"]);
  expect(
    Array.from(html.matchAll(/<pre data-language="([^"]+)">([^<]+)/g), ([, language, text]) => [
      language,
      text,
    ]),
  ).toEqual([
    ["html", "&lt;p&gt;Hi&lt;/p&gt;"],
    ["typescript", "let a = 1;"],
    ["json", "{&quot;depth&quot;:1}"],
  ]);
});

it("keeps code tokens in native mono text and shows diff gutters", () => {
  const code = '  const next: Result = "done" + 42;';
  const html = renderDiff(
    [
      "diff L1-7/7 (working)",
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,2 +1,2 @@",
      "-  const previous = 0;",
      "+" + code,
      "   return next;",
    ].join("\n"),
  );
  const addition = /bg-adaptive-emerald-500-a12-a16">(.+?)<\/div>/.exec(html)?.[1] ?? "";
  expect(addition).toMatch(/text-adaptive-emerald-700-300">\+<\/span>/);
  expect(html).toMatch(
    /bg-adaptive-rose-500-a12-a16"><span[^>]+text-adaptive-rose-700-300">-<\/span>/,
  );
  expect(addition.replace(/<[^>]+>/g, "").replaceAll("&quot;", '"')).toBe("+" + code);
  expect(Array.from(addition.matchAll(/data-native=""[^>]*>([^<]+)/g), ([, text]) => text)).toEqual(
    expect.arrayContaining(["const", "Result", "&quot;done&quot;", "42", ";"]),
  );
  expect(html).toMatch(/text-foreground-muted"> {2}<span[^>]+>return<\/span> next/);
});

it("preserves diffstat counts and empty diff status", () => {
  const stats = renderDiff(
    "diff L1-2/2 (working, stat)\n src/a.ts | 3 ++-\n 1 file changed, 2 insertions(+), 1 deletion(-)",
  );
  expect(stats).toMatch(/text-adaptive-emerald-700-300"[^>]*>\+\+<\/span>/);
  expect(stats).toMatch(/text-adaptive-rose-700-300"[^>]*>-<\/span>/);
  expect(stats.replace(/<[^>]+>/g, "")).toContain("1 file changed, 2 insertions(+), 1 deletion(-)");
  const empty = renderDiff("0 diff lines (not a git repository)");
  expect(empty).toContain("0 diff lines");
  expect(empty).toContain("not a git repository");
});

it.each([
  ["stat", { statOnly: true }, ">stat</span>"],
  ["patch", { statOnly: false }, null],
] as const)(
  "leads a provider-cut %s header with its label, never an empty one",
  (_name, args, flag) => {
    const rows = Array.from({ length: 400 }, (_, index) =>
      args.statOnly ? " src/file-" + index + ".ts | 2 +-" : "+  const next" + index + " = 2;",
    );
    const full = ["diff L1-400/400 (working" + (args.statOnly ? ", stat)" : ")"), ...rows].join(
      "\n",
    );
    const cut =
      "[Earlier output truncated]\n\n" +
      JSON.stringify([{ type: "text", text: full }]).slice(-8_000);
    const html = renderDiff(cut, { toolName: "ec_diff", args });
    const header = /gap-x-2 gap-y-1 border-b[^"]*">(.*?)<\/div>/.exec(html)?.[1] ?? "";
    expect(header).toMatch(
      /^<span class="[^"]*text-warning-foreground"[^>]*>Earlier output not shown<\/span>/,
    );
    expect(header).not.toMatch(/<span[^>]*><\/span>/);
    if (flag) expect(header).toContain(flag);
    else expect(header.match(/<span/g)).toHaveLength(1);
  },
);
