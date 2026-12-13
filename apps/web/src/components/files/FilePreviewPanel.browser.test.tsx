import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import {
  EnvironmentId,
  ProjectReadFileError,
  ThreadId,
  type ProjectReadFileResult,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { StrictMode, type ComponentProps, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { isMacPlatform } from "~/lib/utils";
import {
  createWorkspaceFocusController,
  startWorkspaceFocus,
  workspaceAreaProps,
} from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  optimistic: null as ProjectReadFileResult | null,
  optimisticSaved: true,
  fileError: null as string | null,
  readError: null as ProjectReadFileError | null,
  isNotFile: false,
  canWriteFiles: true,
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
}));

vi.mock(import("@egresscode/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => state.canWriteFiles,
  useEnvironmentScope: () => state.canWriteFiles,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: () => state.assetUrl,
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((_key: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/page.html`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./MermaidFilePreview"), () => ({
  MermaidFilePreview: ({ text }: { text: string }) => (
    <div data-testid="mermaid-preview">{text}</div>
  ),
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: () => (
    <div role="tree">
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  ),
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string | null,
  ) => ({
    data:
      relativePath !== null && state.optimistic?.relativePath === relativePath
        ? state.optimistic
        : state.file,
    error: state.fileError,
    isPending: false,
    readError: state.readError,
    isNotFile: state.isNotFile,
    isFile: !state.isNotFile,
    refresh: vi.fn(),
  }),
  getOptimisticProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
  ) => (state.optimistic?.relativePath === relativePath ? state.optimistic : null),
  getUnsavedProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
  ) =>
    !state.optimisticSaved && state.optimistic?.relativePath === relativePath
      ? state.optimistic
      : null,
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
    state.optimisticSaved = false;
  },
  confirmProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    if (state.optimistic?.relativePath === relativePath) {
      if (state.optimistic.contents !== contents) return false;
      state.optimisticSaved = true;
    }
    return true;
  },
}));

import FilePreviewPanel from "./FilePreviewPanel";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = [
    "eccode.fileExplorerOpen",
    "eccode.renderMarkdown",
    "eccode.renderBrowserFile",
    "eccode.renderTable",
    "eccode.renderMermaid",
  ];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  localStorage.setItem(keys[2]!, "true");
  localStorage.setItem(keys[3]!, "true");
  localStorage.setItem(keys[4]!, "true");
  state.file = null;
  state.optimistic = null;
  state.optimisticSaved = true;
  state.fileError = null;
  state.readError = null;
  state.isNotFile = false;
  state.canWriteFiles = true;
  state.assetUrl = { _tag: "Loading" };
  state.openedBrowserUrls = [];
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(truncated: boolean, contents = "- [ ] Keep the rest of this file\n") {
  state.file = {
    relativePath: "tasks.md",
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview("tasks.md");
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  overrides: Partial<ComponentProps<typeof FilePreviewPanel>> = {},
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      relativePath={relativePath}
      threadRef={threadRef}
      composerDraftTarget={threadRef}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={null}
      revealRequestId={0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
      {...overrides}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("focuses the editor when a file row is clicked or activated with Enter", async () => {
    using _settings = setup();
    localStorage.setItem("eccode.fileExplorerOpen", "true");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>,
    );
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    // The explorer measures its parent row; a wrapper without a box would cap it at the minimum.
    await expect
      .element(screen.getByRole("separator", { name: "Resize file explorer" }))
      .toHaveAttribute("aria-valuemax", "560");
    const folderRow = screen.getByRole("treeitem", { name: "src" });
    const fileRow = screen.getByRole("treeitem", { name: "server.ts" });

    (folderRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(folderRow.element());

    await userEvent.click(fileRow);
    await vi.waitFor(editorHasFocus);

    (fileRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(editorHasFocus);
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });
});

describe("rendered Markdown task saves", () => {
  it("keeps a truncated read read-only without queuing a replacement", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(true));
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.readOnly).toBe(true);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(checkbox.checked).toBe(false);
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("still toggles and saves tasks from a complete read", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "tasks.md",
        contents: "- [x] Keep the rest of this file\n",
      },
    });
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("keeps an unchanged document mounted while its revision check reloads", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    state.assetUrl = { _tag: "Loading" };
    await screen.rerender(filePreview("report.docx", "mutation-1"));
    await screen.rerender(documentPreview("mutation-1", "revision-1"));

    expect(
      state.mintUrl,
      "a reloading revision check re-minted the document URL",
    ).toHaveBeenCalledOnce();
    expect(
      screen.container.contains(loaded),
      "a reloading revision check remounted the document",
    ).toBe(true);
  });

  it("reloads the document when its URL can no longer be minted", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    state.assetUrl = { _tag: "Failure" };
    await screen.rerender(filePreview("report.docx", "mutation-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("rendered Markdown select all", () => {
  it("selects only the rendered file, including after a task toggle", async () => {
    using _settings = setup();
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {markdownPreview(false, "- [ ] Task item\n\nRendered file body.\n")}
      </>,
    );
    const expectFileOnlySelection = async () => {
      await userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
      const selection = window.getSelection()?.toString() ?? "";
      expect(selection).toContain("Rendered file body.");
      expect(selection).not.toContain("Transcript text from the chat thread.");
    };

    await userEvent.click(screen.getByText("Rendered file body."));
    await expectFileOnlySelection();
    // A toggled checkbox keeps focus on an input inside the preview.
    await userEvent.click(screen.getByRole("checkbox"));
    await expectFileOnlySelection();
  });
});

describe("embedded editor actions and save status", () => {
  it("focuses the existing caret on Edit, flushes via Save now, preserves Mod+S/Mod+F/undo, and recovers focus cleanly", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });

    let resolveSave!: () => void;
    state.writeFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = () => resolve(AsyncResult.success(undefined));
        }),
    );

    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>,
    );
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };

    expect(focus.focus("panel")).toBe(true);
    await vi.waitFor(editorHasFocus);

    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("abconst server"));

    const saveNow = screen.getByRole("button", { name: "Save now" });
    await expect.element(saveNow).toBeVisible();
    expect(screen.getByRole("status").all()).toHaveLength(1);

    await userEvent.click(saveNow);
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(1));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saving…");
    expect(screen.getByRole("status").all()).toHaveLength(1);
    await vi.waitFor(editorHasFocus);

    resolveSave();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saved");
    expect(screen.getByRole("status").all()).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("c");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("abcconst server"));

    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const modSEvents: KeyboardEvent[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "s" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        modSEvents.push(event);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    using _modS = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };
    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    expect(modSEvents).toHaveLength(1);

    await userEvent.keyboard(`{${mod}>}z{/${mod}}`);
    await vi.waitFor(() => {
      const text = deepActiveElement()?.textContent ?? "";
      expect(text).toContain("const server = 1;");
      expect(text).not.toContain("abc");
    });

    await userEvent.keyboard(`{${mod}>}f{/${mod}}`);
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));
  });

  it("discards dismissed caret positions on a new line reveal", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });

    state.file = {
      relativePath: "reveal.ts",
      contents: "const first = 1;\nconst second = 2;\n",
      byteLength: 35,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    const panel = (revealLine: number | null, revealRequestId: number) => (
      <div style={{ width: 900 }}>
        <button type="button">Outside</button>
        <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
          <div data-right-panel-surface-content>
            {filePreview("reveal.ts", null, { revealLine, revealRequestId })}
          </div>
        </div>
      </div>
    );

    await using screen = await render(panel(null, 0));
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    await vi.waitFor(editorHasFocus);

    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("abconst first"));

    // Dismiss the editor by clicking outside, then issue a new reveal for line 2.
    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await screen.rerender(panel(2, 1));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("Z");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("Zconst second"));
  });

  it("recovers caret on Retry for direct typing and restores noncollapsed selections across Save now and Edit", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });

    let resolveRetry!: () => void;
    let resolveSelectionSave!: () => void;
    state.writeFile
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("disk full"))))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = () => resolve(AsyncResult.success(undefined));
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSelectionSave = () => resolve(AsyncResult.success(undefined));
          }),
      )
      .mockResolvedValue(AsyncResult.success(undefined));

    state.file = {
      relativePath: "retry.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("retry.ts")}</div>
      </div>,
    );
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };

    expect(focus.focus("panel")).toBe(true);
    await vi.waitFor(editorHasFocus);

    await userEvent.keyboard("ab");
    await userEvent.click(screen.getByRole("button", { name: "Save now" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Save failed");
    const retryButton = screen.getByRole("button", { name: "Retry" });
    await expect.element(retryButton).toBeVisible();
    await vi.waitFor(editorHasFocus);

    await userEvent.click(retryButton);
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(2));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saving…");
    await vi.waitFor(editorHasFocus);

    resolveRetry();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saved");

    // Type directly after recovered focus on Retry without clicking Edit or resetting focus.
    await userEvent.keyboard("d");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("abdconst server"));

    // Select backward over "abd" using keyboard, click Save now, and type directly after recovery.
    await userEvent.keyboard("{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}");
    await userEvent.click(screen.getByRole("button", { name: "Save now" }));
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(3));
    await vi.waitFor(editorHasFocus);
    resolveSelectionSave();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saved");

    await userEvent.keyboard("X");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("Xconst server"));

    // Select forward over "const", click Edit, and replace the restored range by typing.
    await userEvent.keyboard(
      "{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}",
    );
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("let");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("Xlet server"));
  });

  it.each([
    {
      relativePath: "page.html",
      contents: "<h1>Hello</h1>\n",
      expected: "<h1>Hello</h1>",
      sourceToggle: "Show HTML source",
      renderedToggle: "Show rendered page",
    },
    {
      relativePath: "notes.md",
      contents: "# Heading\n",
      expected: "# Heading",
      sourceToggle: "Show markdown source",
      renderedToggle: "Show rendered markdown",
    },
    {
      relativePath: "diagram.mmd",
      contents: "graph TD\nA-->B\n",
      expected: "graph TD",
      sourceToggle: "Show Mermaid source",
      renderedToggle: "Show rendered diagram",
    },
    {
      relativePath: "table.csv",
      contents: "a,b\n1,2\n",
      expected: "a,b",
      sourceToggle: "Show source",
      renderedToggle: "Show table",
    },
  ])(
    "switches rendered $relativePath to editable source on Edit source without duplicating Show source",
    async ({ relativePath, contents, expected, sourceToggle, renderedToggle }) => {
      using _settings = setup();
      await preloadHighlighter({
        themes: Object.values(DEFAULT_THEMES),
        langs: ["html", "markdown"],
      });
      state.file = {
        relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      const editorHasFocus = () =>
        expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

      await using screen = await render(filePreview(relativePath));
      const editSource = screen.getByRole("button", { name: "Edit source" });
      await expect.element(editSource).toBeVisible();
      expect(screen.getByRole("button", { name: sourceToggle }).query()).toBeNull();

      await userEvent.click(editSource);
      await vi.waitFor(editorHasFocus);
      await expect.element(screen.getByRole("button", { name: "Edit" })).toBeVisible();
      await expect.element(screen.getByRole("button", { name: renderedToggle })).toBeVisible();
      expect(deepActiveElement()?.textContent).toContain(expected);

      await userEvent.keyboard("!");
      await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain(`!${expected}`));
    },
  );

  it("keeps Show source available for read-only rendered previews", async () => {
    using _settings = setup();
    state.canWriteFiles = false;
    state.file = {
      relativePath: "readonly.csv",
      contents: "item,qty\nbolts,120\n",
      byteLength: 19,
      truncated: false,
    };

    await using screen = await render(filePreview("readonly.csv"));
    expect(screen.getByRole("button", { name: /^Edit( source)?$/ }).query()).toBeNull();
    const showSource = screen.getByRole("button", { name: "Show source" });
    await expect.element(showSource).toBeVisible();

    await userEvent.click(showSource);
    await expect.element(screen.getByRole("button", { name: "Show table" })).toBeVisible();
  });

  it("keeps a failed CSV save retryable after switching to rendered table and writes latest bytes once", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "inventory.csv",
      contents: "item,qty\nbolts,120\n",
      byteLength: 19,
      truncated: false,
    };
    let diskWritable = false;
    state.writeFile.mockImplementation(async () =>
      diskWritable
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail(new Error("read-only disk"))),
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    const saveStatus = () =>
      screen.container.querySelector<HTMLElement>("[data-surface-subheader] [role='status']");

    await using screen = await render(filePreview("inventory.csv"));
    await userEvent.click(screen.getByRole("button", { name: "Edit source" }));
    await vi.waitFor(editorHasFocus);

    await userEvent.keyboard("{ArrowDown}{End}5");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("bolts,1205"));

    await userEvent.click(screen.getByRole("button", { name: "Save now" }));
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(saveStatus()?.textContent).toBe("Save failed"));
    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Show table" }));
    await expect.element(screen.getByText("1205")).toBeVisible();
    expect(state.writeFile).toHaveBeenCalledTimes(1);
    expect(saveStatus()?.textContent).toBe("Save failed");
    const retry = screen.getByRole("button", { name: "Retry" });
    await expect.element(retry).toBeVisible();
    expect(screen.getByRole("button", { name: "Save now" }).query()).toBeNull();

    diskWritable = true;
    await userEvent.click(retry);
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(2));
    expect(state.writeFile).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "inventory.csv",
        contents: "item,qty\nbolts,1205\n",
      },
    });
    await vi.waitFor(() => expect(saveStatus()?.textContent).toBe("Saved"));
    expect(state.optimisticSaved).toBe(true);
  });

  it.each([
    {
      relativePath: "page.html",
      contents: "<h1>Hello</h1>\n",
      renderedToggle: "Show rendered page",
    },
    {
      relativePath: "diagram.mmd",
      contents: "graph TD\nA-->B\n",
      renderedToggle: "Show rendered diagram",
    },
  ])(
    "keeps Save now working after switching $relativePath back to rendered preview",
    async ({ relativePath, contents, renderedToggle }) => {
      using _settings = setup();
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["html"] });
      state.file = {
        relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      const editorHasFocus = () =>
        expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      const saveStatus = () =>
        screen.container.querySelector<HTMLElement>("[data-surface-subheader] [role='status']");

      await using screen = await render(filePreview(relativePath));
      await userEvent.click(screen.getByRole("button", { name: "Edit source" }));
      await vi.waitFor(editorHasFocus);
      await userEvent.keyboard("!");
      await vi.waitFor(() => expect(state.optimistic?.contents).toBe(`!${contents}`));

      await userEvent.click(screen.getByRole("button", { name: renderedToggle }));
      const saveNow = screen.getByRole("button", { name: "Save now" });
      await expect.element(saveNow).toBeVisible();
      expect(state.writeFile).not.toHaveBeenCalled();

      await userEvent.click(saveNow);
      await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(1));
      expect(state.writeFile).toHaveBeenCalledWith({
        environmentId,
        input: {
          cwd: "/workspace",
          relativePath,
          contents: `!${contents}`,
        },
      });
      await vi.waitFor(() => expect(saveStatus()?.textContent).toBe("Saved"));
    },
  );

  it("retains an unsaved draft when write access drops and recovers it when write access returns", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "perms.txt",
      contents: "initial\n",
      byteLength: 8,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    const saveStatus = () =>
      screen.container.querySelector<HTMLElement>("[data-surface-subheader] [role='status']");

    await using screen = await render(filePreview("perms.txt"));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("!");
    await vi.waitFor(() => expect(state.optimistic?.contents).toBe("!initial\n"));

    state.canWriteFiles = false;
    await screen.rerender(filePreview("perms.txt"));
    expect(screen.getByRole("button", { name: /^Edit( source)?$/ }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Save now" }).query()).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();

    state.canWriteFiles = true;
    await screen.rerender(filePreview("perms.txt"));
    const saveNow = screen.getByRole("button", { name: "Save now" });
    await expect.element(saveNow).toBeVisible();
    await userEvent.click(saveNow);
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(1));
    expect(state.writeFile).toHaveBeenCalledWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "perms.txt",
        contents: "!initial\n",
      },
    });
    await vi.waitFor(() => expect(saveStatus()?.textContent).toBe("Saved"));
  });

  it("preserves scroll position when Edit restores an offscreen noncollapsed selection in a long file", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 420 },
      (_, index) => `line ${String(index + 1).padStart(3, "0")} ${"alpha ".repeat(14)}target`,
    ).join("\n");
    state.file = {
      relativePath: "scroll.txt",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(
      <div
        {...workspaceAreaProps("panel", 1, "Workspace panel")}
        style={{ width: 520, height: 320, display: "flex", flexDirection: "column" }}
      >
        <div
          data-right-panel-surface-content
          style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
        >
          {filePreview("scroll.txt")}
        </div>
      </div>,
    );
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    await vi.waitFor(editorHasFocus);
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(2000));

    // Select the first word on line 1, scroll far away so line 1 is offscreen, then click Edit.
    await userEvent.keyboard("{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}");
    scroller()!.scrollTop = 1800;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBeGreaterThanOrEqual(1700));
    const scrollBeforeEdit = scroller()!.scrollTop;

    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    expect(Math.abs(scroller()!.scrollTop - scrollBeforeEdit)).toBeLessThanOrEqual(2);

    // Typing replaces the restored offscreen selection without having dropped it.
    await userEvent.keyboard("ROW");
    await vi.waitFor(() => expect(state.optimistic?.contents.startsWith("ROW 001 ")).toBe(true));
  });

  it("allows editing and saving an empty writable text file", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "empty.txt",
      contents: "",
      byteLength: 0,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(filePreview("empty.txt"));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("hello");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("hello"));

    await userEvent.click(screen.getByRole("button", { name: "Save now" }));
    await vi.waitFor(() =>
      expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: {
          cwd: "/workspace",
          relativePath: "empty.txt",
          contents: "hello",
        },
      }),
    );
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("shows Save failed and retries a failed rendered Markdown task save", async () => {
    using _settings = setup();
    state.writeFile
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("permission error"))))
      .mockResolvedValueOnce(AsyncResult.success(undefined));

    await using screen = await render(markdownPreview(false));
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await userEvent.click(checkbox);

    await userEvent.click(screen.getByRole("button", { name: "Save now" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Save failed");
    expect(state.optimistic?.contents).toBe("- [x] Keep the rest of this file\n");

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saved");
    expect(state.writeFile).toHaveBeenCalledTimes(2);
  });

  it("keeps one accessible status and keyboard-operable controls visible at 383px width", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });

    let resolveSave!: () => void;
    state.writeFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = () => resolve(AsyncResult.success(undefined));
        }),
    );
    state.file = {
      relativePath: "narrow.ts",
      contents: "export const narrow = true;\n",
      byteLength: 28,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(
      <div style={{ width: 383, display: "flex", flexDirection: "column" }}>
        {filePreview("narrow.ts")}
      </div>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("// ");

    const saveNow = screen.getByRole("button", { name: "Save now" });
    await expect.element(saveNow).toBeVisible();
    expect(screen.getByRole("status").all()).toHaveLength(1);

    const subheader = screen.container.querySelector<HTMLElement>("[data-surface-subheader]")!;
    const subheaderRect = subheader.getBoundingClientRect();
    expect(subheader.scrollWidth).toBeLessThanOrEqual(subheader.clientWidth + 1);
    for (const button of Array.from(subheader.querySelectorAll<HTMLButtonElement>("button"))) {
      const rect = button.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.right).toBeLessThanOrEqual(subheaderRect.right + 1);
    }

    (saveNow.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(1));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saving…");
    expect(screen.getByRole("status").all()).toHaveLength(1);

    resolveSave();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saved");
    expect(screen.getByRole("status").all()).toHaveLength(1);
  });

  it.each([
    {
      name: "loading file",
      relativePath: "loading.ts",
      setupCase: () => {
        state.file = null;
      },
    },
    {
      name: "read error",
      relativePath: "missing.ts",
      setupCase: () => {
        state.file = null;
        state.fileError = "File not found";
      },
    },
    {
      name: "binary file",
      relativePath: "archive.bin",
      setupCase: () => {
        state.file = null;
        state.readError = new ProjectReadFileError({
          cwd: "/workspace",
          relativePath: "archive.bin",
          failure: "binary_file",
        });
      },
    },
    {
      name: "document file",
      relativePath: "report.docx",
      setupCase: () => {
        state.file = null;
        state.assetUrl = {
          _tag: "Success",
          url: "/assets/report.docx",
          expiresAt: Number.MAX_SAFE_INTEGER,
          fileRevision: "rev-1",
        };
      },
    },
    {
      name: "pdf file",
      relativePath: "manual.pdf",
      setupCase: () => {
        state.file = {
          relativePath: "manual.pdf",
          contents: "%PDF-1.7",
          byteLength: 8,
          truncated: false,
        };
      },
    },
    {
      name: "media file",
      relativePath: "photo.png",
      setupCase: () => {
        state.file = null;
      },
    },
    {
      name: "truncated file",
      relativePath: "large.ts",
      setupCase: () => {
        state.file = {
          relativePath: "large.ts",
          contents: "const a = 1;\n",
          byteLength: 2_000_000,
          truncated: true,
        };
      },
    },
    {
      name: "host path",
      relativePath: "/etc/hosts",
      setupCase: () => {
        state.file = {
          relativePath: "/etc/hosts",
          contents: "127.0.0.1 localhost\n",
          byteLength: 20,
          truncated: false,
        };
      },
    },
    {
      name: "folder path",
      relativePath: "src",
      setupCase: () => {
        state.file = null;
        state.isNotFile = true;
      },
    },
    {
      name: "read-only connection",
      relativePath: "readonly.ts",
      setupCase: () => {
        state.canWriteFiles = false;
        state.file = {
          relativePath: "readonly.ts",
          contents: "export const ro = 1;\n",
          byteLength: 21,
          truncated: false,
        };
      },
    },
    {
      name: "attachment",
      relativePath: "attached.txt",
      attachment: {
        type: "file" as const,
        id: "att-1",
        name: "attached.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
      },
      setupCase: () => {
        state.file = {
          relativePath: "attached.txt",
          contents: "hello",
          byteLength: 5,
          truncated: false,
        };
      },
    },
  ])("hides write controls for $name", async ({ relativePath, attachment, setupCase }) => {
    using _settings = setup();
    setupCase();
    await using screen = await render(
      filePreview(relativePath, null, attachment ? { attachment } : {}),
    );
    expect(screen.getByRole("button", { name: /^Edit( source)?$/ }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Save now" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" }).query()).toBeNull();
  });

  it("preserves the editor, caret, undo history, focus anchor, and save queue through a transient refresh error and recovery", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });

    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };

    expect(focus.focus("panel")).toBe(true);
    await vi.waitFor(editorHasFocus);

    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("abconst server"));
    const editorBeforeError = deepActiveElement();
    await expect.element(screen.getByRole("button", { name: "Save now" })).toBeVisible();
    expect(state.writeFile).toHaveBeenCalledTimes(0);

    // Simulate a transient background refresh error while retained edited data is present.
    state.fileError = "Connection interrupted";
    await screen.rerender(panel());

    expect(deepActiveElement()).toBe(editorBeforeError);
    expect(screen.container.querySelector("[data-file-content-focus]")).not.toBeNull();
    await expect.element(screen.getByRole("button", { name: "Edit" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Save now" })).toBeVisible();
    expect(state.writeFile).toHaveBeenCalledTimes(0);

    await userEvent.keyboard("c");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("abcconst server"));

    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${mod}>}z{/${mod}}`);
    await vi.waitFor(() => {
      const text = deepActiveElement()?.textContent ?? "";
      expect(text).toContain("const server = 1;");
      expect(text).not.toContain("abc");
    });

    await userEvent.keyboard("d");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("d"));
    const expectedContents = state.optimistic?.contents;
    expect(expectedContents).toBeTruthy();

    // Recover from the transient refresh error; editor and save queue stay intact.
    state.fileError = null;
    await screen.rerender(panel());
    expect(deepActiveElement()).toBe(editorBeforeError);
    expect(state.writeFile).toHaveBeenCalledTimes(0);

    await userEvent.click(screen.getByRole("button", { name: "Save now" }));
    await vi.waitFor(() =>
      expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: {
          cwd: "/workspace",
          relativePath: "server.ts",
          contents: expectedContents,
        },
      }),
    );
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("hides write controls and stays read-only when retained content has a structural readError", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      relativePath: "outside.ts",
      contents: "const secret = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(filePreview("outside.ts"));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    expect(screen.container.querySelector("[data-file-content-focus]")).not.toBeNull();

    state.fileError = "The path resolves to a location outside the workspace.";
    state.readError = new ProjectReadFileError({
      cwd: "/workspace",
      relativePath: "outside.ts",
      failure: "resolved_path_outside_root",
    });
    await screen.rerender(filePreview("outside.ts"));

    expect(screen.getByRole("button", { name: /^Edit( source)?$/ }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Save now" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" }).query()).toBeNull();
    expect(screen.getByRole("status").query()).toBeNull();
    expect(screen.container.querySelector("[data-file-content-focus]")).toBeNull();
    expect(deepActiveElement()?.matches("[data-content]")).not.toBe(true);
    await vi.waitFor(() => {
      const container = screen.container.querySelector("diffs-container");
      expect(container).not.toBeNull();
      expect(container?.shadowRoot?.querySelector("[data-content]")).toBeNull();
    });
  });

  it("keeps one continuously mounted status live region across idle, pending, saving, error, and saved with actions outside it", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });

    let rejectFirstSave!: () => void;
    let resolveRetry!: () => void;
    state.writeFile
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            rejectFirstSave = () =>
              resolve(AsyncResult.failure(Cause.fail(new Error("disk busy"))));
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = () => resolve(AsyncResult.success(undefined));
          }),
      );
    state.file = {
      relativePath: "status-live.ts",
      contents: "const ok = 1;\n",
      byteLength: 14,
      truncated: false,
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(filePreview("status-live.ts"));

    expect(screen.getByRole("status").all()).toHaveLength(1);
    const liveRegion = screen.getByRole("status").element();
    expect(liveRegion.textContent).toBe("");

    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("// ");

    const saveNow = screen.getByRole("button", { name: "Save now" });
    await expect.element(saveNow).toBeVisible();
    expect(screen.getByRole("status").all()).toHaveLength(1);
    expect(screen.getByRole("status").element()).toBe(liveRegion);
    expect(liveRegion.textContent).toBe("Unsaved changes");
    expect(liveRegion.contains(saveNow.element())).toBe(false);

    await userEvent.click(saveNow);
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(1));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saving…");
    expect(screen.getByRole("status").all()).toHaveLength(1);
    expect(screen.getByRole("status").element()).toBe(liveRegion);

    rejectFirstSave();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Save failed");
    const retry = screen.getByRole("button", { name: "Retry" });
    await expect.element(retry).toBeVisible();
    expect(screen.getByRole("status").all()).toHaveLength(1);
    expect(screen.getByRole("status").element()).toBe(liveRegion);
    expect(liveRegion.contains(retry.element())).toBe(false);

    await userEvent.click(retry);
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(2));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saving…");
    expect(screen.getByRole("status").element()).toBe(liveRegion);

    resolveRetry();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Saved");
    expect(screen.getByRole("status").all()).toHaveLength(1);
    expect(screen.getByRole("status").element()).toBe(liveRegion);
  });
});
