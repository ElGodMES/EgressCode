import { ThreadId, TurnItemId } from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import {
  extractEcWsReplaceEntryMeta,
  formatEcWsReplaceGroupFileCount,
  formatEcWsReplaceGroupLabel,
  groupConsecutiveEcWsReplaceEntries,
  summarizeEcWsReplaceGroup,
  withFetchedEcWsReplaceTurnItem,
} from "./ecWsReplaceGroups.ts";
import type { WorkLogPresentationEntry } from "./presentation.ts";

it.each([
  ["C:/workspace", "C:\\workspace\\.", "C:/workspace"],
  ["C:/workspace", "c:\\workspace\\.", "C:/workspace"],
  ["C:/workspace", "c:\\Workspace\\.", null],
  ["/workspace", "/workspace/.", "/workspace"],
  ["/workspace", "/Workspace", null],
  ["/workspace", "/workspace/sub", null],
  ["/workspace\\sub", "/workspace/sub", null],
  ["//workspace\\sub", "//workspace/sub", null],
  ["///server/share", "/server/share", null],
  ["\\\\server\\share\\.", "//server/share", "//server/share"],
  ["\\\\?\\C:\\workspace\\.", "//?/C:/workspace", null],
  ["\\\\.\\C:\\workspace", "//./C:/workspace", null],
  ["/workspace ", "/workspace", null],
  ["/workspace", undefined, null],
  ["relative", "relative", null],
] as const)("hoists explicit matching roots %s and %s", (firstRoot, secondRoot, sharedRoot) => {
  const entries = [firstRoot, secondRoot].map((root, index) =>
    edit(String(index), { toolData: { input: { path: "src/a.ts", root } } }),
  );
  expect(summarizeEcWsReplaceGroup(entries, "/workspace").sharedRoot).toBe(sharedRoot);
});

it.each(["/workspace/sub/..", "C:\\workspace\\sub\\..", "\\workspace", "/workspace\0"])(
  "does not hoist a failed root argument %s",
  (rejectedRoot) => {
    const successfulRoot = rejectedRoot.startsWith("C:") ? "C:/workspace" : "/workspace";
    const failed = edit("failed", {
      toolLifecycleStatus: "failed",
      toolData: { input: { path: "src/a.ts", root: rejectedRoot } },
    });
    const successful = edit("successful", {
      toolData: { input: { path: "src/b.ts", root: successfulRoot } },
    });
    expect(summarizeEcWsReplaceGroup([failed, successful], successfulRoot).sharedRoot).toBeNull();
  },
);

it("deduplicates lexical aliases within the default root", () => {
  const entries = [
    { path: "src/a.ts" },
    { root: ".", path: "src/./a.ts" },
    { root: "/repo/.", path: "src/sub/../a.ts" },
  ] as const;
  const [first, second, third] = entries.map((input) => edit(input.path, { toolData: { input } }));
  expect(summarizeEcWsReplaceGroup([first!, second!, third!], "/repo")).toMatchObject({
    fileCount: 1,
    allHaveFilePaths: true,
    filePaths: ["src/a.ts"],
  });
});

it.each([
  ["/repo-a", "/repo-b", 2],
  ["/repo-a", "/repo-a", 1],
  [undefined, "/repo-a", 1],
] as const)(
  "counts projected edits at roots %s and %s as %i files",
  (firstRoot, secondRoot, fileCount) => {
    const entries = [firstRoot, secondRoot].map((root, index) => {
      const id = String(index);
      return edit(id, {
        structuredPayload: {
          id: TurnItemId.make(id),
          threadId: ThreadId.make("thread"),
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: index,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
          type: "dynamic_tool",
          toolName: "ec_ws_replace",
          input: { summary: "Replacement input preview", truncated: true },
          output: { ecWsReplace: { path: "src/a.ts", root, additions: 2, deletions: 1 } },
          outputOmitted: true,
        },
      });
    });
    expect(summarizeEcWsReplaceGroup(entries, "/repo-a")).toMatchObject({
      sharedRoot: null,
      fileCount,
      allHaveFilePaths: true,
      additions: 4,
      deletions: 2,
      hasDiffStats: true,
    });
  },
);

it("hides the file count when a projected edit has no path", () => {
  const known = edit("one", { toolData: { input: { path: "src/a.ts" } } });
  const unknown = edit("two", { toolData: { input: { truncated: true } } });
  expect(summarizeEcWsReplaceGroup([known, unknown])).toMatchObject({
    fileCount: 0,
    allHaveFilePaths: false,
  });
});

