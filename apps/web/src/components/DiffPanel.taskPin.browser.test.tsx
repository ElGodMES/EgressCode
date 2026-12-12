import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@egresscode/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  NodeId,
  ProjectId,
  ThreadId,
  type ClientSettings,
  type CompletionReceiptSummary,
  type OrchestrationV2ThreadScratchpad,
  type ReviewBranchCommitsResult,
  type ReviewCancelVerifyDiffInput,
  type ReviewCancelVerifyDiffResult,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type ReviewVerifyDiffInput,
  type ReviewVerifyDiffResult,
  type ScopedThreadRef,
  type VcsListRefsResult,
  type VcsStatusResult,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { makeThreadFixture } from "~/test-fixtures";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type CommandOutcome<T> = { readonly _tag: "Success"; readonly value: T };

const state = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  previewCalls: [] as ReviewDiffPreviewInput[],
  scopedPreview: null as unknown as ResultAtom<ReviewDiffPreviewResult>,
  allFilesPreview: null as unknown as ResultAtom<ReviewDiffPreviewResult>,
  branchPreview: null as unknown as ResultAtom<ReviewDiffPreviewResult>,
  patch: null as unknown as ResultAtom<ReviewDiffPreviewSource>,
  scratchpad: null as unknown as ResultAtom<OrchestrationV2ThreadScratchpad>,
  verifyPermission: null as unknown as Atom.Atom<boolean>,
  verifyCalls: [] as ReviewVerifyDiffInput[],
  cancelCalls: [] as ReviewCancelVerifyDiffInput[],
  verifyHandler: null as
    | ((input: ReviewVerifyDiffInput) => Promise<CommandOutcome<ReviewVerifyDiffResult>>)
    | null,
  cancelHandler: null as
    | ((
        input: ReviewCancelVerifyDiffInput,
      ) => Promise<CommandOutcome<ReviewCancelVerifyDiffResult>>)
    | null,
  project: {
    workspaceRoot: "/project",
    repositoryIdentity: null as { rootPath: string } | null,
  },
  config: null as unknown as Atom.Atom<null>,
  status: null as unknown as ResultAtom<VcsStatusResult>,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  commits: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => state.config },
}));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({ input }: { input: ReviewDiffPreviewInput }) => {
      state.previewCalls.push(input);
      if (input.paths && input.paths.length > 0) return state.scopedPreview;
      if (input.baseRef === "abcdef1234567890") return state.allFilesPreview;
      return state.branchPreview;
    },
    branchCommits: () => state.commits,
    diffFilePatch: () => state.patch,
    diffFileContents: {},
    verifyDiff: {
      kind: "verifyDiff" as const,
      permissionAtom: () => state.verifyPermission,
    },
    cancelVerifyDiff: { kind: "cancelVerifyDiff" as const },
  },
}));
vi.mock("~/state/orchestration", () => ({
  orchestrationEnvironment: {
    threadScratchpad: () => state.scratchpad,
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: () => state.status,
    listRefs: ({ input }: { input: { refKind: "local" | "remote" } }) =>
      input.refKind === "local" ? state.localRefs : state.remoteRefs,
  },
}));
vi.mock("~/state/entities", () => ({
  useQuietThreadShell: () => state.thread,
  useQuietThreadProjection: () => null,
  useProject: () => state.project,
  useThreadCheckpointSummaries: () => [],
  useQuietThreadVisibleTurnItems: () => [],
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("~/hooks/useThreadRouteTarget", () => ({ useThreadRouteRef: () => state.threadRef }));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS }),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));
vi.mock("~/state/queries", () => ({
  useCheckpointDiff: () => ({ data: null, error: null, isPending: false }),
  useTurnItemDetail: () => ({ data: null, error: null, isPending: false }),
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => async (payload: { input: unknown }) => {
    if (
      command &&
      typeof command === "object" &&
      "kind" in command &&
      command.kind === "verifyDiff" &&
      state.verifyHandler
    ) {
      const input = payload.input as ReviewVerifyDiffInput;
      state.verifyCalls.push(input);
      return state.verifyHandler(input);
    }
    if (
      command &&
      typeof command === "object" &&
      "kind" in command &&
      command.kind === "cancelVerifyDiff" &&
      state.cancelHandler
    ) {
      const input = payload.input as ReviewCancelVerifyDiffInput;
      state.cancelCalls.push(input);
      return state.cancelHandler(input);
    }
    return { _tag: "Success", value: undefined };
  },
}));
vi.mock("~/editorPreferences", () => ({ useOpenInPreferredEditor: () => async () => {} }));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenuHandler: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("./diffs/DiffCommentAnnotation", () => ({ DiffCommentAnnotation: () => null }));
vi.mock("./diffs/DiffFileTree", () => ({ DiffFileTree: () => null }));
vi.mock("./DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel from "./DiffPanel";
import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

const cwd = "/project-worktree";
const BASE_SHA = "abcdef1234567890".repeat(2) + "abcdef12";
const UTF8_FILE = "apps/web/src/components/résumé.tsx";
const SECOND_FILE = "apps/web/src/diffPanelStore.ts";

function makePreview(options: {
  baseRef: string;
  files: ReadonlyArray<string>;
  totalUnscopedFiles?: number;
}): ReviewDiffPreviewResult {
  return {
    cwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    ...(options.totalUnscopedFiles !== undefined
      ? { totalUnscopedFiles: options.totalUnscopedFiles }
      : {}),
    sources: [
      {
        id: "branch",
        kind: "branch-range",
        title: "Changes",
        baseRef: options.baseRef,
        headRef: "dev",
        diff: "",
        diffHash: `${options.baseRef}:${options.files.length}`,
        truncated: false,
        patchesDeferred: true,
        files: options.files.map((path) => ({
          path,
          previousPath: null,
          changeType: "change" as const,
          additions: 4,
          deletions: 1,
        })),
      },
    ],
  };
}

function makeReceipt(): CompletionReceiptSummary {
  return {
    id: "receipt-1",
    taskId: NodeId.make("task-1"),
    childThreadId: ThreadId.make("child-thread-1"),
    checklistItemId: "p3-6",
    ownerRole: "Coder",
    baseSha: BASE_SHA,
    headSha: "fedcba9876543210",
    root: cwd,
    files: [UTF8_FILE, SECOND_FILE],
    additions: 28,
    deletions: 6,
    status: "passed",
    checks: [
      {
        source: "typecheck",
        exitCode: 0,
        durationMs: 1200,
        errorCount: 0,
        warningCount: 0,
        summary: "TypeScript clean",
      },
      {
        source: "lint",
        exitCode: 0,
        durationMs: 420,
        errorCount: 0,
        warningCount: 0,
      },
    ],
    completedAt: "2026-10-30T12:00:00Z",
  };
}

function setup(verifyCmd = "vp test run") {
  const reset = () => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({
      collapsedFileKeysByScopeKey: {},
      verifyRequestIdByThreadKey: {},
    });
    useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  };
  reset();
  state.previewCalls = [];
  state.verifyCalls = [];
  state.cancelCalls = [];
  state.verifyHandler = null;
  state.cancelHandler = async (input) => ({
    _tag: "Success",
    value: { runId: input.runId, cancelled: true },
  });
  state.verifyPermission = Atom.make(true);
  state.patch = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
    AsyncResult.initial(),
  );
  state.threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  state.thread = makeThreadFixture({
    ...state.threadRef,
    id: state.threadRef.threadId,
    projectId: ProjectId.make("project"),
    branch: "dev",
    worktreePath: cwd,
  });
  state.scopedPreview = Atom.make(
    AsyncResult.success(
      makePreview({
        baseRef: BASE_SHA,
        files: [UTF8_FILE, SECOND_FILE],
        totalUnscopedFiles: 3,
      }),
    ),
  );
  state.allFilesPreview = Atom.make(
    AsyncResult.success(
      makePreview({
        baseRef: BASE_SHA,
        files: [UTF8_FILE, SECOND_FILE, "apps/web/src/other.ts"],
      }),
    ),
  );
  state.branchPreview = Atom.make(
    AsyncResult.success(
      makePreview({
        baseRef: "origin/main",
        files: [UTF8_FILE, SECOND_FILE],
      }),
    ),
  );
  const scratchpadValue: OrchestrationV2ThreadScratchpad = {
    teamThreadId: state.threadRef.threadId,
    exists: true,
    notes: "",
    checklist: [
      {
        id: "p3-6",
        text: "Build pinned diff UI",
        status: "completed",
        baseSha: BASE_SHA,
        files: [UTF8_FILE, SECOND_FILE],
        verifyCmd,
      },
    ],
    receipts: [
      {
        ...makeReceipt(),
        id: "review-receipt",
        ownerRole: "Reviewer",
        checks: [],
        completedAt: "2026-10-31T12:00:00Z",
      },
      makeReceipt(),
    ],
  };
  state.scratchpad = Atom.make(AsyncResult.success(scratchpadValue));
  state.config = Atom.make(null);
  state.status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: true,
      workingTree: { rootPath: cwd, files: [], insertions: 8, deletions: 2 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const refs = (names: string[], isRemote: boolean): VcsListRefsResult => ({
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: names.length,
    refs: names.map((name) => ({
      name,
      isRemote,
      ...(isRemote ? { remoteName: "origin" } : {}),
      current: name === "dev",
      isDefault: name === "origin/main",
      worktreePath: null,
    })),
  });
  state.localRefs = Atom.make(AsyncResult.success(refs(["dev", "main"], false)));
  state.remoteRefs = Atom.make(AsyncResult.success(refs(["origin/main"], true)));
  state.commits = Atom.make(AsyncResult.success({ commits: [], truncated: false }));

  // Remember origin/main before pinning so clearTaskPin restores it.
  useDiffPanelStore.getState().selectBranchBaseRef(state.threadRef, "origin/main");
  useDiffPanelStore.getState().selectTaskPin(state.threadRef, {
    checklistItemId: "p3-6",
    taskLabel: "Build pinned diff UI",
    baseSha: BASE_SHA,
    files: [UTF8_FILE, SECOND_FILE],
    verifyCmd: "vp test run",
    receiptId: "receipt-1",
  });

  const registry = AtomRegistry.make();
  return {
    registry,
    threadRef: state.threadRef,
    [Symbol.dispose]() {
      registry.dispose();
      reset();
    },
  };
}

