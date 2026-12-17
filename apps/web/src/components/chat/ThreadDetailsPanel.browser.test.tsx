import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadUsage,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@egresscode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const SCRATCH_ROOT = "/home/user/.ec/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  configLoaded: true,
  threadUsageAtom: undefined as
    | Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadUsage>>
    | undefined,
}));

vi.mock(import("@egresscode/client-runtime/state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createThreadUsageAtom: () => () => {
      if (!state.threadUsageAtom) throw new Error("Thread usage fixture not set up");
      return state.threadUsageAtom;
    },
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProject: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "project",
          environmentId: "environment",
          title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
          workspaceRoot: state.workspaceRoot,
          scripts: [],
        }) as never,
  useProjects: (() => []) as never,
  useQuietThreadShell: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          pullRequests: state.pullRequests,
        }) as never,
  useServerConfigs: (() =>
    new Map(
      state.configLoaded
        ? [
            [
              EnvironmentId.make("environment"),
              {
                scratchWorkspaceRoot: SCRATCH_ROOT,
                environment: { capabilities: { pullRequests: true } },
              },
            ],
          ]
        : [],
    )) as never,
}));
// Neither folder is a repository, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: { ...actual.vcsEnvironment, status: (() => notARepo) as never },
  };
});

import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "ElGodMES/EgressCode",
  number: 27513,
  url: "https://github.com/ElGodMES/EgressCode/pull/27513",
  source: "manual",
  linkedAt: "2026-10-30T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  configLoaded?: boolean;
  threadUsage?: OrchestrationV2ThreadUsage;
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.threadUsageAtom = Atom.make(
    input.threadUsage ? AsyncResult.success(input.threadUsage) : AsyncResult.initial(),
  );
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

function Panel({ fixture }: { fixture: ReturnType<typeof setup> }) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        registerTimeline: noop,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        preferredDetailsCard: placement,
        detailsCardPlacement: placement,
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={ProjectId.make("project")}
        composerDraftTarget={threadRef}
        worktreePath={state.folder}
        isServerThread
        activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
        activeProjectScripts={undefined}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
        gitCwd={state.folder}
        workspaceMutationId={null}
        isGitRepo={false}
        envLocked
        availableEnvironments={[]}
        onEnvModeChange={noop}
        envMode="local"
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={{} as never}
      />
    </ChatCanvasContext>
  );
}

it("offers no git controls in a No project thread, but shows its linked pull request", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("shows a linked pull request in a folder that is not a git repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Initialize Git" })).toBeVisible();
});

it("offers no Initialize Git before the server config says where No project lives", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    configLoaded: false,
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("opens a persisted thread's usage at default settings and shows partial recorded totals", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    threadUsage: {
      turnCount: 5,
      countedTurns: 2,
      timedTurns: 4,
      inputTokens: 1200,
      outputTokens: 0,
      durationMs: 91_000,
      cachedInputTokens: 60,
      reasoningTokens: 3,
      otherTokens: 20,
      costAmount: 0.03,
      costCurrency: "USD",
      pricedTurns: 2,
      costEstimated: true,
      cacheSavingsUsd: 0.0012,
      cacheSavingsTurns: 1,
    },
  });
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false);
  await using screen = await render(<Panel fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", true));

  const usage = screen.getByRole("region", { name: "Thread usage" });
  await expect.element(usage.getByLabelText("Input: 1,200")).toBeVisible();
  await expect.element(usage.getByLabelText("Output: 0")).toBeVisible();
  await expect.element(usage.getByLabelText("Total tokens: 1,200")).toBeVisible();
  await expect.element(usage.getByLabelText("Turn time: 1m 31s")).toBeVisible();
  await expect.element(usage.getByText("Turns with token counts: 2 / 5")).toBeVisible();
  await expect.element(usage.getByText("Turns with timing: 4 / 5")).toBeVisible();
  await expect.element(usage.getByLabelText("Cost: ≈$0.03")).toBeVisible();
  await expect.element(usage.getByLabelText("Cached tokens: 60")).toBeVisible();
  await expect.element(usage.getByLabelText("Cache savings: ≈$0.0012 (1/2)")).toBeVisible();
  await expect
    .element(screen.getByRole("region", { name: "Usage limits" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("region", { name: "Context window" }))
    .not.toBeInTheDocument();

  await act(() => usage.getByLabelText("Total tokens: 1,200").element().focus());
  await expect.element(page.getByText("60 cached input (included in input)")).toBeVisible();
  await expect.element(page.getByText("3 reasoning (included in output)")).toBeVisible();
  await expect.element(page.getByText("20 other tokens reported by the provider")).toBeVisible();
});

it("shows OpenAI local API budget status and tooltip details in ThreadDetailsUsage", async () => {
  const { ThreadDetailsUsage } = await import("./ThreadDetailsUsage");
  const { ProviderDriverKind, ProviderInstanceId } = await import("@egresscode/contracts");
  const openaiId = ProviderInstanceId.make("openai_main");
  await using screen = await render(
    <ThreadDetailsUsage
      providerInstanceId={openaiId}
      sources={[]}
      providers={[
        {
          instanceId: openaiId,
          driver: ProviderDriverKind.make("openai"),
          displayName: "OpenAI API",
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated", canLogout: true },
          checkedAt: "2026-12-15T12:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-12-15T12:00:00.000Z",
            windows: [],
            localBudget: {
              scope: "application",
              periodStartAt: "2026-12-01T00:00:00.000Z",
              periodEndAt: "2027-01-01T00:00:00.000Z",
              anchorDay: 1,
              monthlySpendLimitMicroUsd: 25_000_000,
              settledSpendMicroUsd: 4_000_000,
              activeReservedMicroUsd: 1_000_000,
              unresolvedHoldMicroUsd: 250_000,
              totalCommittedMicroUsd: 5_250_000,
              remainingMicroUsd: 19_750_000,
              activeConcurrentRequests: 1,
              maxConcurrentRequests: 2,
              maxOutputTokens: 4_096,
              unresolvedRequestCount: 1,
              blockedByZeroCap: false,
              isLocalEstimateOnly: true,
            },
          },
        },
      ]}
    />,
  );

  const row = screen.getByLabelText(/API budget: \$19\.75 remaining of \$25\.00 local budget/);
  await expect.element(row).toBeVisible();
  await act(() => row.element().focus());
  await expect
    .element(page.getByText("Settled: $4.00 · Reserved: $1.00 · Holds: $0.25"))
    .toBeVisible();
});

