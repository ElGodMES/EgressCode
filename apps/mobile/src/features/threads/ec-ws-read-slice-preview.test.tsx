import type {
  EnvironmentId,
  ProjectReadFileSliceInput,
  ProjectReadFileSliceResult,
  ThreadId,
} from "@egresscode/contracts";
import type { WorkLogPresentationEntry } from "@egresscode/client-runtime/work-log/presentation";
import { parseEcWsReadSlicesFromWorkEntry } from "@egresscode/client-runtime/work-log/ec-ws-read-slices";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

type PressableProps = {
  children?: ReactNode;
  disabled?: boolean;
  hitSlop?: number;
  accessibilityRole?: string;
  accessibilityLabel?: string;
  accessibilityState?: { expanded?: boolean; busy?: boolean; disabled?: boolean };
  onPress?: (event?: { stopPropagation?: () => void }) => void;
  onLongPress?: () => void;
};

type ScrollViewProps = {
  children?: ReactNode;
  horizontal?: boolean;
  nestedScrollEnabled?: boolean;
  className?: string;
};

type TextProps = {
  children?: ReactNode;
  selectable?: boolean;
  numberOfLines?: number;
  ellipsizeMode?: string;
  className?: string;
  style?: Record<string, unknown>;
};

const harness = vi.hoisted(() => ({
  canReadFiles: true,
  navigate: vi.fn(),
  hapticsSelection: vi.fn(async () => {}),
  clipboardSetString: vi.fn(async (_value: string) => true),
  readFileSlice: vi.fn(),
}));

vi.mock("react-native", () => ({
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: Record<string, unknown>;
  }) => (
    <div data-class={className} data-style={style ? JSON.stringify(style) : undefined}>
      {children}
    </div>
  ),
  ScrollView: ({ children, horizontal, nestedScrollEnabled, className }: ScrollViewProps) => (
    <div
      data-scrollview="true"
      data-horizontal={horizontal ? "true" : "false"}
      data-nested-scroll={nestedScrollEnabled ? "true" : "false"}
      data-class={className}
    >
      {children}
    </div>
  ),
  Pressable: ({
    children,
    disabled,
    hitSlop,
    accessibilityRole,
    accessibilityLabel,
    accessibilityState,
    onPress,
    onLongPress,
  }: PressableProps) => (
    <button
      type="button"
      disabled={disabled}
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      aria-busy={accessibilityState?.busy}
      data-hitslop={hitSlop !== undefined ? String(hitSlop) : undefined}
      onClick={(event) => {
        if (disabled) return;
        onPress?.({ stopPropagation: () => event.stopPropagation() });
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        if (disabled) return;
        onLongPress?.();
      }}
    >
      {children}
    </button>
  ),
}));

vi.mock("expo-haptics", () => ({
  selectionAsync: harness.hapticsSelection,
}));

vi.mock("expo-clipboard", () => ({
  setStringAsync: harness.clipboardSetString,
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    navigate: harness.navigate,
  }),
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => null,
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    selectable,
    numberOfLines,
    ellipsizeMode,
    className,
    style,
  }: TextProps) => (
    <span
      data-selectable={selectable === undefined ? undefined : String(selectable)}
      data-lines={numberOfLines !== undefined ? String(numberOfLines) : undefined}
      data-ellipsize={ellipsizeMode}
      data-class={className}
      data-style={style ? JSON.stringify(style) : undefined}
    >
      {children}
    </span>
  ),
}));

vi.mock("../../state/session", () => ({
  useEnvironmentScope: (environmentId: EnvironmentId | null) =>
    environmentId === null ? false : harness.canReadFiles,
}));

vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    readFileSlice: harness.readFileSlice,
  },
}));

vi.mock("../../lib/clock", () => ({
  useDeadlinePassed: () => false,
}));

import {
  EcWsReadSlicePreview,
  resolveThreadWorkGroupFixedItemSize,
} from "./ec-ws-read-slice-preview";

const ENV_ID = "env-1" as EnvironmentId;
const THREAD_ID = "thread-1" as ThreadId;

function makeSliceResult(
  overrides: Partial<ProjectReadFileSliceResult> = {},
): ProjectReadFileSliceResult {
  return {
    status: "ok",
    exists: true,
    resolvedRelativePath: "src/app.ts",
    startLine: 10,
    endLine: 12,
    totalLines: 50,
    clampedToEof: false,
    pastEof: false,
    truncated: false,
    contents: "const a = 1;\nconst b = 2;\nreturn a + b;",
    byteLength: 39,
    mtimeMs: 1_700_000_000_000,
    modifiedSinceRead: false,
    ...overrides,
  };
}