it("renders the task-pin banner, toggles scoped/all files, opens the receipt sheet, and restores full workspace diff", async () => {
  using context = setup();
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId="mut-1" visible />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Pinned task", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("abcdef1", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("2 scoped files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("3 unrelated dirty hidden", { exact: true })).toBeVisible();

  expect(
    state.previewCalls.some(
      (call) =>
        call.baseRef === BASE_SHA &&
        call.paths?.length === 2 &&
        call.paths[0] === UTF8_FILE &&
        call.paths[1] === SECOND_FILE,
    ),
  ).toBe(true);

  // Open CompletionReceiptDrawer from the banner and verify receipt content + file link.
  await userEvent.click(screen.getByRole("button", { name: "View receipt" }));
  await expect.element(page.getByText("TypeScript clean", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Re-verify now" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("TypeScript clean", { exact: true })).not.toBeInTheDocument();

  // Toggle from Scoped only -> All files.
  const scopeToggle = screen.getByRole("button", { name: "Include all workspace files" });
  await userEvent.click(scopeToggle);
  await expect.element(screen.getByText("All files", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("3 unrelated dirty hidden", { exact: true }))
    .not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(
      state.previewCalls.some((call) => call.baseRef === BASE_SHA && call.paths === undefined),
    ).toBe(true);
  });

  // Reverse state: Show full workspace diff restores the remembered branch baseRef.
  await userEvent.click(screen.getByRole("button", { name: "Show full workspace diff" }));
  await expect.element(screen.getByText("Pinned task", { exact: true })).not.toBeInTheDocument();
  const key = scopedThreadKey(context.threadRef);
  expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
    kind: "branch",
    baseRef: "origin/main",
  });
});

