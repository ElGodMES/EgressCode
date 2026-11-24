import {
  EnvironmentId,
  OrchestrationV2ConversationExport,
  ProjectReadFileError,
  ThreadId,
  type EditorId,
  type ProjectReadFileSliceInput,
  type ProjectReadFileSliceResult,
  type ScopedThreadRef,
} from "@egresscode/contracts";
import { parseEcWsReadSlicesFromWorkEntry } from "@egresscode/client-runtime/work-log/ec-ws-read-slices";
import {
  formatConversationExportJson,
  formatConversationExportMarkdown,
} from "@egresscode/shared/conversationExport";
import * as Schema from "effect/Schema";
import { Fragment, isValidElement, type Context, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const decodeConversationExport = Schema.decodeUnknownSync(OrchestrationV2ConversationExport);

interface MockQueryState {
  data: ProjectReadFileSliceResult | null;
  error: string | null;
  failure: unknown;
  isPending: boolean;
  isSuccess: boolean;
}

const hookRuntime = vi.hoisted(() => {
  let currentPath = "";
  let hookIndex = 0;
  let idCounter = 0;
  const states = new Map<string, unknown>();
  const refs = new Map<string, { current: unknown }>();
  const ids = new Map<string, string>();
  const effects = new Map<
    string,
    { deps: ReadonlyArray<unknown> | undefined; cleanup?: () => void }
  >();
  const contextValues = new Map<unknown, Array<unknown>>();

  return {
    reset() {
      currentPath = "";
      hookIndex = 0;
      idCounter = 0;
      for (const entry of effects.values()) {
        entry.cleanup?.();
      }
      states.clear();
      refs.clear();
      ids.clear();
      effects.clear();
      contextValues.clear();
    },
    withComponent<T>(path: string, render: () => T): T {
      const prevPath = currentPath;
      const prevIndex = hookIndex;
      currentPath = path;
      hookIndex = 0;
      try {
        return render();
      } finally {
        currentPath = prevPath;
        hookIndex = prevIndex;
      }
    },
    pushContext(ctx: unknown, value: unknown) {
      let stack = contextValues.get(ctx);
      if (!stack) {
        stack = [];
        contextValues.set(ctx, stack);
      }
      stack.push(value);
    },
    popContext(ctx: unknown) {
      contextValues.get(ctx)?.pop();
    },
    pruneUnmounted(mountedPaths: ReadonlySet<string>) {
      for (const [key, entry] of effects.entries()) {
        const owner = key.slice(0, key.lastIndexOf("#"));
        if (!mountedPaths.has(owner)) {
          entry.cleanup?.();
          effects.delete(key);
        }
      }
      for (const key of states.keys()) {
        const owner = key.slice(0, key.lastIndexOf("#"));
        if (!mountedPaths.has(owner)) {
          states.delete(key);
        }
      }
      for (const key of refs.keys()) {
        const owner = key.slice(0, key.lastIndexOf("#"));
        if (!mountedPaths.has(owner)) {
          refs.delete(key);
        }
      }
      for (const key of ids.keys()) {
        const owner = key.slice(0, key.lastIndexOf("#"));
        if (!mountedPaths.has(owner)) {
          ids.delete(key);
        }
      }
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const key = `${currentPath}#${hookIndex++}`;
      if (!states.has(key)) {
        states.set(key, typeof initial === "function" ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states.get(key) as T;
        states.set(key, typeof next === "function" ? (next as (p: T) => T)(prev) : next);
      };
      return [states.get(key) as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const key = `${currentPath}#${hookIndex++}`;
      let ref = refs.get(key);
      if (!ref) {
        ref = { current: initial };
        refs.set(key, ref);
      }
      return ref as { current: T };
    },
    useId(): string {
      const key = `${currentPath}#${hookIndex++}`;
      let id = ids.get(key);
      if (!id) {
        id = `slice-preview-${++idCounter}`;
        ids.set(key, id);
      }
      return id;
    },
    useEffect(effect: () => void | (() => void), deps?: ReadonlyArray<unknown>) {
      const key = `${currentPath}#${hookIndex++}`;
      const previous = effects.get(key);
      const changed =
        !previous ||
        deps === undefined ||
        previous.deps === undefined ||
        deps.length !== previous.deps.length ||
        deps.some((dep, idx) => !Object.is(dep, previous.deps?.[idx]));
      if (changed) {
        previous?.cleanup?.();
        const cleanup = effect();
        effects.set(key, { deps, ...(typeof cleanup === "function" ? { cleanup } : {}) });
      }
    },
    use<T>(context: Context<T>): T {
      const stack = contextValues.get(context);
      if (stack && stack.length > 0) {
        return stack[stack.length - 1] as T;
      }
      return (context as unknown as { _currentValue: T })._currentValue;
    },
  };
});

const mocks = vi.hoisted(() => ({
  readFileSlice:
    vi.fn<
      (request: { environmentId: EnvironmentId; input: ProjectReadFileSliceInput }) => object
    >(),
  queryResponseByInput: new Map<string, MockQueryState>(),
  defaultQueryState: {
    data: null,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: false,
  } as MockQueryState,
  canReadFiles: true,
  fileAccessPending: false,
  fileAccessError: null as string | null,
  canOperateHost: true,
  availableEditors: ["vscode"] as ReadonlyArray<EditorId>,
  openInPreferredEditor: vi.fn<(targetPath: string) => Promise<unknown>>(),
  openFileInRightPanel:
    vi.fn<(ref: ScopedThreadRef, relativePath: string, line?: number) => void>(),
  copyToClipboard: vi.fn<(value: string) => void>(),
  isCopied: false,
}));

function interpolateMessage(template: string, vars?: Record<string, unknown>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    key in vars ? String(vars[key]) : `{${key}}`,
  );
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    use: hookRuntime.use,
    useCallback: <T,>(cb: T) => cb,
    useEffect: hookRuntime.useEffect,
    useId: hookRuntime.useId,
    useLayoutEffect: hookRuntime.useEffect,
    useMemo: <T,>(factory: () => T) => factory(),
    useRef: hookRuntime.useRef,
    useState: hookRuntime.useState,
  };
});

