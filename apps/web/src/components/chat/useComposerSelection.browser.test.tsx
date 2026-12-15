import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import type { AtomCommandResult } from "@egresscode/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@egresscode/client-runtime/state/shell";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@egresscode/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@egresscode/contracts/settings";
import { createModelSelection } from "@egresscode/shared/model";
import { EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID } from "@egresscode/shared/usageLimits";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  setModelSelection: null as ((value: unknown) => Promise<AtomCommandResult<void, unknown>>) | null,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => (value: unknown) => mocks.setModelSelection?.(value)) as never,
}));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ((ref: { threadId: string }) => shellAtom(ref.threadId)) as never,
    },
  };
});

import { render } from "../../../test/render";
import { deriveEffectiveComposerModelState, useComposerDraftStore } from "../../composerDraftStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { useComposerSelection } from "./useComposerSelection";

// Kept alive so a shell set before the hook mounts is still there when it saves a pick.
const shellAtom = Atom.family((_threadId: string) => Atom.make<unknown>(null).pipe(Atom.keepAlive));

function setup() {
  const setModelSelection = vi.fn<(value: unknown) => Promise<AtomCommandResult<void, unknown>>>();
  mocks.setModelSelection = setModelSelection;
  return { setModelSelection };
}

const environmentId = EnvironmentId.make("environment-local");
const cursor = ProviderInstanceId.make("cursor");
const stored = createModelSelection(cursor, "claude-opus-5-5", [{ id: "effort", value: "medium" }]);

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: cursor,
    driver: ProviderDriverKind.make("cursor"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "auto-smart", name: "Auto", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  },
];

// The hook reads only the thread's identity and stored selection.
function cursorThread(id: string) {
  return { environmentId, id: ThreadId.make(id), modelSelection: stored } as EnvironmentThreadShell;
}

function Picker(props: {
  thread: EnvironmentThreadShell;
  runtime: Parameters<typeof useComposerSelection>[0]["activeRuntime"];
  model?: string;
}) {
  const { onProviderModelSelectStable } = useComposerSelection({
    environmentId,
    composerDraftTarget: scopeThreadRef(environmentId, props.thread.id),
    draftThread: null,
    activeThread: props.thread,
    activeRuntime: props.runtime,
    activeProjectSettings: { settings: { newWorktreesStartFromOrigin: false } },
    settings: DEFAULT_UNIFIED_SETTINGS,
    providerStatuses: providers,
    lockedProvider: null,
    supportsProviderSwitchingViaHandoff: true,
    multipleModelSelections: null,
    runtimeMode: "full-access",
    isLocalDraftThread: false,
    canOverrideServerThreadEnvMode: false,
    setPendingServerThreadEnvModeEntry: () => {},
    setPendingServerThreadStartFromOriginByThreadId: () => {},
    scheduleComposerFocus: () => {},
  });
  return (
    <button
      type="button"
      onClick={() => onProviderModelSelectStable(cursor, props.model ?? stored.model)}
    >
      Pick the model
    </button>
  );
}

it("keeps a Cursor thread's stored model and options when the user re-picks its unavailable row", async () => {
  setup();
  const thread = cursorThread("thread-cursor");
  await using _screen = await render(<Picker thread={thread} runtime={null} />);
  await page.getByRole("button", { name: "Pick the model" }).click();

  await vi.waitFor(() => {
    const draft = useComposerDraftStore
      .getState()
      .getComposerDraft(scopeThreadRef(environmentId, thread.id));
    expect(draft?.modelSelectionByProvider[cursor] ?? thread.modelSelection).toEqual(stored);
  });
});

it("switches back to the thread's stored model while the session runs on another instance", async () => {
  setup();
  const thread = cursorThread("thread-cursor-handoff");
  const runtime = { providerInstanceId: ProviderInstanceId.make("codex") } as Parameters<
    typeof useComposerSelection
  >[0]["activeRuntime"];
  await using _screen = await render(<Picker thread={thread} runtime={runtime} />);
  await page.getByRole("button", { name: "Pick the model" }).click();

  await vi.waitFor(() => {
    const draft = useComposerDraftStore
      .getState()
      .getComposerDraft(scopeThreadRef(environmentId, thread.id));
    expect(draft?.activeProvider).toBe(cursor);
    expect(
      deriveEffectiveComposerModelState({
        draft,
        threadStarted: true,
        providers,
        selectedProvider: ProviderDriverKind.make("cursor"),
        selectedInstanceId: cursor,
        threadModelSelection: thread.modelSelection,
        projectModelSelection: null,
        settings: DEFAULT_UNIFIED_SETTINGS,
      }),
    ).toEqual({ selectedModel: stored.model, modelOptions: { [cursor]: stored.options } });
  });
});

it("saves a re-picked model again when its first save failed", async () => {
  const { setModelSelection } = setup();
  setModelSelection
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))))
    .mockResolvedValue(AsyncResult.success(undefined));
  const thread = cursorThread("thread-cursor-retry");
  appAtomRegistry.set(shellAtom(thread.id), thread);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Picker thread={thread} runtime={null} model="auto-smart" />
    </AppAtomRegistryProvider>,
  );
  const pick = page.getByRole("button", { name: "Pick the model" });
  await pick.click();
  await vi.waitFor(() => expect(setModelSelection).toHaveBeenCalledTimes(1));
  await pick.click();

  const autoSave = expect.objectContaining({
    input: {
      threadId: thread.id,
      modelSelection: expect.objectContaining({ instanceId: cursor, model: "auto-smart" }),
    },
  });
  await vi.waitFor(() => expect(setModelSelection.mock.calls).toEqual([[autoSave], [autoSave]]));
});