it("restores complete group totals from fetched edit details", () => {
  const output = (path: string) => `OK ${path} (1 replacement, L1-1, +1 -1)\n- before\n+ after`;
  const first = edit("a", {
    toolData: { input: { path: "src/a.ts" }, output: output("src/a.ts") },
  });
  const full = {
    id: TurnItemId.make("b"),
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
    updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    type: "dynamic_tool",
    toolName: "ec_ws_replace",
    input: { root: "/repo", path: "src/b.ts" },
    output: output("src/b.ts"),
  } as const;
  const second = edit("b", {
    toolData: { input: { truncated: true } },
    structuredPayload: { ...full, input: { truncated: true }, output: null, outputOmitted: true },
  });
  expect(summarizeEcWsReplaceGroup([first, second])).toMatchObject({
    fileCount: 0,
    allHaveFilePaths: false,
    hasDiffStats: false,
    allHaveDiffStats: false,
  });
  const compact = {
    ...second,
    structuredPayload: {
      ...full,
      input: { truncated: true },
      output: { ecWsReplace: { path: "/repo/src/b.ts", additions: 1, deletions: 1 } },
      outputOmitted: true,
    },
  };
  expect(summarizeEcWsReplaceGroup([first, compact], "/repo")).toMatchObject({
    fileCount: 2,
    additions: 2,
    deletions: 2,
    hasDiffStats: true,
    allHaveDiffStats: true,
  });
  const hydrated = withFetchedEcWsReplaceTurnItem(second, full);
  expect(extractEcWsReplaceEntryMeta(hydrated).fileKey).toBe("/repo/src/b.ts");
  expect(summarizeEcWsReplaceGroup([first, hydrated])).toMatchObject({
    fileCount: 2,
    allHaveFilePaths: true,
    additions: 2,
    deletions: 2,
    hasDiffStats: true,
    allHaveDiffStats: true,
  });
});

it.each([
  ["stopped", "stopped", "stopped", "Stopped editing workspace files (2)"],
  ["declined", "declined", "declined", "Declined to edit workspace files (2)"],
  ["stopped", "declined", "stopped", "Stopped editing workspace files (2)"],
  ["stopped", "failed", "failed", "Failed to edit workspace files (2)"],
  ["stopped", "completed", "completed", "Edited workspace files (2)"],
] as const)("summarizes %s and %s as %s", (first, second, status, label) => {
  const summary = summarizeEcWsReplaceGroup([
    edit("first", { toolLifecycleStatus: first }),
    edit("second", { toolLifecycleStatus: second }),
  ]);
  expect(summary.status).toBe(status);
  expect(formatEcWsReplaceGroupLabel(summary)).toBe(label);
});

function edit(
  id: string,
  overrides: Partial<WorkLogPresentationEntry> = {},
): WorkLogPresentationEntry {
  return {
    id,
    createdAt: "2026-01-01T00:00:00Z",
    label: "Edited workspace files",
    tone: "tool",
    itemType: "dynamic_tool",
    toolLifecycleStatus: "completed",
    ...overrides,
  };
}

it("groups only consecutive edits, leaving a lone edit and a similarly named thought intact", () => {
  const entries = [
    edit("one"),
    edit("two"),
    edit("thought", { itemType: "reasoning" }),
    edit("three"),
    edit("command", { itemType: "command_execution" }),
    edit("four"),
    edit("five"),
  ];
  const segments = groupConsecutiveEcWsReplaceEntries(entries, (entry) => entry);
  expect(segments.map(({ id }) => id)).toEqual([
    "ec-ws-replace-group:one",
    "thought",
    "three",
    "command",
    "ec-ws-replace-group:four",
  ]);
  expect(segments[0]).toMatchObject({ items: entries.slice(0, 2), summary: { editCount: 2 } });
});