it.each([true, false])(
  "keeps empty pins scoped and uses stored full verification when matched: %s",
  async (matchesStored) => {
    const verifyCmd = "x".repeat(2_000);
    using context = setup(matchesStored ? verifyCmd : "other command");
    useDiffPanelStore.getState().selectTaskPin(context.threadRef, {
      checklistItemId: "p3-6",
      taskLabel: "Empty pin",
      baseSha: BASE_SHA,
      files: [],
      verifyCmd,
    });
    state.verifyHandler = async (input) => ({
      _tag: "Success",
      value: {
        runId: input.runId,
        cwd,
        status: "passed",
        startedAt: "2026-10-30T12:00:00Z",
        completedAt: "2026-10-30T12:00:01Z",
        checks: [],
        diagnostics: [],
        truncated: false,
        ...(input.scopedOnly || input.baseRef !== undefined || input.verifyCmd !== undefined
          ? {}
          : {
              checkoutEvidence: {
                runId: input.runId,
                root: cwd,
                baseSha: BASE_SHA,
                headSha: "current-head",
                digest: "a".repeat(64),
                outcome: "passed" as const,
                freshness: "current" as const,
                recordedAt: "2026-10-30T12:00:01Z",
              },
            }),
      },
    });
    const refresh = vi.spyOn(context.registry, "refresh");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId="mut-1" visible />
      </RegistryContext.Provider>,
    );
    const verify = screen.getByRole("button", { name: "Verify This Diff" });
    await userEvent.click(verify);
    await vi.waitFor(() => expect(state.verifyCalls).toHaveLength(1));
    expect(state.verifyCalls[0]).toMatchObject({
      cwd,
      baseRef: BASE_SHA,
      verifyCmd,
      scopedOnly: true,
    });
    expect(state.verifyCalls[0]).not.toHaveProperty("paths");
    await userEvent.click(screen.getByRole("button", { name: "Include all workspace files" }));
    await userEvent.click(verify);
    await vi.waitFor(() => expect(state.verifyCalls).toHaveLength(2));
    expect(state.verifyCalls[1]).toEqual({
      cwd,
      runId: expect.any(String),
      threadId: context.threadRef.threadId,
      checklistItemId: "p3-6",
      scopedOnly: false,
      ...(matchesStored ? {} : { baseRef: BASE_SHA, verifyCmd }),
    });
    if (!matchesStored) {
      await expect
        .element(screen.getByText("Integrated checkout · Passed"))
        .not.toBeInTheDocument();
      return;
    }
    await expect.element(screen.getByText("Integrated checkout · Passed")).toBeVisible();
    expect(refresh).toHaveBeenCalledWith(state.scratchpad);
    await screen.rerender(
      <RegistryContext.Provider value={context.registry}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId="mut-2" visible />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText("Integrated checkout · Stale")).toBeVisible();
  },
);

