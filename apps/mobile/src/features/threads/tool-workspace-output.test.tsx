import {
  fileSearchWorkspaceCard,
  parseToolWorkspaceOutput,
  webSearchWorkspaceCard,
} from "@egresscode/client-runtime/work-log/tool-workspace";
import { ThreadId, TurnItemId } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { ToolWorkspaceOutputView, webLinkHref } from "./tool-workspace-output";

type NativeProps = {
  readonly children?: ReactNode;
  readonly className?: string;
  readonly accessibilityRole?: string;
  readonly style?: { readonly paddingLeft?: number };
};

vi.mock("react-native", () => ({
  View: ({ children, className }: NativeProps) => <div className={className}>{children}</div>,
  Text: ({ children, className }: NativeProps) => (
    <span className={className} data-native="">
      {children}
    </span>
  ),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children, className, accessibilityRole, style }: NativeProps) => (
    <span className={className} data-role={accessibilityRole} data-indent={style?.paddingLeft}>
      {children}
    </span>
  ),
}));

vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));

const base = {
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
} as const;

const text = (html: string) => html.replace(/<[^>]+>/g, "").replaceAll("&quot;", '"');

it("renders search hits with gutters and native code tokens", () => {
  const card = parseToolWorkspaceOutput(
    '1/1 hits, next_cursor=1\nsrc/a.ts\n  2- before\n  3:9| const next = "done";',
    { toolName: "ec_ws_search" },
  );
  if (!card) throw new Error("Expected a search card");
  const html = renderToStaticMarkup(<ToolWorkspaceOutputView card={card} />);
  expect(text(html)).toContain("1/1 hits");
  expect(text(html)).toContain("next_cursor=1");
  expect(text(html)).toContain('3:9const next = "done";');
  expect(Array.from(html.matchAll(/data-native=""[^>]*>([^<]+)/g), ([, value]) => value)).toEqual(
    expect.arrayContaining(["const", "&quot;done&quot;"]),
  );
});

it("indents map trees with a cap for narrow screens", () => {
  const lines = ["src (1 files, 10 dirs, depth 10)"];
  for (let depth = 0; depth < 10; depth += 1) lines.push("  ".repeat(depth) + "d/");
  const card = parseToolWorkspaceOutput(lines.join("\n"), { toolName: "ec_ws_map" });
  if (!card) throw new Error("Expected a map card");
  const html = renderToStaticMarkup(<ToolWorkspaceOutputView card={card} />);
  expect(html.match(/d<span[^>]*>\/<\/span>/g)).toHaveLength(10);
  const indents = Array.from(html.matchAll(/data-indent="(\d+)"/g), ([, value]) => Number(value));
  expect(indents.slice(0, 3)).toEqual([8, 20, 32]);
  expect(Math.max(...indents)).toBe(8 + 8 * 12);
});

it("links only web URLs and shows a repeated title once", () => {
  const card = webSearchWorkspaceCard({
    id: TurnItemId.make("web"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
    type: "web_search",
    patterns: ["docs"],
    results: [
      { title: "https://example.com", url: "https://example.com" },
      { title: "Bad", url: "javascript:alert(1)" },
    ],
  });
  if (!card) throw new Error("Expected a web card");
  const html = renderToStaticMarkup(<ToolWorkspaceOutputView card={card} />);
  expect(html.match(/data-role="link"/g)).toHaveLength(1);
  expect(text(html).match(/https:\/\/example\.com/g)).toHaveLength(1);
  expect(text(html)).toContain("javascript:alert(1)");
});

it("validates links like web, including protocol-relative URLs", () => {
  expect(webLinkHref("//example.com/a")).toBe("https://example.com/a");
  expect(webLinkHref("https://[")).toBeNull();
  expect(webLinkHref("javascript:alert(1)")).toBeNull();
  expect(webLinkHref(undefined)).toBeNull();
});

it("shortens result paths under the workspace and borders only between rows", () => {
  const card = fileSearchWorkspaceCard({
    ...base,
    id: TurnItemId.make("files"),
    type: "file_search",
    results: [{ fileName: "/repo/src/a.ts", line: 3 }, { fileName: "/elsewhere/b.ts" }],
  });
  if (!card) throw new Error("Expected a file search card");
  const html = renderToStaticMarkup(<ToolWorkspaceOutputView card={card} workspaceRoot="/repo" />);
  expect(text(html)).toContain("src/a.ts:3");
  expect(text(html)).not.toContain("/repo/src");
  expect(text(html)).toContain("/elsewhere/b.ts");

  const grep = parseToolWorkspaceOutput("src/a.ts:1:x\nsrc/b.ts:2:y", {
    toolName: "Grep",
    args: { pattern: "x", output_mode: "content" },
  });
  if (!grep) throw new Error("Expected a grep card");
  const borders = renderToStaticMarkup(<ToolWorkspaceOutputView card={grep} />).match(
    /border-t border-border-subtle/g,
  );
  expect(borders).toHaveLength(1);
});