it("reports exact completed totals alongside failed, running, stopped, and declined edits", () => {
  const output = "OK src/f.ts (1 replacement, L1-2, +6 -5)";
  const summary = summarizeEcWsReplaceGroup([
    edit("reported", {
      toolData: { input: { path: "wrong.ts", old: "", new: "new" }, output },
    }),
    edit("failed", { toolLifecycleStatus: "failed", detail: output }),
    edit("running", { toolLifecycleStatus: "inProgress", detail: output }),
    edit("stopped", { toolLifecycleStatus: "stopped", detail: output }),
    edit("declined", {
      toolLifecycleStatus: "declined",
      toolData: { input: { path: "./test.ts", old: "x", new: "y" } },
    }),
  ]);
  expect(summary).toEqual({
    editCount: 5,
    sharedRoot: null,
    filePaths: ["src/f.ts", "test.ts"],
    fileCount: 2,
    allHaveFilePaths: true,
    additions: 6,
    deletions: 5,
    hasDiffStats: true,
    allHaveDiffStats: false,
    failedCount: 1,
    hasFailure: true,
    status: "inProgress",
  });
  expect(formatEcWsReplaceGroupLabel(summary)).toBe("Editing workspace files (5)");
  expect(formatEcWsReplaceGroupFileCount(summary.fileCount)).toBe("2 files");
  expect(formatEcWsReplaceGroupFileCount(1)).toBe("1 file");
  expect(formatEcWsReplaceGroupFileCount(0)).toBeNull();
});

it("deduplicates Windows absolute paths without changing POSIX case or crossing a root boundary", () => {
  const summary = summarizeEcWsReplaceGroup([
    edit("one", { changedFiles: ["\\\\server\\share\\File.ts"] }),
    edit("two", { changedFiles: ["//SERVER/share/file.ts/"] }),
    edit("three", {
      toolData: { input: { root: "/repo", path: "/repository/File.ts", old: "", new: "" } },
    }),
    edit("four", { changedFiles: ["/repository/file.ts"] }),
  ]);
  expect(summary.filePaths).toEqual([
    "//server/share/File.ts",
    "/repository/File.ts",
    "/repository/file.ts",
  ]);
  expect(summary).toMatchObject({
    additions: 0,
    deletions: 0,
    hasDiffStats: false,
    allHaveDiffStats: false,
  });
});

it.each([
  ["/repo", "/repo", 1],
  ["/repo", "/other", 2],
  [String.raw`\\server\share\app`, "//SERVER/share/app", 1],
] as const)(
  "counts edits using default root %s and explicit root %s",
  (defaultRoot, root, count) => {
    const summary = summarizeEcWsReplaceGroup(
      [
        edit("one", { toolData: { input: { path: "src/a.ts" } } }),
        edit("two", { toolData: { input: { root, path: "src/a.ts" } } }),
      ],
      defaultRoot,
    );
    expect(summary.fileCount).toBe(count);
  },
);

it("counts matching relative paths in distinct roots as distinct files", () => {
  const summary = summarizeEcWsReplaceGroup([
    edit("one", { toolData: { input: { root: "/repo-a", path: "src/index.ts" } } }),
    edit("two", { toolData: { input: { root: "/repo-b", path: "src/index.ts" } } }),
  ]);
  expect(summary).toMatchObject({ fileCount: 2, filePaths: ["src/index.ts", "src/index.ts"] });
});

it("deduplicates relative and absolute paths under the same Windows root", () => {
  const summary = summarizeEcWsReplaceGroup([
    edit("one", { toolData: { input: { root: "//server/share", path: "src/Index.ts" } } }),
    edit("two", {
      toolData: { input: { root: "//SERVER/SHARE/", path: "//server/share/src/index.ts" } },
    }),
  ]);
  expect(summary).toMatchObject({ fileCount: 1, filePaths: ["src/Index.ts"] });
});

it("keeps stats unknown for an omitted deletion and hides incomplete group totals", () => {
  const omitted = edit("omitted", {
    toolData: { input: { path: "f.ts", old: "foo", new: "" } },
  });
  expect.soft(extractEcWsReplaceEntryMeta(omitted)).toMatchObject({
    additions: null,
    deletions: null,
  });
  expect(
    summarizeEcWsReplaceGroup([
      edit("reported", { detail: "OK f.ts (1 replacement, L1-1, +6 -5)" }),
      omitted,
    ]),
  ).toMatchObject({ hasDiffStats: false, additions: 0, deletions: 0, allHaveDiffStats: false });
});

it("reports an all-failed group with no diff totals, even for output with a diff header", () => {
  const failed = edit("one", {
    toolLifecycleStatus: "failed",
    detail: "OK f.ts (1 replacement, L1-1, +1 -1)",
  });
  expect(extractEcWsReplaceEntryMeta(failed)).toMatchObject({
    path: "f.ts",
    additions: null,
    deletions: null,
  });
  const summary = summarizeEcWsReplaceGroup([
    failed,
    edit("two", { toolLifecycleStatus: "failed" }),
  ]);
  expect(summary).toMatchObject({ hasDiffStats: false, failedCount: 2, status: "failed" });
  expect(formatEcWsReplaceGroupLabel(summary)).toBe("Failed to edit workspace files (2)");
});