vi.mock("gt-react", () => ({
  T: ({ children }: { children?: ReactNode }) => children ?? null,
  Var: ({ children }: { children?: ReactNode }) => children ?? null,
  msg: (template: string, vars?: Record<string, unknown>) => interpolateMessage(template, vars),
  useGT: () => (template: string, vars?: Record<string, unknown>) =>
    interpolateMessage(template, vars),
  useMessages: () => (message: string) => message,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ availableEditors: mocks.availableEditors }),
  useAtomRefresh: () => () => {},
}));

vi.mock("~/state/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/projects")>();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      readFileSlice: (request: {
        environmentId: EnvironmentId;
        input: ProjectReadFileSliceInput;
      }) => {
        mocks.readFileSlice(request);
        return { __sliceRequest: request };
      },
    },
  };
});

vi.mock("~/state/query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/query")>();
  return {
    ...actual,
    useEnvironmentQuery: (
      atom: { __sliceRequest?: { input: ProjectReadFileSliceInput } } | null,
    ) => {
      const key = atom?.__sliceRequest ? JSON.stringify(atom.__sliceRequest.input) : "";
      const state =
        mocks.queryResponseByInput.get(key) ??
        mocks.queryResponseByInput.get(atom?.__sliceRequest?.input.path ?? "") ??
        mocks.defaultQueryState;
      return {
        ...state,
        dataUpdatedAt: state.isSuccess ? 1 : 0,
        refresh: () => {},
      };
    },
  };
});

vi.mock("~/state/filesystem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/filesystem")>();
  return {
    ...actual,
    useFilesystemReadAccess: () => ({
      canReadFiles: mocks.canReadFiles,
      isPending: mocks.fileAccessPending,
      error: mocks.fileAccessError,
    }),
  };
});

vi.mock("~/state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: () => ({ __serverConfig: true }),
    },
  };
});

vi.mock("~/state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/session")>();
  return {
    ...actual,
    useEnvironmentScope: () => mocks.canOperateHost,
  };
});

vi.mock("~/editorPreferences", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/editorPreferences")>();
  return {
    ...actual,
    usePreferredEditor: (editors: ReadonlyArray<EditorId>) =>
      [editors[0] ?? null, () => {}] as const,
    useOpenInPreferredEditor: () => mocks.openInPreferredEditor,
  };
});

vi.mock("~/rightPanelStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/rightPanelStore")>();
  return {
    ...actual,
    useRightPanelStore: {
      ...actual.useRightPanelStore,
      getState: () => ({
        ...actual.useRightPanelStore.getState(),
        openFile: mocks.openFileInRightPanel,
      }),
    },
  };
});

vi.mock("~/hooks/useCopyToClipboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/hooks/useCopyToClipboard")>();
  return {
    ...actual,
    useCopyToClipboard: () => ({
      copyToClipboard: (value: string) => {
        mocks.copyToClipboard(value);
        mocks.isCopied = true;
      },
      isCopied: mocks.isCopied,
    }),
  };
});

vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => children ?? null,
  TooltipTrigger: ({
    render,
    children,
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
  }) => {
    if (isValidElement<Record<string, unknown>>(render)) {
      return {
        ...render,
        props: {
          ...render.props,
          children: children ?? render.props.children,
        },
      };
    }
    return children ?? null;
  },
  TooltipPopup: ({ children }: { children?: ReactNode }) => (
    <span data-testid="tooltip-popup">{children}</span>
  ),
}));

vi.mock("./PierreEntryIcon", () => ({
  PierreEntryIcon: ({ pathValue }: { pathValue: string }) => (
    <span data-testid="file-icon" data-path={pathValue} />
  ),
}));

vi.mock("../../state/entities", () => ({
  useThreadShell: () => null,
}));

vi.mock("../../assets/assetUrls", () => ({
  useAssetUrls: () => [],
}));

import { EcWsReadSlicePreview } from "./EcWsReadSlicePreview";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  WorkGroupViewCtx,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
  type TimelineWorkEntry,
  type WorkGroupViewState,
} from "./timelineRowContext";

interface RenderedNode {
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly children: ReadonlyArray<RenderedNode | string>;
  readonly parent: RenderedNode | null;
}

function renderTree(rootElement: ReactElement): RenderedNode {
  const mountedPaths = new Set<string>();

  function expand(
    node: ReactNode,
    path: string,
    parent: RenderedNode | null,
  ): Array<RenderedNode | string> {
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node === "string" || typeof node === "number") return [String(node)];
    if (Array.isArray(node)) {
      return node.flatMap((child, index) => expand(child, `${path}[${index}]`, parent));
    }
    if (!isValidElement<Record<string, unknown>>(node)) return [];

    const elementType = node.type as unknown;
    const keySuffix = node.key !== null ? `:${String(node.key)}` : "";

    if (elementType === Fragment) {
      return expand(node.props.children as ReactNode, `${path}/Fragment${keySuffix}`, parent);
    }

    if (
      typeof elementType === "object" &&
      elementType !== null &&
      "$$typeof" in elementType &&
      "_context" in elementType
    ) {
      const ctx = (elementType as { _context: unknown })._context;
      hookRuntime.pushContext(ctx, node.props.value);
      try {
        return expand(node.props.children as ReactNode, `${path}/Provider${keySuffix}`, parent);
      } finally {
        hookRuntime.popContext(ctx);
      }
    }

    if (
      typeof elementType === "object" &&
      elementType !== null &&
      "$$typeof" in elementType &&
      "Provider" in elementType
    ) {
      hookRuntime.pushContext(elementType, node.props.value);
      try {
        return expand(node.props.children as ReactNode, `${path}/Context${keySuffix}`, parent);
      } finally {
        hookRuntime.popContext(elementType);
      }
    }

    if (
      typeof elementType === "object" &&
      elementType !== null &&
      "type" in elementType &&
      typeof (elementType as { type: unknown }).type === "function"
    ) {
      const fn = (elementType as { type: (p: Record<string, unknown>) => ReactNode }).type;
      const compPath = `${path}/Memo(${fn.name || "anon"})${keySuffix}`;
      mountedPaths.add(compPath);
      const rendered = hookRuntime.withComponent(compPath, () => fn(node.props));
      return expand(rendered, compPath, parent);
    }

    if (typeof elementType === "function") {
      const fn = elementType as (p: Record<string, unknown>) => ReactNode;
      const compPath = `${path}/${fn.name || "anon"}${keySuffix}`;
      mountedPaths.add(compPath);
      const rendered = hookRuntime.withComponent(compPath, () => fn(node.props));
      return expand(rendered, compPath, parent);
    }

    if (typeof elementType === "string") {
      const renderedNode: {
        type: string;
        props: Record<string, unknown>;
        children: Array<RenderedNode | string>;
        parent: RenderedNode | null;
      } = {
        type: elementType,
        props: node.props,
        children: [],
        parent,
      };
      renderedNode.children = expand(
        node.props.children as ReactNode,
        `${path}/${elementType}${keySuffix}`,
        renderedNode,
      );
      return [renderedNode];
    }

    return [];
  }

  const rootNodes = expand(rootElement, "root", null);
  hookRuntime.pruneUnmounted(mountedPaths);
  return {
    type: "root",
    props: {},
    children: rootNodes,
    parent: null,
  };
}