it("saves a pick of a seeded model the started thread does not show", async () => {
  const { setModelSelection } = setup();
  setModelSelection.mockResolvedValue(AsyncResult.success(undefined));
  const thread = cursorThread("thread-cursor-seeded");
  appAtomRegistry.set(shellAtom(thread.id), thread);
  useComposerDraftStore
    .getState()
    .setModelSelection(
      scopeThreadRef(environmentId, thread.id),
      createModelSelection(cursor, "auto-smart"),
    );
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Picker thread={thread} runtime={null} model="auto-smart" />
    </AppAtomRegistryProvider>,
  );
  await page.getByRole("button", { name: "Pick the model" }).click();

  await vi.waitFor(() =>
    expect(setModelSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          threadId: thread.id,
          modelSelection: expect.objectContaining({ instanceId: cursor, model: "auto-smart" }),
        },
      }),
    ),
  );
});

it("blocks placeholder and hidden native OpenAI picks and stamps environmentId on valid sticky picks", async () => {
  setup();
  const workOpenAi = ProviderInstanceId.make("work-openai");
  const openAiProviders: ReadonlyArray<ServerProvider> = [
    ...providers,
    {
      instanceId: workOpenAi,
      driver: ProviderDriverKind.make("openai"),
      displayName: "Work OpenAI",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: "gpt-6-hidden", name: "GPT-6 Hidden", isCustom: false, capabilities: {} },
        { slug: "gpt-6-visible", name: "GPT-6 Visible", isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    },
  ];
  const openAiSettings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
      [workOpenAi]: {
        driver: ProviderDriverKind.make("openai"),
        enabled: true,
        config: {},
      },
    },
    providerModelPreferences: {
      [workOpenAi]: { hiddenModels: ["gpt-6-hidden"], modelOrder: [] },
    },
  };
  const thread = {
    environmentId,
    id: ThreadId.make("thread-openai-selection"),
    modelSelection: createModelSelection(EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID, "gpt-5.4"),
  } as EnvironmentThreadShell;

  function OpenAiPicker() {
    const selection = useComposerSelection({
      environmentId,
      composerDraftTarget: scopeThreadRef(environmentId, thread.id),
      draftThread: null,
      activeThread: thread,
      activeRuntime: null,
      activeProjectSettings: { settings: { newWorktreesStartFromOrigin: false } },
      settings: openAiSettings,
      providerStatuses: openAiProviders,
      lockedProvider: null,
      supportsProviderSwitchingViaHandoff: true,
      multipleModelSelections: null,
      runtimeMode: "full-access",
      isLocalDraftThread: true,
      canOverrideServerThreadEnvMode: false,
      setPendingServerThreadEnvModeEntry: () => {},
      setPendingServerThreadStartFromOriginByThreadId: () => {},
      scheduleComposerFocus: () => {},
    });
    return (
      <>
        <output data-testid="placeholder-reason">
          {selection.getModelDisabledReason(
            EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID,
            "gpt-5.4",
          ) ?? ""}
        </output>
        <output data-testid="hidden-reason">
          {selection.getModelDisabledReason(workOpenAi, "gpt-6-hidden") ?? ""}
        </output>
        <output data-testid="visible-reason">
          {selection.getModelDisabledReason(workOpenAi, "gpt-6-visible") ?? ""}
        </output>
        <button
          type="button"
          onClick={() =>
            selection.onProviderModelSelectStable(
              EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID,
              "gpt-5.4",
            )
          }
        >
          Pick placeholder
        </button>
        <button
          type="button"
          onClick={() => selection.onProviderModelSelectStable(workOpenAi, "gpt-6-hidden")}
        >
          Pick hidden
        </button>
        <button
          type="button"
          onClick={() => selection.onProviderModelSelectStable(workOpenAi, "gpt-6-visible")}
        >
          Pick visible
        </button>
      </>
    );
  }

  await using _screen = await render(<OpenAiPicker />);
  await expect
    .element(page.getByTestId("placeholder-reason"))
    .toHaveTextContent("Choose an account and model");
  await expect
    .element(page.getByTestId("hidden-reason"))
    .toHaveTextContent("This model is unavailable on this environment.");
  await expect.element(page.getByTestId("visible-reason")).toHaveTextContent("");

  await page.getByRole("button", { name: "Pick placeholder" }).click();
  await page.getByRole("button", { name: "Pick hidden" }).click();
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(environmentId, thread.id)),
  ).toBeNull();

  await page.getByRole("button", { name: "Pick visible" }).click();
  await vi.waitFor(() => {
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(scopeThreadRef(environmentId, thread.id));
    expect(draft?.activeProvider).toBe(workOpenAi);
    expect(draft?.modelSelectionByProvider[workOpenAi]?.model).toBe("gpt-6-visible");
    expect(store.stickyActiveProvider).toBe(workOpenAi);
    expect(store.stickyActiveProviderEnvironmentId).toBe(environmentId);
    expect(store.stickyModelSelectionEnvironmentByProvider[workOpenAi]).toBe(environmentId);
  });
});