function makeWorkEntry(args: Record<string, unknown>): WorkLogPresentationEntry {
  return {
    id: "work-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    tone: "tool",
    label: "Read workspace files",
    toolTitle: "ec_ws_read",
    toolData: { server: "eccode", tool: "ec_ws_read", input: args },
  };
}

function renderPreview(props: {
  readonly args: Record<string, unknown>;
  readonly workspaceRoot?: string | null;
  readonly toolCallTimestampMs?: number;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onParentPress?: () => void;
}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const slices = parseEcWsReadSlicesFromWorkEntry(makeWorkEntry(props.args), {
    workspaceRoot: props.workspaceRoot,
  });
  if (slices === null) throw new Error("Expected parsed ec_ws_read slices");

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <div onClick={props.onParentPress}>
        <EcWsReadSlicePreview
          environmentId={ENV_ID}
          threadId={THREAD_ID}
          slices={slices}
          toolCallTimestampMs={props.toolCallTimestampMs}
          onOpenChange={props.onOpenChange}
        />
      </div>,
    );
  });

  return {
    container,
    slices,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  harness.canReadFiles = true;
  harness.navigate.mockReset();
  harness.hapticsSelection.mockClear();
  harness.clipboardSetString.mockReset().mockResolvedValue(true);
  harness.readFileSlice.mockReset();
});

