import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@egresscode/client-runtime/environment";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@egresscode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@egresscode/contracts/settings";
import { createExplicitBillingAccountRequiredSelection } from "@egresscode/shared/usageLimits";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// Its own file: the app's shell subscription outlives a test, and it must list this thread.
it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  const workOpenAiId = ProviderInstanceId.make("work-openai");
  const openAiProvider = {
    instanceId: workOpenAiId,
    driver: ProviderDriverKind.make("openai"),
    displayName: "Work OpenAI",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-03-17T19:12:28.000Z",
    models: [{ slug: "gpt-6-luna", name: "GPT-6 Luna", isCustom: false, capabilities: null }],
  };
  using _environment = installFakeEnvironment([thread, aliasThread], {
    acceptCommands: true,
    providers: [CODEX_PROVIDER, openAiProvider],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [workOpenAiId]: {
          driver: ProviderDriverKind.make("openai"),
          enabled: true,
          displayName: "Work OpenAI",
          config: {},
        },
      },
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );

  // Prompt-link / server-switch explicit-billing placeholder keeps the real picker mounted,
  // preserves the prompt, shows the unavailable choice, and recovers when the user picks an account.
  await userEvent.keyboard("{Escape}");
  const draftId = DraftId.make("draft-openai-prompt-link");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  store.setPrompt(draftId, "Preserve my prompt link text");
  store.setModelSelection(draftId, createExplicitBillingAccountRequiredSelection("gpt-5.4"), {
    explicit: true,
    replaceOptions: true,
  });
  await router.navigate({ href: `/draft/${draftId}` });

  const pickerTrigger = page.getByRole("button", { name: "Choose an account and model" });
  await expect.element(pickerTrigger).toBeVisible();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Preserve my prompt link text");

  await page.viewport(1280, 900);
  await pickerTrigger.click();
  await expect.element(page.getByText("OpenAI · gpt-5.4 (Unavailable)")).toBeVisible();
  await page.getByRole("button", { name: /Work OpenAI/ }).click();
  await page.getByRole("option", { name: /GPT-6 Luna/ }).click();
  await vi.waitFor(() => {
    const recovered = store.getComposerDraft(draftId);
    expect(recovered?.activeProvider).toBe(workOpenAiId);
    expect(recovered?.modelSelectionByProvider[workOpenAiId]?.model).toBe("gpt-6-luna");
    expect(recovered?.prompt).toBe("Preserve my prompt link text");
  });
  expect(
    useComposerDraftStore.getState().stickyModelSelectionEnvironmentByProvider[workOpenAiId],
  ).toBe(ENVIRONMENT_ID);
});