function collectNodes(
  node: RenderedNode,
  predicate: (candidate: RenderedNode) => boolean,
): Array<RenderedNode> {
  const results: Array<RenderedNode> = [];
  const visit = (current: RenderedNode | string) => {
    if (typeof current === "string") return;
    if (predicate(current)) results.push(current);
    for (const child of current.children) visit(child);
  };
  visit(node);
  return results;
}

function textContent(node: RenderedNode | string): string {
  if (typeof node === "string") return node;
  return node.children.map(textContent).join("");
}

function dispatchBubblingEvent(
  target: RenderedNode,
  handlerName: "onClick" | "onKeyDown",
  extra: Record<string, unknown> = {},
) {
  let stopped = false;
  let defaultPrevented = false;
  let cursor: RenderedNode | null = target;
  while (cursor !== null) {
    const handler = cursor.props[handlerName];
    if (typeof handler === "function") {
      handler({
        ...extra,
        target,
        currentTarget: cursor,
        stopPropagation: () => {
          stopped = true;
        },
        preventDefault: () => {
          defaultPrevented = true;
        },
      });
    }
    if (stopped) break;
    cursor = cursor.parent;
  }
  return { stopped, defaultPrevented };
}

function triggerKeyboardButtonActivation(target: RenderedNode, key: "Enter" | " ") {
  const keyResult = dispatchBubblingEvent(target, "onKeyDown", { key });
  if (target.type === "button" && !keyResult.defaultPrevented) {
    dispatchBubblingEvent(target, "onClick");
  }
  return keyResult;
}

const environmentId = EnvironmentId.make("env-1");
const threadRef: ScopedThreadRef = {
  environmentId,
  threadId: ThreadId.make("thread-1"),
};

function makeSliceResult(
  overrides: Partial<ProjectReadFileSliceResult> = {},
): ProjectReadFileSliceResult {
  return {
    status: "ok",
    exists: true,
    resolvedRelativePath: "src/app.ts",
    startLine: 10,
    endLine: 12,
    totalLines: 100,
    clampedToEof: false,
    pastEof: false,
    truncated: false,
    contents: "const a = 1;\nconst b = 2;\nexport const c = a + b;",
    byteLength: 48,
    mtimeMs: 1_700_000_000_000,
    modifiedSinceRead: false,
    ...overrides,
  };
}

function makeEcWsReadWorkEntry(
  input: Record<string, unknown>,
  overrides: Partial<TimelineWorkEntry> = {},
): TimelineWorkEntry {
  return {
    id: "work-entry-1",
    createdAt: "2026-11-23T12:00:00.000Z",
    label: "Read workspace files",
    tone: "tool",
    itemType: "dynamic_tool",
    toolTitle: "ec_ws_read",
    toolData: { toolName: "ec_ws_read", input },
    ...overrides,
  } as TimelineWorkEntry;
}

function makeTimelineRowContext(
  overrides: Partial<TimelineRowSharedState> = {},
): TimelineRowSharedState {
  return {
    pendingApprovals: new Map(),
    respondingRequestIds: [],
    canOperateThread: true,
    onRespondToApproval: undefined,
    citationRequest: null,
    onReplyToResponse: undefined,
    listRef: { current: null },
    timestampFormat: "12-hour",
    routeThreadKey: "env-1:thread-1",
    threadRef,
    markdownCwd: "/repo",
    resolvedTheme: "dark",
    workspaceRoot: "/repo",
    skills: [],
    runs: [],
    activeThreadEnvironmentId: environmentId,
    onRevertToTurnCount: () => {},
    onUseArtifactTemplate: () => {},
    onSendAppMessage: undefined,
    onAppFullscreenChange: () => {},
    onRunShellCommand: undefined,
    findActive: false,
    onImageExpand: () => {},
    onOpenToolDiff: undefined,
    onOpenTurnDiff: undefined,
    renderHtmlRender: undefined,
    turnItemSource: undefined,
    onOpenThread: () => {},
    workflowOpening: null,
    onForkFromRun: undefined,
    onToggleTurnFold: () => {},
    onToggleAttemptFold: () => {},
    onFileOpen: () => {},
    onFileDownload: () => {},
    openPullRequest: () => {},
    onToggleWorkGroup: () => {},
    onToggleWorkEntry: () => {},
    onWorkEntryContentReady: () => {},
    onCancelWorktreeSetup: null,
    retryableWorkspacePreparationRunIds: new Set(),
    onRetryWorkspacePreparation: null,
    onWorktreeSetupWorkLocally: null,
    onOpenWorktreeSetupTerminal: null,
    workGroupViewState: {
      scrollPositions: new Map(),
      expandedEntries: new Set(),
    },
    ...overrides,
  };
}

const defaultActivityState: TimelineRowActivityState = {
  isWorking: false,
  isCompacting: false,
  isRevertingCheckpoint: false,
  awaitingUser: false,
  isPreparingWorktree: false,
  providerStartingLabel: null,
  latestRunId: null,
  backgroundWorktreeSetup: null,
  liveAnswerPreview: null,
};