describe("EcWsReadSlicePreview", () => {
  it("renders wrapping slice chips lazily with zero RPCs on mount and +N more overflow past 6", () => {
    const reads = Array.from({ length: 8 }, (_, index) => ({
      path: `src/feature/file-${index + 1}.ts`,
      start_line: index * 10 + 1,
      end_line: index * 10 + 10,
    }));

    const view = renderPreview({
      args: { reads },
      workspaceRoot: "/repo",
    });

    expect(harness.readFileSlice).not.toHaveBeenCalled();

    const buttons = [...view.container.querySelectorAll("button")];
    expect(buttons).toHaveLength(7);
    expect(buttons[0]?.textContent).toBe("src/feature/file-1.ts:1-10");
    expect(buttons[0]?.getAttribute("aria-expanded")).toBe("false");
    expect(buttons[0]?.getAttribute("aria-busy")).toBe("false");
    expect(buttons[0]?.getAttribute("data-hitslop")).toBe("6");
    expect(buttons[6]?.textContent).toBe("+2 more");

    const pathSpan = buttons[0]?.querySelector("span[data-ellipsize='middle']");
    expect(pathSpan?.getAttribute("data-lines")).toBe("1");
    expect(pathSpan?.getAttribute("data-style")).toContain('"writingDirection":"ltr"');

    act(() => {
      buttons[6]?.click();
    });

    const expandedButtons = [...view.container.querySelectorAll("button")];
    expect(expandedButtons).toHaveLength(8);
    expect(expandedButtons[7]?.textContent).toBe("src/feature/file-8.ts:71-80");
    expect(harness.readFileSlice).not.toHaveBeenCalled();
    view.unmount();
  });

  it("lazily fetches on chip tap, toggles cleanly, isolates parent taps, and triggers haptics", () => {
    const pendingAtom = Atom.make(AsyncResult.initial<ProjectReadFileSliceResult, Error>(true));
    harness.readFileSlice.mockReturnValue(pendingAtom);
    const onParentPress = vi.fn();
    const onOpenChange = vi.fn();

    const view = renderPreview({
      args: {
        reads: [
          { path: "src/app.ts", start_line: 10, end_line: 12 },
          { path: "src/util.ts", symbol: "parseToken", context_lines: 2 },
        ],
      },
      workspaceRoot: "/repo",
      toolCallTimestampMs: 1_700_000_000_500,
      onParentPress,
      onOpenChange,
    });

    const [firstChip, secondChip] = [...view.container.querySelectorAll("button")];
    act(() => {
      firstChip?.click();
    });

    expect(onParentPress).not.toHaveBeenCalled();
    expect(harness.hapticsSelection).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(harness.readFileSlice).toHaveBeenCalledTimes(1);
    expect(harness.readFileSlice).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        cwd: "/repo",
        path: "src/app.ts",
        startLine: 10,
        endLine: 12,
        toolCallTimestampMs: 1_700_000_000_500,
      } satisfies ProjectReadFileSliceInput,
    });
    expect(firstChip?.getAttribute("aria-expanded")).toBe("true");
    expect(firstChip?.getAttribute("aria-busy")).toBe("true");
    expect(view.container.textContent).toContain("Loading preview...");

    // Tapping second chip switches preview target.
    act(() => {
      secondChip?.click();
    });
    expect(harness.readFileSlice).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        cwd: "/repo",
        path: "src/util.ts",
        symbol: "parseToken",
        contextLines: 2,
        toolCallTimestampMs: 1_700_000_000_500,
      } satisfies ProjectReadFileSliceInput,
    });
    expect(firstChip?.getAttribute("aria-expanded")).toBe("false");
    expect(secondChip?.getAttribute("aria-expanded")).toBe("true");

    // Tapping active chip again collapses preview.
    act(() => {
      secondChip?.click();
    });
    expect(secondChip?.getAttribute("aria-expanded")).toBe("false");
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(view.container.textContent).not.toContain("Loading preview...");
    view.unmount();
  });

  it("renders loaded slice with freshness, EOF clamp, gutter line numbers, raw Copy, and Open file navigation", async () => {
    const result = makeSliceResult({
      resolvedRelativePath: "src/features/app.ts",
      startLine: 40,
      endLine: 42,
      totalLines: 42,
      clampedToEof: true,
      modifiedSinceRead: true,
      contents: "export function greet() {\n  return 'hi';\n}",
    });
    harness.readFileSlice.mockReturnValue(Atom.make(AsyncResult.success(result)));

    const view = renderPreview({
      args: { path: "src/features/app.ts", start_line: 40, end_line: 80 },
      workspaceRoot: "/repo",
    });

    const chip = view.container.querySelector("button")!;
    act(() => {
      chip.click();
    });

    expect(view.container.textContent).toContain("src/features/app.ts:40-42");
    expect(view.container.textContent).toContain("Modified since read");
    expect(view.container.textContent).toContain("Clamped to line 42");

    // Gutter line numbers are non-selectable and start at actual startLine (40).
    const gutterSpans = [...view.container.querySelectorAll("span[data-selectable='false']")];
    expect(gutterSpans.map((node) => node.textContent)).toEqual(["40", "41", "42"]);

    const codeSpans = [...view.container.querySelectorAll("span[data-selectable='true']")];
    expect(codeSpans.map((node) => node.textContent)).toEqual([
      "export function greet() {",
      "  return 'hi';",
      "}",
    ]);

    // Bounded nested vertical + horizontal ScrollViews exist.
    const scrollViews = [...view.container.querySelectorAll("div[data-scrollview='true']")];
    expect(
      scrollViews.some(
        (el) =>
          el.getAttribute("data-nested-scroll") === "true" &&
          el.getAttribute("data-horizontal") === "false",
      ),
    ).toBe(true);
    expect(
      scrollViews.some(
        (el) =>
          el.getAttribute("data-nested-scroll") === "true" &&
          el.getAttribute("data-horizontal") === "true",
      ),
    ).toBe(true);

    // Copy copies raw contents without line-number gutter prefixes.
    const copyButton = [...view.container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Copy"),
    )!;
    await act(async () => {
      copyButton.click();
    });
    expect(harness.clipboardSetString).toHaveBeenCalledWith(result.contents);
    expect(copyButton.textContent).toContain("Copied");

    // Open file navigates to ThreadFile with path segments and start line.
    const openButton = [...view.container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Open file"),
    )!;
    act(() => {
      openButton.click();
    });
    expect(harness.navigate).toHaveBeenCalledWith("ThreadFile", {
      environmentId: "env-1",
      threadId: "thread-1",
      path: ["src", "features", "app.ts"],
      line: "40",
      cwd: "/repo",
    });
    view.unmount();
  });

  it("passes slice.cwd to ThreadFile navigation when slice targets a different workspace root", () => {
    const result = makeSliceResult({
      resolvedRelativePath: "packages/shared/src/index.ts",
      startLine: 15,
      endLine: 18,
      totalLines: 80,
      contents: "export const value = 1;",
    });
    harness.readFileSlice.mockReturnValue(Atom.make(AsyncResult.success(result)));

    const view = renderPreview({
      args: {
        root: "/other-repo",
        path: "packages/shared/src/index.ts",
        start_line: 15,
        end_line: 18,
      },
      workspaceRoot: "/repo",
    });

    act(() => {
      view.container.querySelector("button")?.click();
    });

    const openButton = [...view.container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Open file"),
    )!;
    expect(openButton.disabled).toBe(false);
    act(() => {
      openButton.click();
    });

    expect(harness.navigate).toHaveBeenCalledWith("ThreadFile", {
      environmentId: "env-1",
      threadId: "thread-1",
      path: ["packages", "shared", "src", "index.ts"],
      line: "15",
      cwd: "/other-repo",
    });
    view.unmount();
  });

  it("renders 'Current file on disk' when file has not been modified since read", () => {
    harness.readFileSlice.mockReturnValue(
      Atom.make(AsyncResult.success(makeSliceResult({ modifiedSinceRead: false }))),
    );
    const view = renderPreview({
      args: { path: "src/app.ts", start_line: 10, end_line: 12 },
      workspaceRoot: "/repo",
    });

    act(() => {
      view.container.querySelector("button")?.click();
    });
    expect(view.container.textContent).toContain("Current file on disk");
    expect(view.container.textContent).not.toContain("Modified since read");
    view.unmount();
  });

  it("handles non-fatal missing, binary, too_large, symbol_not_found, past_eof, empty, and unauthorized states", () => {
    // 1. missing_file
    harness.readFileSlice.mockReturnValue(
      Atom.make(
        AsyncResult.success(
          makeSliceResult({
            status: "missing_file",
            exists: false,
            endLine: 0,
            totalLines: 0,
            contents: "",
          }),
        ),
      ),
    );
    const missingView = renderPreview({
      args: { path: "src/deleted.ts", start_line: 1, end_line: 10 },
      workspaceRoot: "/repo",
    });
    act(() => missingView.container.querySelector("button")?.click());
    expect(missingView.container.textContent).toContain(
      "Source worktree or file is no longer available on disk.",
    );
    const missingOpenBtn = [...missingView.container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Open file"),
    );
    expect(missingOpenBtn?.disabled ?? true).toBe(true);
    missingView.unmount();

    // 2. binary_file keeps Open file enabled when exists === true
    harness.readFileSlice.mockReturnValue(
      Atom.make(
        AsyncResult.success(
          makeSliceResult({
            status: "binary_file",
            exists: true,
            resolvedRelativePath: "assets/logo.png",
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            contents: "",
          }),
        ),
      ),
    );
    const binaryView = renderPreview({
      args: { path: "assets/logo.png" },
      workspaceRoot: "/repo",
    });
    act(() => binaryView.container.querySelector("button")?.click());
    expect(binaryView.container.textContent).toContain("Binary file: text preview unavailable.");
    const binaryOpenBtn = [...binaryView.container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Open file"),
    )!;
    expect(binaryOpenBtn.disabled).toBe(false);
    act(() => binaryOpenBtn.click());
    expect(harness.navigate).toHaveBeenCalledWith("ThreadFile", {
      environmentId: "env-1",
      threadId: "thread-1",
      path: ["assets", "logo.png"],
      line: "1",
      cwd: "/repo",
    });
    binaryView.unmount();

    // 3. too_large
    harness.readFileSlice.mockReturnValue(
      Atom.make(
        AsyncResult.success(
          makeSliceResult({
            status: "too_large",
            exists: true,
            resolvedRelativePath: "data/huge.json",
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            contents: "",
          }),
        ),
      ),
    );
    const largeView = renderPreview({
      args: { path: "data/huge.json" },
      workspaceRoot: "/repo",
    });
    act(() => largeView.container.querySelector("button")?.click());
    expect(largeView.container.textContent).toContain(
      "File exceeds the inline preview size limit.",
    );
    largeView.unmount();

    // 4. symbol_not_found
    harness.readFileSlice.mockReturnValue(
      Atom.make(
        AsyncResult.success(
          makeSliceResult({
            status: "symbol_not_found",
            exists: true,
            resolvedRelativePath: "src/app.ts",
            startLine: 1,
            endLine: 0,
            totalLines: 20,
            contents: "",
            symbolNotFound: true,
          }),
        ),
      ),
    );
    const symbolView = renderPreview({
      args: { path: "src/app.ts", symbol: "missingFn" },
      workspaceRoot: "/repo",
    });
    act(() => symbolView.container.querySelector("button")?.click());
    expect(symbolView.container.textContent).toContain(
      'Symbol "missingFn" was not found in the current file.',
    );
    symbolView.unmount();

    // 5. past_eof
    harness.readFileSlice.mockReturnValue(
      Atom.make(
        AsyncResult.success(
          makeSliceResult({
            status: "past_eof",
            exists: true,
            resolvedRelativePath: "src/short.ts",
            startLine: 100,
            endLine: 0,
            totalLines: 25,
            pastEof: true,
            modifiedSinceRead: true,
            contents: "",
          }),
        ),
      ),
    );
    const pastEofView = renderPreview({
      args: { path: "src/short.ts", start_line: 100, end_line: 120 },
      workspaceRoot: "/repo",
    });
    act(() => pastEofView.container.querySelector("button")?.click());
    expect(pastEofView.container.textContent).toContain(
      "Requested lines are past the end of the current file (25 lines).",
    );
    expect(pastEofView.container.textContent).toContain("Modified since read");
    pastEofView.unmount();

    // 6. empty file
    harness.readFileSlice.mockReturnValue(
      Atom.make(
        AsyncResult.success(
          makeSliceResult({
            status: "ok",
            exists: true,
            resolvedRelativePath: "src/empty.ts",
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            contents: "",
          }),
        ),
      ),
    );
    const emptyView = renderPreview({
      args: { path: "src/empty.ts" },
      workspaceRoot: "/repo",
    });
    act(() => emptyView.container.querySelector("button")?.click());
    expect(emptyView.container.textContent).toContain("File is empty.");
    expect(emptyView.container.textContent).toContain("src/empty.ts");
    expect(emptyView.container.textContent).not.toContain("src/empty.ts:1-0");
    emptyView.unmount();

    // 7. missing cwd skips RPC
    harness.readFileSlice.mockReset();
    const noCwdView = renderPreview({
      args: { path: "src/orphan.ts", start_line: 1, end_line: 5 },
      workspaceRoot: null,
    });
    act(() => noCwdView.container.querySelector("button")?.click());
    expect(harness.readFileSlice).not.toHaveBeenCalled();
    expect(noCwdView.container.textContent).toContain(
      "Source worktree or file is no longer available on disk.",
    );
    noCwdView.unmount();

    // 8. !canReadFiles skips RPC
    harness.canReadFiles = false;
    harness.readFileSlice.mockReset();
    const deniedView = renderPreview({
      args: { path: "src/app.ts", start_line: 1, end_line: 5 },
      workspaceRoot: "/repo",
    });
    act(() => deniedView.container.querySelector("button")?.click());
    expect(harness.readFileSlice).not.toHaveBeenCalled();
    expect(deniedView.container.textContent).toContain(
      "Connect with file access to preview current disk contents.",
    );
    deniedView.unmount();

    // 9. RPC error renders muted notice
    harness.canReadFiles = true;
    harness.readFileSlice.mockReturnValue(
      Atom.make(AsyncResult.failure(Cause.fail(new Error("Workspace path outside root")))),
    );
    const errorView = renderPreview({
      args: { path: "src/app.ts", start_line: 1, end_line: 5 },
      workspaceRoot: "/repo",
    });
    act(() => errorView.container.querySelector("button")?.click());
    expect(errorView.container.textContent).toContain("Workspace path outside root");
    errorView.unmount();

    // 10. missing_root disables Open file
    harness.readFileSlice.mockReturnValue(
      Atom.make(
        AsyncResult.success(
          makeSliceResult({
            status: "missing_root",
            exists: false,
            endLine: 0,
            totalLines: 0,
            contents: "",
          }),
        ),
      ),
    );
    const missingRootView = renderPreview({
      args: { path: "src/app.ts", start_line: 1, end_line: 5 },
      workspaceRoot: "/gone-worktree",
    });
    act(() => missingRootView.container.querySelector("button")?.click());
    expect(missingRootView.container.textContent).toContain(
      "Source worktree or file is no longer available on disk.",
    );
    const missingRootOpen = [...missingRootView.container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Open file"),
    );
    expect(missingRootOpen?.disabled ?? true).toBe(true);
    missingRootView.unmount();
  });

  it("copies displayPath on chip long-press without triggering slice fetch", () => {
    const view = renderPreview({
      args: { path: "/repo/src/features/demo.ts", start_line: 5, end_line: 15 },
      workspaceRoot: "/repo",
    });
    const chip = view.container.querySelector("button")!;
    act(() => {
      chip.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(harness.clipboardSetString).toHaveBeenCalledWith("src/features/demo.ts");
    expect(harness.hapticsSelection).toHaveBeenCalledTimes(1);
    expect(harness.readFileSlice).not.toHaveBeenCalled();
    view.unmount();
  });

  it("returns undefined from resolveThreadWorkGroupFixedItemSize for ec_ws_read chip rows and open previews", () => {
    const ecWsReadRow = {
      id: "row-read",
      workEntry: makeWorkEntry({ path: "src/app.ts", start_line: 1, end_line: 20 }),
    };
    const ordinaryRow: { readonly id: string; readonly workEntry: WorkLogPresentationEntry } = {
      id: "row-other",
      workEntry: {
        id: "work-other",
        createdAt: "2026-01-01T00:00:00.000Z",
        tone: "tool",
        label: "Ran command",
        toolTitle: "Bash",
        toolData: null,
        detail: "git status",
      },
    };

    expect(
      resolveThreadWorkGroupFixedItemSize({
        row: ecWsReadRow,
        index: 0,
        activityCount: 2,
        expandedRows: {},
        fixedRowHeight: 32,
        rowGap: 1,
        workspaceRoot: "/repo",
      }),
    ).toBeUndefined();

    expect(
      resolveThreadWorkGroupFixedItemSize({
        row: ordinaryRow,
        index: 0,
        activityCount: 2,
        expandedRows: {},
        fixedRowHeight: 32,
        rowGap: 1,
        workspaceRoot: "/repo",
      }),
    ).toBe(33);

    expect(
      resolveThreadWorkGroupFixedItemSize({
        row: ordinaryRow,
        index: 1,
        activityCount: 2,
        expandedRows: {},
        fixedRowHeight: 32,
        rowGap: 1,
        workspaceRoot: "/repo",
      }),
    ).toBe(32);

    expect(
      resolveThreadWorkGroupFixedItemSize({
        row: ordinaryRow,
        index: 0,
        activityCount: 2,
        expandedRows: {},
        openSliceRows: { "row-other": true },
        fixedRowHeight: 32,
        rowGap: 1,
        workspaceRoot: "/repo",
      }),
    ).toBeUndefined();
  });

  it("renders omitted 0-line deferred slices cleanly and navigates Open file to start_line", () => {
    const deferredSlices = [
      {
        key: JSON.stringify([0, "/repo", "src/handlers.ts", 1181, null, null, null, null]),
        rawPath: "src/handlers.ts",
        displayPath: "src/handlers.ts",
        chipSuffix: ":1181",
        chipLabel: "src/handlers.ts:1181",
        cwd: "/repo",
        startLine: 1181,
      },
    ];

    for (const endLine of [0, 1180]) {
      harness.navigate.mockReset();
      harness.readFileSlice.mockReset();
      harness.readFileSlice.mockReturnValue(
        Atom.make(
          AsyncResult.success(
            makeSliceResult({
              status: "ok",
              exists: true,
              resolvedRelativePath: "src/handlers.ts",
              startLine: 1181,
              endLine,
              totalLines: 3829,
              contents: "",
            }),
          ),
        ),
      );

      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <EcWsReadSlicePreview
            environmentId={ENV_ID}
            threadId={THREAD_ID}
            slices={deferredSlices}
            toolCallTimestampMs={1_700_000_000_000}
          />,
        );
      });

      expect(container.textContent).toContain("src/handlers.ts:1181");
      expect(container.textContent).not.toContain("1181-1180");

      const chip = container.querySelector("button")!;
      act(() => chip.click());

      expect(harness.readFileSlice).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            cwd: "/repo",
            path: "src/handlers.ts",
            startLine: 1181,
          }),
        }),
      );
      expect(container.textContent).toContain("src/handlers.ts:1181");
      expect(container.textContent).not.toContain("1181-1180");
      expect(container.textContent).not.toContain("File is empty.");

      const copyBtn = [...container.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("Copy"),
      );
      expect(copyBtn?.disabled).toBe(true);

      const openFileBtn = [...container.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("Open file"),
      )!;
      act(() => openFileBtn.click());
      expect(harness.navigate).toHaveBeenCalledWith("ThreadFile", {
        environmentId: String(ENV_ID),
        threadId: String(THREAD_ID),
        path: ["src", "handlers.ts"],
        line: "1181",
        cwd: "/repo",
      });

      act(() => root.unmount());
      container.remove();
    }
  });
});