it("blocks verification requested through the diff panel when the connection lacks the grant", async () => {
  using context = setup();
  state.verifyPermission = Atom.make(false);
  state.verifyHandler = async () => {
    throw new Error("Denied verification was dispatched");
  };
  useDiffPanelSessionStore.getState().requestVerifyDiff(context.threadRef);
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId="mut-1" visible />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("button", { name: "Verify This Diff" })).toBeDisabled();
  expect(state.verifyCalls).toEqual([]);
});

it("runs Verify This Diff, cancels an in-flight run, renders deterministic exit-code badges, and marks stale on workspace mutation", async () => {
  using context = setup();
  const firstRunDeferred = createDeferred<CommandOutcome<ReviewVerifyDiffResult>>();
  const secondRunDeferred = createDeferred<CommandOutcome<ReviewVerifyDiffResult>>();
  let invocationCount = 0;
  state.verifyHandler = async () => {
    invocationCount += 1;
    return invocationCount === 1 ? firstRunDeferred.promise : secondRunDeferred.promise;
  };

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId="mut-1" visible />
    </RegistryContext.Provider>,
  );

  // Start first verification run -> switches button to Cancel verification.
  await userEvent.click(screen.getByRole("button", { name: "Verify This Diff" }));
  const cancelButton = screen.getByRole("button", { name: "Cancel verification" });
  await expect.element(cancelButton).toBeVisible();
  expect(state.verifyCalls).toHaveLength(1);
  const firstRunId = state.verifyCalls[0]!.runId;

  // Cancel the in-flight verification run.
  await userEvent.click(cancelButton);
  await vi.waitFor(() => {
    expect(state.cancelCalls).toEqual([{ runId: firstRunId }]);
  });

  firstRunDeferred.resolve({
    _tag: "Success",
    value: {
      runId: firstRunId,
      cwd,
      status: "cancelled",
      startedAt: "2026-10-30T12:00:00Z",
      completedAt: "2026-10-30T12:00:01Z",
      checks: [],
      diagnostics: [],
      truncated: false,
    },
  });

  const verifyAgainButton = screen.getByRole("button", { name: "Verify This Diff" });
  await expect.element(verifyAgainButton).toBeVisible();

  // Re-run and resolve with deterministic exit-code badges + diagnostics.
  await userEvent.click(verifyAgainButton);
  await vi.waitFor(() => expect(state.verifyCalls).toHaveLength(2));
  const secondRunId = state.verifyCalls[1]!.runId;

  secondRunDeferred.resolve({
    _tag: "Success",
    value: {
      runId: secondRunId,
      cwd,
      status: "failed",
      startedAt: "2026-10-30T12:01:00Z",
      completedAt: "2026-10-30T12:01:04Z",
      checks: [
        {
          source: "typecheck",
          status: "passed",
          exitCode: 0,
          durationMs: 800,
          errorCount: 0,
          warningCount: 0,
        },
        {
          source: "lint",
          status: "failed",
          exitCode: 1,
          durationMs: 320,
          errorCount: 1,
          warningCount: 0,
        },
        {
          source: "test",
          status: "passed",
          exitCode: 0,
          durationMs: 1450,
          errorCount: 0,
          warningCount: 0,
        },
        {
          source: "verify_cmd",
          status: "failed",
          exitCode: 2,
          durationMs: 910,
          errorCount: 1,
          warningCount: 0,
        },
      ],
      diagnostics: [
        {
          id: "diag-utf8",
          source: "lint",
          severity: "error",
          file: UTF8_FILE,
          line: 42,
          column: 5,
          code: "no-unused-vars",
          message: "Unused binding in résumé view",
        },
        {
          id: "diag-warn",
          source: "verify_cmd",
          severity: "warning",
          file: SECOND_FILE,
          line: 10,
          message: "Deprecated helper usage",
        },
      ],
      truncated: false,
    },
  });

  await expect
    .element(screen.getByRole("button", { name: "Typecheck exit 0", exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Lint exit 1 (1)", exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Tests exit 0", exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Task cmd exit 2 (1)", exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Unused binding in résumé view")).toBeVisible();

  // Advance workspaceMutationId -> Stale badge appears.
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId="mut-2" visible />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Stale", { exact: true })).toBeVisible();
});