beforeEach(() => {
  hookRuntime.reset();
  mocks.readFileSlice.mockReset();
  mocks.queryResponseByInput.clear();
  mocks.defaultQueryState = {
    data: null,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: false,
  };
  mocks.canReadFiles = true;
  mocks.fileAccessPending = false;
  mocks.fileAccessError = null;
  mocks.canOperateHost = true;
  mocks.availableEditors = ["vscode"];
  mocks.openInPreferredEditor.mockReset().mockResolvedValue(undefined);
  mocks.openFileInRightPanel.mockReset();
  mocks.copyToClipboard.mockReset();
  mocks.isCopied = false;
});

afterEach(() => {
  hookRuntime.reset();
});

describe("EcWsReadSlicePreview", () => {
  it("renders chips for reads[] (start_line+end_line, start_line+max_lines, symbol) with zero RPCs on mount", () => {
    const entry = makeEcWsReadWorkEntry({
      reads: [
        { path: "Access/Report/rptCartonLabel-Bulk.json", start_line: 1, end_line: 250 },
        { path: "src/app.ts", start_line: 10, max_lines: 40 },
        { path: "src/lib.rs", symbol: "parse_slice" },
      ],
    });
    const slices = parseEcWsReadSlicesFromWorkEntry(entry, { workspaceRoot: "/repo" });
    expect(slices).not.toBeNull();

    const tree = renderTree(
      <EcWsReadSlicePreview
        slices={slices!}
        environmentId={environmentId}
        threadRef={threadRef}
        resolvedTheme="dark"
        toolCallTimestampMs={1_700_000_100_000}
      />,
    );

    const buttons = collectNodes(tree, (n) => n.type === "button");
    expect(buttons).toHaveLength(3);
    expect(textContent(buttons[0]!)).toContain("Access/Report/rptCartonLabel-Bulk.json:1-250");
    expect(textContent(buttons[1]!)).toContain("src/app.ts:10-49");
    expect(textContent(buttons[2]!)).toContain("src/lib.rs#parse_slice");
    for (const button of buttons) {
      expect(button.props.type).toBe("button");
      expect(button.props.dir).toBe("ltr");
      expect(button.props["aria-expanded"]).toBe(false);
      expect(typeof button.props["aria-controls"]).toBe("string");
    }

    const tooltips = collectNodes(tree, (n) => n.props["data-testid"] === "tooltip-popup");
    expect(tooltips.map(textContent)).toEqual([
      "Access/Report/rptCartonLabel-Bulk.json:1-250",
      "src/app.ts:10-49",
      "src/lib.rs#parse_slice",
    ]);

    expect(mocks.readFileSlice).not.toHaveBeenCalled();
  });

  it("caps visible chips at 6 and expands remaining chips when +N more is clicked", () => {
    const entry = makeEcWsReadWorkEntry({
      reads: Array.from({ length: 8 }, (_, idx) => ({
        path: `src/file-${idx + 1}.ts`,
        start_line: 1,
        end_line: 20,
      })),
    });
    const slices = parseEcWsReadSlicesFromWorkEntry(entry, { workspaceRoot: "/repo" })!;
    const renderView = () =>
      renderTree(
        <EcWsReadSlicePreview
          slices={slices}
          environmentId={environmentId}
          threadRef={threadRef}
          resolvedTheme="dark"
          toolCallTimestampMs={undefined}
        />,
      );

    let tree = renderView();
    let buttons = collectNodes(tree, (n) => n.type === "button");
    expect(buttons).toHaveLength(7);
    const moreButton = buttons[6]!;
    expect(textContent(moreButton)).toContain("+2 more");

    dispatchBubblingEvent(moreButton, "onClick");
    tree = renderView();
    buttons = collectNodes(tree, (n) => n.type === "button");
    expect(buttons).toHaveLength(8);
    expect(textContent(buttons[7]!)).toContain("src/file-8.ts:1-20");
    expect(mocks.readFileSlice).not.toHaveBeenCalled();
  });

  it("lazily fetches on chip click, switches between chips, and closes when active chip is clicked again", () => {
    const entry = makeEcWsReadWorkEntry({
      reads: [
        { path: "src/app.ts", start_line: 10, end_line: 12 },
        { path: "src/lib.rs", symbol: "parse_slice", context_lines: 2 },
      ],
    });
    const slices = parseEcWsReadSlicesFromWorkEntry(entry, { workspaceRoot: "/repo" })!;
    mocks.queryResponseByInput.set("src/app.ts", {
      data: makeSliceResult(),
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
    });
    mocks.queryResponseByInput.set("src/lib.rs", {
      data: makeSliceResult({
        resolvedRelativePath: "src/lib.rs",
        startLine: 40,
        endLine: 41,
        contents: "fn parse_slice() {\n}",
        resolvedSymbolName: "parse_slice",
      }),
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
    });

    const onOpenChange = vi.fn();
    const renderView = () =>
      renderTree(
        <EcWsReadSlicePreview
          slices={slices}
          environmentId={environmentId}
          threadRef={threadRef}
          resolvedTheme="dark"
          toolCallTimestampMs={1_700_000_100_000}
          onOpenChange={onOpenChange}
        />,
      );

    let tree = renderView();
    expect(mocks.readFileSlice).not.toHaveBeenCalled();

    const firstChip = collectNodes(tree, (n) => n.type === "button")[0]!;
    dispatchBubblingEvent(firstChip, "onClick");
    tree = renderView();

    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(mocks.readFileSlice).toHaveBeenCalledTimes(1);
    expect(mocks.readFileSlice).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        cwd: "/repo",
        path: "src/app.ts",
        startLine: 10,
        endLine: 12,
        toolCallTimestampMs: 1_700_000_100_000,
      },
    });

    const chipButtonsAfterFirst = collectNodes(
      tree,
      (n) => n.type === "button" && n.props["aria-controls"] !== undefined,
    );
    expect(chipButtonsAfterFirst[0]!.props["aria-expanded"]).toBe(true);
    expect(chipButtonsAfterFirst[1]!.props["aria-expanded"]).toBe(false);
    expect(textContent(tree)).toContain("const a = 1;");

    dispatchBubblingEvent(chipButtonsAfterFirst[1]!, "onClick");
    tree = renderView();

    expect(mocks.readFileSlice).toHaveBeenCalledTimes(2);
    expect(mocks.readFileSlice).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        cwd: "/repo",
        path: "src/lib.rs",
        symbol: "parse_slice",
        contextLines: 2,
        toolCallTimestampMs: 1_700_000_100_000,
      },
    });
    expect(textContent(tree)).toContain("fn parse_slice()");
    expect(textContent(tree)).not.toContain("const a = 1;");

    const secondChipActive = collectNodes(
      tree,
      (n) => n.type === "button" && n.props["aria-expanded"] === true,
    )[0]!;
    dispatchBubblingEvent(secondChipActive, "onClick");
    tree = renderView();

    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(textContent(tree)).not.toContain("fn parse_slice()");
    expect(mocks.readFileSlice).toHaveBeenCalledTimes(2);
  });

  it("handles keyboard Enter/Space activation in SimpleWorkEntryRow without toggling parent WorkLogRow and syncs group height", () => {
    const workEntry = makeEcWsReadWorkEntry({
      reads: [{ path: "src/app.ts", start_line: 10, end_line: 12 }],
    });
    mocks.queryResponseByInput.set("src/app.ts", {
      data: makeSliceResult(),
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
    });
    const groupState: WorkGroupViewState = {
      scrollPositions: new Map(),
      expandedEntries: new Set(),
    };
    const onGroupToggleEntry = vi.fn();
    const onGroupContentReady = vi.fn();
    const ctx = makeTimelineRowContext();

    const renderRow = () =>
      renderTree(
        <TimelineRowCtx value={ctx}>
          <TimelineRowActivityCtx value={defaultActivityState}>
            <WorkGroupViewCtx
              value={{
                state: groupState,
                viewedImages: [],
                onToggleEntry: onGroupToggleEntry,
                onContentReady: onGroupContentReady,
              }}
            >
              <SimpleWorkEntryRow workEntry={workEntry} workspaceRoot="/repo" />
            </WorkGroupViewCtx>
          </TimelineRowActivityCtx>
        </TimelineRowCtx>,
      );

    let tree = renderRow();
    expect(mocks.readFileSlice).not.toHaveBeenCalled();

    const parentRow = collectNodes(
      tree,
      (n) => n.props["data-work-entry-id"] === "work-entry-1",
    )[0]!;
    expect(parentRow.props["aria-expanded"]).toBe(false);

    const chip = collectNodes(
      tree,
      (n) => n.type === "button" && n.props["aria-controls"] !== undefined,
    )[0]!;

    triggerKeyboardButtonActivation(chip, "Enter");
    tree = renderRow();

    const parentRowAfterEnter = collectNodes(
      tree,
      (n) => n.props["data-work-entry-id"] === "work-entry-1",
    )[0]!;
    expect(parentRowAfterEnter.props["aria-expanded"]).toBe(false);
    expect(groupState.expandedEntries.has("work-entry-1")).toBe(true);
    expect(onGroupContentReady).toHaveBeenCalledWith("work-entry-1");

    const activeChip = collectNodes(
      tree,
      (n) => n.type === "button" && n.props["aria-expanded"] === true,
    )[0]!;
    triggerKeyboardButtonActivation(activeChip, " ");
    tree = renderRow();

    const parentRowAfterSpace = collectNodes(
      tree,
      (n) => n.props["data-work-entry-id"] === "work-entry-1",
    )[0]!;
    expect(parentRowAfterSpace.props["aria-expanded"]).toBe(false);
    expect(groupState.expandedEntries.has("work-entry-1")).toBe(false);
  });

  it("renders line numbers starting at startLine, Copy raw contents, Open in editor, freshness badges, and clampedToEof", () => {
    const entry = makeEcWsReadWorkEntry({
      path: "src/app.ts",
      start_line: 10,
      end_line: 250,
    });
    const slices = parseEcWsReadSlicesFromWorkEntry(entry, { workspaceRoot: "/repo" })!;
    mocks.queryResponseByInput.set("src/app.ts", {
      data: makeSliceResult({
        startLine: 10,
        endLine: 12,
        totalLines: 12,
        clampedToEof: true,
        modifiedSinceRead: false,
      }),
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
    });

    const renderView = () =>
      renderTree(
        <EcWsReadSlicePreview
          slices={slices}
          environmentId={environmentId}
          threadRef={threadRef}
          workspaceRoot="/repo"
          resolvedTheme="dark"
          toolCallTimestampMs={1_700_000_100_000}
        />,
      );

    let tree = renderView();
    const chip = collectNodes(tree, (n) => n.type === "button")[0]!;
    dispatchBubblingEvent(chip, "onClick");
    tree = renderView();

    const fullText = textContent(tree);
    expect(fullText).toContain("src/app.ts:10-12");
    expect(fullText).toContain("Current file on disk");
    expect(fullText).toContain("Clamped to line 12");

    const rows = collectNodes(tree, (n) => n.type === "tr");
    expect(rows).toHaveLength(3);
    const gutterCells = rows.map((row) => collectNodes(row, (n) => n.type === "td")[0]!);
    expect(gutterCells.map(textContent)).toEqual(["10", "11", "12"]);
    expect(String(gutterCells[0]!.props.className)).toContain("select-none");
    expect(String(gutterCells[0]!.props.className)).toContain("tabular-nums");

    const copyButton = collectNodes(
      tree,
      (n) => n.type === "button" && textContent(n).includes("Copy"),
    )[0]!;
    dispatchBubblingEvent(copyButton, "onClick");
    expect(mocks.copyToClipboard).toHaveBeenCalledWith(
      "const a = 1;\nconst b = 2;\nexport const c = a + b;",
    );

    tree = renderView();
    expect(textContent(tree)).toContain("Copied");

    const openEditorButton = collectNodes(
      tree,
      (n) => n.type === "button" && textContent(n).includes("Open in"),
    )[0]!;
    dispatchBubblingEvent(openEditorButton, "onClick");
    expect(mocks.openInPreferredEditor).toHaveBeenCalledWith("/repo/src/app.ts:10");

    // Verify Modified since read badge and web Open file fallback when no host editor is available
    mocks.availableEditors = [];
    mocks.queryResponseByInput.set("src/app.ts", {
      data: makeSliceResult({ modifiedSinceRead: true, startLine: 10, endLine: 12 }),
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
    });
    tree = renderView();
    expect(textContent(tree)).toContain("Modified since read");

    const openFileButton = collectNodes(
      tree,
      (n) => n.type === "button" && textContent(n).includes("Open file"),
    )[0]!;
    dispatchBubblingEvent(openFileButton, "onClick");
    expect(mocks.openFileInRightPanel).toHaveBeenCalledWith(threadRef, "src/app.ts", 10);
  });

  it("keeps Open in Editor targeting slice.cwd while hiding thread-scoped Open in Files for cross-root slices and normalizing Windows roots", () => {
    const crossRootEntry = makeEcWsReadWorkEntry({
      root: "/other-repo",
      path: "src/lib.ts",
      start_line: 10,
      end_line: 12,
    });
    const crossRootSlices = parseEcWsReadSlicesFromWorkEntry(crossRootEntry, {
      workspaceRoot: "/repo",
    })!;
    mocks.queryResponseByInput.set("src/lib.ts", {
      data: makeSliceResult({
        resolvedRelativePath: "src/lib.ts",
        startLine: 10,
        endLine: 12,
      }),
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
    });

    const renderCrossRoot = () =>
      renderTree(
        <EcWsReadSlicePreview
          slices={crossRootSlices}
          environmentId={environmentId}
          threadRef={threadRef}
          workspaceRoot="/repo"
          resolvedTheme="dark"
          toolCallTimestampMs={1_700_000_100_000}
        />,
      );

    let tree = renderCrossRoot();
    const chip = collectNodes(tree, (n) => n.type === "button")[0]!;
    dispatchBubblingEvent(chip, "onClick");
    tree = renderCrossRoot();

    // Host editor action still opens the exact cross-root target.
    const openEditorButton = collectNodes(
      tree,
      (n) => n.type === "button" && textContent(n).includes("Open in"),
    )[0]!;
    dispatchBubblingEvent(openEditorButton, "onClick");
    expect(mocks.openInPreferredEditor).toHaveBeenCalledWith("/other-repo/src/lib.ts:10");

    // Thread-scoped Open in Files icon button must NOT render for a different workspace root.
    const openInFilesIconButtons = collectNodes(
      tree,
      (n) => n.type === "button" && n.props["aria-label"] === "Open in Files",
    );
    expect(openInFilesIconButtons).toHaveLength(0);

    // Without a host editor, Open file fallback must also NOT render for a different workspace root.
    mocks.availableEditors = [];
    tree = renderCrossRoot();
    const openFileButtons = collectNodes(
      tree,
      (n) => n.type === "button" && textContent(n).includes("Open file"),
    );
    expect(openFileButtons).toHaveLength(0);
    expect(mocks.openFileInRightPanel).not.toHaveBeenCalled();

    // Equivalent Windows roots differing only in drive-letter case and slash direction still match.
    hookRuntime.reset();
    mocks.openFileInRightPanel.mockReset();
    const winEntry = makeEcWsReadWorkEntry({
      root: "c:/Github/Repo/",
      path: "src/win.ts",
      start_line: 4,
      end_line: 6,
    });
    const winSlices = parseEcWsReadSlicesFromWorkEntry(winEntry, {
      workspaceRoot: "C:\\Github\\Repo",
    })!;
    mocks.queryResponseByInput.set("src/win.ts", {
      data: makeSliceResult({
        resolvedRelativePath: "src/win.ts",
        startLine: 4,
        endLine: 6,
      }),
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
    });
    const renderWin = () =>
      renderTree(
        <EcWsReadSlicePreview
          slices={winSlices}
          environmentId={environmentId}
          threadRef={threadRef}
          workspaceRoot={"C:\\Github\\Repo"}
          resolvedTheme="dark"
          toolCallTimestampMs={1_700_000_100_000}
        />,
      );
    let winTree = renderWin();
    const winChip = collectNodes(winTree, (n) => n.type === "button")[0]!;
    dispatchBubblingEvent(winChip, "onClick");
    winTree = renderWin();
    const winOpenFileButton = collectNodes(
      winTree,
      (n) => n.type === "button" && textContent(n).includes("Open file"),
    )[0]!;
    dispatchBubblingEvent(winOpenFileButton, "onClick");
    expect(mocks.openFileInRightPanel).toHaveBeenCalledWith(threadRef, "src/win.ts", 4);
  });

  it("renders graceful non-fatal inline states for loading, missing, binary, too_large, symbol_not_found, past_eof, empty, no-access, and RPC errors", () => {
    const renderOpenedState = (
      entryInput: Record<string, unknown>,
      queryState: MockQueryState,
      options: { workspaceRoot?: string; canReadFiles?: boolean; isGuestView?: boolean } = {},
    ) => {
      hookRuntime.reset();
      mocks.readFileSlice.mockReset();
      mocks.queryResponseByInput.clear();
      mocks.openInPreferredEditor.mockReset();
      mocks.openFileInRightPanel.mockReset();
      mocks.canReadFiles = options.canReadFiles ?? true;
      mocks.availableEditors = [];
      const entry = makeEcWsReadWorkEntry(entryInput);
      const slices = parseEcWsReadSlicesFromWorkEntry(entry, {
        workspaceRoot: options.workspaceRoot,
      })!;
      mocks.defaultQueryState = queryState;
      const run = () =>
        renderTree(
          <EcWsReadSlicePreview
            slices={slices}
            environmentId={environmentId}
            threadRef={threadRef}
            workspaceRoot={options.workspaceRoot}
            resolvedTheme="dark"
            toolCallTimestampMs={1_700_000_100_000}
            isGuestView={options.isGuestView}
          />,
        );
      let tree = run();
      const chip = collectNodes(tree, (n) => n.type === "button")[0]!;
      dispatchBubblingEvent(chip, "onClick");
      tree = run();
      return tree;
    };

    const loadingTree = renderOpenedState(
      { path: "src/app.ts", start_line: 1, end_line: 10 },
      { data: null, error: null, failure: null, isPending: true, isSuccess: false },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(loadingTree)).toContain("Loading preview...");
    expect(collectNodes(loadingTree, (n) => n.props["aria-busy"] === true).length).toBeGreaterThan(
      0,
    );

    const missingRootTree = renderOpenedState(
      { path: "src/app.ts", start_line: 1, end_line: 10 },
      {
        data: makeSliceResult({
          status: "missing_root",
          exists: false,
          endLine: 0,
          totalLines: 0,
          contents: "",
        }),
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
      },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(missingRootTree)).toContain(
      "Source worktree or file is no longer available on disk.",
    );
    expect(
      collectNodes(missingRootTree, (n) => n.type === "button" && textContent(n).includes("Open")),
    ).toHaveLength(0);

    const missingFileTree = renderOpenedState(
      { path: "src/deleted.ts", start_line: 1, end_line: 10 },
      {
        data: makeSliceResult({
          status: "missing_file",
          exists: false,
          resolvedRelativePath: "src/deleted.ts",
          endLine: 0,
          totalLines: 0,
          contents: "",
        }),
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
      },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(missingFileTree)).toContain(
      "Source worktree or file is no longer available on disk.",
    );

    // binary_file (Open action enabled)
    const binaryTree = renderOpenedState(
      { path: "assets/logo.png", start_line: 1, end_line: 10 },
      {
        data: makeSliceResult({
          status: "binary_file",
          exists: true,
          resolvedRelativePath: "assets/logo.png",
          endLine: 0,
          totalLines: 0,
          contents: "",
        }),
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
      },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(binaryTree)).toContain("Binary file: text preview unavailable.");
    const binaryOpen = collectNodes(
      binaryTree,
      (n) => n.type === "button" && textContent(n).includes("Open file"),
    )[0]!;
    dispatchBubblingEvent(binaryOpen, "onClick");
    expect(mocks.openFileInRightPanel).toHaveBeenCalledWith(threadRef, "assets/logo.png", 1);

    // too_large (Open action enabled)
    const tooLargeTree = renderOpenedState(
      { path: "data/huge.json", start_line: 1, end_line: 10 },
      {
        data: makeSliceResult({
          status: "too_large",
          exists: true,
          resolvedRelativePath: "data/huge.json",
          endLine: 0,
          totalLines: 0,
          contents: "",
        }),
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
      },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(tooLargeTree)).toContain("File exceeds the inline preview size limit.");
    expect(
      collectNodes(
        tooLargeTree,
        (n) => n.type === "button" && textContent(n).includes("Open file"),
      ),
    ).toHaveLength(1);

    // symbol_not_found (Open action at line 1)
    const symbolTree = renderOpenedState(
      { path: "src/app.ts", symbol: "missingFn" },
      {
        data: makeSliceResult({
          status: "symbol_not_found",
          exists: true,
          resolvedRelativePath: "src/app.ts",
          startLine: 1,
          endLine: 0,
          totalLines: 50,
          contents: "",
          symbolNotFound: true,
        }),
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
      },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(symbolTree)).toContain(
      'Symbol "missingFn" was not found in the current file.',
    );
    const symbolOpen = collectNodes(
      symbolTree,
      (n) => n.type === "button" && textContent(n).includes("Open file"),
    )[0]!;
    dispatchBubblingEvent(symbolOpen, "onClick");
    expect(mocks.openFileInRightPanel).toHaveBeenCalledWith(threadRef, "src/app.ts", 1);

    // past_eof (Modified since read badge + Open action at line 1)
    const pastEofTree = renderOpenedState(
      { path: "src/app.ts", start_line: 200, end_line: 250 },
      {
        data: makeSliceResult({
          status: "past_eof",
          exists: true,
          resolvedRelativePath: "src/app.ts",
          startLine: 200,
          endLine: 0,
          totalLines: 42,
          pastEof: true,
          contents: "",
          modifiedSinceRead: true,
        }),
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
      },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(pastEofTree)).toContain(
      "Requested lines are past the end of the current file (42 lines).",
    );
    expect(textContent(pastEofTree)).toContain("Modified since read");
    const pastEofOpen = collectNodes(
      pastEofTree,
      (n) => n.type === "button" && textContent(n).includes("Open file"),
    )[0]!;
    dispatchBubblingEvent(pastEofOpen, "onClick");
    expect(mocks.openFileInRightPanel).toHaveBeenCalledWith(threadRef, "src/app.ts", 1);

    // Empty file
    const emptyTree = renderOpenedState(
      { path: "src/empty.ts", start_line: 1, end_line: 10 },
      {
        data: makeSliceResult({
          status: "ok",
          exists: true,
          resolvedRelativePath: "src/empty.ts",
          startLine: 1,
          endLine: 0,
          totalLines: 0,
          contents: "",
        }),
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
      },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(emptyTree)).toContain("File is empty.");

    // RPC error (ProjectReadFileError)
    const rpcError = new ProjectReadFileError({
      cwd: "/repo",
      relativePath: "../secret.txt",
      failure: "workspace_path_outside_root",
    });
    const errorTree = renderOpenedState(
      { path: "../secret.txt", start_line: 1, end_line: 10 },
      {
        data: null,
        error: rpcError.message,
        failure: rpcError,
        isPending: false,
        isSuccess: false,
      },
      { workspaceRoot: "/repo" },
    );
    expect(textContent(errorTree)).toContain(rpcError.message);

    // Missing cwd / !canReadFiles -> zero RPC calls
    const deniedTree = renderOpenedState(
      { path: "src/app.ts", start_line: 1, end_line: 10 },
      { data: null, error: null, failure: null, isPending: false, isSuccess: false },
      { workspaceRoot: "/repo", canReadFiles: false },
    );
    expect(mocks.readFileSlice).not.toHaveBeenCalled();
    expect(textContent(deniedTree)).toContain("file access");
  });

  it("keeps conversation JSON and Markdown exports unchanged while a slice preview is open", () => {
    const exportPayload = decodeConversationExport({
      schemaVersion: 1,
      exportedAt: "2026-11-23T12:05:00.000Z",
      environmentId: "env-1",
      thread: {
        threadId: "thread-1",
        title: "Slice preview export check",
        projectId: "project-1",
        projectTitle: "EgressCode",
        workspaceRoot: "/repo",
        worktreePath: null,
        branch: null,
        providerInstanceId: "claude",
        modelSelection: {
          instanceId: "claude",
          model: "sonnet",
          options: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        lineage: { rootThreadId: "thread-1", parentThreadId: null, relationshipToParent: null },
        createdAt: "2026-11-23T12:00:00.000Z",
        updatedAt: "2026-11-23T12:01:00.000Z",
        turns: [
          {
            runId: "run-1",
            status: "completed",
            requestedAt: "2026-11-23T12:00:00.000Z",
            startedAt: "2026-11-23T12:00:01.000Z",
            completedAt: "2026-11-23T12:00:05.000Z",
            items: [
              {
                id: "item-1",
                threadId: "thread-1",
                runId: "run-1",
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "ec_ws_read",
                startedAt: "2026-11-23T12:00:01.000Z",
                completedAt: "2026-11-23T12:00:02.000Z",
                updatedAt: "2026-11-23T12:00:02.000Z",
                type: "dynamic_tool",
                toolName: "ec_ws_read",
                input: { path: "src/app.ts", start_line: 10, end_line: 12 },
                output: null,
              },
            ],
          },
        ],
      },
      teamWorkspace: null,
    });

    const jsonBefore = formatConversationExportJson(exportPayload);
    const mdBefore = formatConversationExportMarkdown(exportPayload);

    const workEntry = makeEcWsReadWorkEntry({
      path: "src/app.ts",
      start_line: 10,
      end_line: 12,
    });
    const entrySnapshotBefore = JSON.stringify(workEntry);

    mocks.queryResponseByInput.set("src/app.ts", {
      data: makeSliceResult({
        contents: "SENSITIVE_LIVE_DISK_CONTENT_NOT_IN_EXPORT",
      }),
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
    });

    const slices = parseEcWsReadSlicesFromWorkEntry(workEntry, { workspaceRoot: "/repo" })!;
    const renderView = () =>
      renderTree(
        <EcWsReadSlicePreview
          slices={slices}
          environmentId={environmentId}
          threadRef={threadRef}
          resolvedTheme="dark"
          toolCallTimestampMs={1_700_000_100_000}
        />,
      );

    let tree = renderView();
    const chip = collectNodes(tree, (n) => n.type === "button")[0]!;
    dispatchBubblingEvent(chip, "onClick");
    tree = renderView();
    expect(textContent(tree)).toContain("SENSITIVE_LIVE_DISK_CONTENT_NOT_IN_EXPORT");

    const jsonWhileOpen = formatConversationExportJson(exportPayload);
    const mdWhileOpen = formatConversationExportMarkdown(exportPayload);

    expect(jsonWhileOpen).toBe(jsonBefore);
    expect(mdWhileOpen).toBe(mdBefore);
    expect(jsonWhileOpen).not.toContain("SENSITIVE_LIVE_DISK_CONTENT_NOT_IN_EXPORT");
    expect(mdWhileOpen).not.toContain("SENSITIVE_LIVE_DISK_CONTENT_NOT_IN_EXPORT");
    expect(JSON.stringify(workEntry)).toBe(entrySnapshotBefore);
  });

  it("renders omitted 0-line deferred slices cleanly and opens files at start_line", () => {
    mocks.availableEditors = [];
    const workEntry = {
      id: "work-entry-omitted",
      createdAt: "2026-11-23T12:00:00.000Z",
      label: "Read workspace files",
      tone: "tool",
      itemType: "dynamic_tool",
      toolTitle: "eccode.ec_ws_read",
      detail:
        "src/handlers.ts [omitted: batch output cap reached; re-read with start_line=1181] (typescript, 130000B, 3829 lines)",
    } as TimelineWorkEntry;
    const deferredSlices = parseEcWsReadSlicesFromWorkEntry(workEntry, {
      workspaceRoot: "/repo",
    })!;
    expect(deferredSlices).toHaveLength(1);
    expect(deferredSlices[0]).toMatchObject({
      displayPath: "src/handlers.ts",
      startLine: 1181,
      chipSuffix: ":1181",
      chipLabel: "src/handlers.ts:1181",
      cwd: "/repo",
    });
    expect(deferredSlices[0]?.endLine).toBeUndefined();

    for (const endLine of [0, 1180]) {
      hookRuntime.reset();
      mocks.readFileSlice.mockReset();
      mocks.queryResponseByInput.clear();
      mocks.openFileInRightPanel.mockReset();
      mocks.queryResponseByInput.set("src/handlers.ts", {
        data: makeSliceResult({
          status: "ok",
          exists: true,
          resolvedRelativePath: "src/handlers.ts",
          startLine: 1181,
          endLine,
          totalLines: 3829,
          contents: "",
        }),
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
      });

      const renderView = () =>
        renderTree(
          <EcWsReadSlicePreview
            slices={deferredSlices}
            environmentId={environmentId}
            threadRef={threadRef}
            workspaceRoot="/repo"
            resolvedTheme="dark"
            toolCallTimestampMs={1_700_000_100_000}
          />,
        );

      let tree = renderView();
      expect(textContent(tree)).toContain("src/handlers.ts:1181");
      expect(textContent(tree)).not.toContain("1181-1180");

      const chip = collectNodes(tree, (n) => n.type === "button")[0]!;
      dispatchBubblingEvent(chip, "onClick");
      tree = renderView();

      expect(mocks.readFileSlice).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            cwd: "/repo",
            path: "src/handlers.ts",
            startLine: 1181,
          }),
        }),
      );
      expect(mocks.readFileSlice.mock.calls[0]?.[0]?.input.endLine).toBeUndefined();
      expect(textContent(tree)).toContain("src/handlers.ts:1181");
      expect(textContent(tree)).not.toContain("File is empty.");
      expect(textContent(tree)).not.toContain("1181-1180");
      expect(
        collectNodes(tree, (n) => n.type === "button" && textContent(n).includes("Copy")),
      ).toHaveLength(0);

      const openFileButton = collectNodes(
        tree,
        (n) => n.type === "button" && textContent(n).includes("Open file"),
      )[0]!;
      dispatchBubblingEvent(openFileButton, "onClick");
      expect(mocks.openFileInRightPanel).toHaveBeenCalledWith(threadRef, "src/handlers.ts", 1181);
    }
  });
});