it("shows Gemini API copy for a Gemini thread with a $0 local budget cap", async () => {
  const { ThreadDetailsUsage } = await import("./ThreadDetailsUsage");
  const { ProviderDriverKind, ProviderInstanceId } = await import("@egresscode/contracts");
  const geminiId = ProviderInstanceId.make("gemini_main");
  await using screen = await render(
    <ThreadDetailsUsage
      providerInstanceId={geminiId}
      sources={[]}
      providers={[
        {
          instanceId: geminiId,
          driver: ProviderDriverKind.make("gemini"),
          displayName: "Gemini API",
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated", canLogout: false },
          checkedAt: "2026-12-15T12:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-12-15T12:00:00.000Z",
            windows: [],
            localBudget: {
              scope: "application",
              periodStartAt: "2026-12-01T00:00:00.000Z",
              periodEndAt: "2027-01-01T00:00:00.000Z",
              anchorDay: 1,
              monthlySpendLimitMicroUsd: 0,
              settledSpendMicroUsd: 0,
              activeReservedMicroUsd: 0,
              unresolvedHoldMicroUsd: 0,
              totalCommittedMicroUsd: 0,
              remainingMicroUsd: 0,
              activeConcurrentRequests: 0,
              maxConcurrentRequests: 1,
              maxOutputTokens: 4_096,
              unresolvedRequestCount: 0,
              blockedByZeroCap: true,
              isLocalEstimateOnly: true,
            },
          },
        },
      ]}
    />,
  );

  const row = screen.getByLabelText(/API budget: \$0 monthly cap blocks Gemini API generation/);
  await expect.element(row).toBeVisible();
  await act(() => row.element().focus());
  await expect
    .element(page.getByText("Local USD estimate shared across Gemini API accounts on this server."))
    .toBeVisible();
});

it("keeps known turn timing when token counts are missing", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    threadUsage: {
      turnCount: 1,
      countedTurns: 0,
      timedTurns: 1,
      inputTokens: null,
      outputTokens: null,
      durationMs: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      otherTokens: 0,
      costAmount: null,
      costCurrency: null,
    },
  });
  await using screen = await render(<Panel fixture={fixture} />);

  const usage = screen.getByRole("region", { name: "Thread usage" });
  await expect.element(usage.getByLabelText("Input: Not recorded")).toBeVisible();
  await expect.element(usage.getByLabelText("Output: Not recorded")).toBeVisible();
  await expect.element(usage.getByLabelText("Turn time: 0ms")).toBeVisible();
  await expect.element(usage.getByText("Turns with token counts: 0 / 1")).toBeVisible();
  await expect.element(usage.getByText("Total tokens")).not.toBeInTheDocument();
  await expect.element(usage.getByText("Cost")).not.toBeInTheDocument();
});