it("opens UTF-8 diagnostic files on click and Enter key and filters diagnostics cleanly", async () => {
  using context = setup();
  state.verifyHandler = async (input) => ({
    _tag: "Success",
    value: {
      runId: input.runId,
      cwd,
      status: "failed",
      startedAt: "2026-10-30T12:01:00Z",
      completedAt: "2026-10-30T12:01:02Z",
      checks: [
        {
          source: "typecheck",
          status: "failed",
          exitCode: 1,
          durationMs: 500,
          errorCount: 1,
          warningCount: 1,
        },
      ],
      diagnostics: [
        {
          id: "diag-utf8",
          source: "typecheck",
          severity: "error",
          file: UTF8_FILE,
          line: 42,
          column: 5,
          code: "TS2322",
          message: "Type mismatch in résumé component",
        },
        {
          id: "diag-warn",
          source: "lint",
          severity: "warning",
          file: SECOND_FILE,
          line: 18,
          message: "Prefer strict equality",
        },
      ],
      truncated: false,
    },
  });

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId="mut-1" visible />
    </RegistryContext.Provider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Verify This Diff" }));
  const utf8Row = screen.getByRole("button", {
    name: `Open ${UTF8_FILE}:42:5: Type mismatch in résumé component`,
  });
  await expect.element(utf8Row).toBeVisible();

  // Click opens UTF-8 file at line 42 in right panel store.
  await userEvent.click(utf8Row);
  await vi.waitFor(() => {
    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      context.threadRef,
    );
    const activeSurface = panelState.surfaces.find(
      (surface) => surface.id === panelState.activeSurfaceId,
    );
    expect(activeSurface).toMatchObject({
      kind: "file",
      relativePath: UTF8_FILE,
      revealLine: 42,
    });
  });

  // Keyboard Enter on the second diagnostic row opens it at line 18.
  const secondRow = screen.getByRole("button", {
    name: `Open ${SECOND_FILE}:18: Prefer strict equality`,
  });
  (secondRow.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      context.threadRef,
    );
    const activeSurface = panelState.surfaces.find(
      (surface) => surface.id === panelState.activeSurfaceId,
    );
    expect(activeSurface).toMatchObject({
      kind: "file",
      relativePath: SECOND_FILE,
      revealLine: 18,
    });
  });

  // Filter to Warnings only -> hides error row, then Reset filters restores it.
  await userEvent.click(screen.getByRole("button", { name: /Warnings/ }));
  await expect.element(utf8Row).not.toBeInTheDocument();
  await expect.element(secondRow).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Reset filters" }));
  await expect.element(utf8Row).toBeVisible();
});
