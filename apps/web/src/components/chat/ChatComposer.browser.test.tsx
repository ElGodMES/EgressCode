import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@egresscode/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  SecretRequestError,
  WS_METHODS,
  type SecretStorePastedInput,
} from "@egresscode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@egresscode/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { composerTargetKey, DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import {
  appendPendingKeys,
  beginSavingPendingKeys,
  clearPendingKeysWhere,
  finishSavingPendingKeys,
  hasPendingKeys,
  isSavingPendingKeys,
  pendingKeyError,
  setPendingKeys,
} from "./pendingKeys";

const FIRST_KEY = `sk-${"a1b2c3d4e5".repeat(2)}T3BlbkFJ${"AA12bb34cc".repeat(2)}`;
const SECOND_KEY = `sk-ant-api03-${"a1b2c3d4e5".repeat(9)}AA1AA`;

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, EffectMod, Layer, Stream] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Effect"),
      import("effect/Layer"),
      import("effect/Stream"),
    ]);
    const driverWithPastedSecrets: FakeDriver = {
      ...fakeDriver,
      connect: (entry) =>
        fakeDriver.connect(entry).pipe(
          EffectMod.map((lease) => ({
            ...lease,
            session: {
              ...lease.session,
              initialConfig: lease.session.initialConfig.pipe(
                EffectMod.map((config) => ({ ...config, pastedSecretFiles: true })),
              ),
              subscribeServerConfig: () =>
                lease.session
                  .subscribeServerConfig()
                  .pipe(
                    Stream.map((event) =>
                      event.type === "snapshot"
                        ? { ...event, config: { ...event.config, pastedSecretFiles: true } }
                        : event,
                    ),
                  ),
            },
          })),
        ),
    };
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, driverWithPastedSecrets) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(import("./pendingKeys"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    beginSavingPendingKeys: vi.fn(actual.beginSavingPendingKeys),
    finishSavingPendingKeys: vi.fn(actual.finishSavingPendingKeys),
  };
});

function pasteText(element: Element, text: string) {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  const event = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData,
  });
  element.dispatchEvent(event);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

function capturePendingKeySaveToken(owner: string): symbol {
  const mock = vi.mocked(beginSavingPendingKeys).mock;
  const index = mock.calls.findIndex(([callOwner]) => callOwner === owner);
  if (index < 0) {
    throw new Error(`Expected beginSavingPendingKeys to be called for ${owner}`);
  }
  const token = mock.results[index]?.value;
  if (typeof token !== "symbol") {
    throw new Error(`Expected beginSavingPendingKeys to return a token for ${owner}`);
  }
  return token;
}

function setupPastedSecretTest(): Disposable {
  vi.mocked(beginSavingPendingKeys).mockClear();
  vi.mocked(finishSavingPendingKeys).mockClear();
  clearPendingKeysWhere(() => true);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return {
    [Symbol.dispose]: () => {
      vi.mocked(beginSavingPendingKeys).mockClear();
      vi.mocked(finishSavingPendingKeys).mockClear();
      clearPendingKeysWhere(() => true);
      useComposerDraftStore.setState({
        draftsByThreadKey: {},
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      });
    },
  };
}

describe("ChatComposer pasted API key review", () => {
  it("captures multiple pasted keys as chips, saves via Secure all without sending, and keeps ordinary text", async () => {
    using _reset = setupPastedSecretTest();
    const thread = { ...threadWithHistory("paste-save", 1), title: "Secret save thread" };
    const threadId = thread.id;
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, threadId);
    using _environment = installFakeEnvironment([thread]);
    const calls: SecretStorePastedInput[] = [];
    using _rpc = answerRpc(WS_METHODS.secretsStorePasted, (input: SecretStorePastedInput) => {
      calls.push(input);
      return Effect.succeed({ file: `/tmp/secret-${calls.length}.env` });
    });

    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText(`Answer 0 for ${threadId}.`)).toBeVisible();
    await vi.waitFor(() => {
      expect(
        appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.pastedSecretFiles,
      ).toBe(true);
      expect(
        appAtomRegistry.get(serverEnvironment.storePastedSecret.permissionAtom(ENVIRONMENT_ID)),
      ).toBe(true);
    });
    const editor = page.getByRole("textbox", { name: "Message Secret save thread" });
    await expect.element(editor).toBeVisible();
    pasteText(
      editor.element(),
      `Use these:\nOPENAI_API_KEY=${FIRST_KEY}\nANTHROPIC_API_KEY=${SECOND_KEY}`,
    );

    const chips = page.getByTestId("pasted-secret-chips");
    await expect.element(chips).toBeVisible();
    await expect.element(chips.getByRole("button", { name: "OPENAI_API_KEY" })).toBeVisible();
    await expect.element(chips.getByRole("button", { name: "ANTHROPIC_API_KEY" })).toBeVisible();

    const draftBeforeSave =
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "";
    expect(draftBeforeSave).toContain("Use these:");
    expect(draftBeforeSave).not.toContain(FIRST_KEY);
    expect(draftBeforeSave).not.toContain(SECOND_KEY);

    await userEvent.click(chips.getByRole("button", { name: "Secure all" }));
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
      expect(hasPendingKeys(composerTargetKey(threadRef))).toBe(false);
    });

    const draftAfterSave =
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "";
    expect(draftAfterSave).toContain("/tmp/secret-1.env");
    expect(draftAfterSave).toContain("/tmp/secret-2.env");
    expect(draftAfterSave).not.toContain(FIRST_KEY);
    expect(draftAfterSave).not.toContain(SECOND_KEY);
    expect(calls.map((call) => call.threadId)).toEqual([threadId, threadId]);
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  });

  it("handles partial failure and thread switching while Secure all is in flight", async () => {
    using _reset = setupPastedSecretTest();
    const alpha = { ...threadWithHistory("secret-a", 1), title: "Thread Alpha" };
    const beta = { ...threadWithHistory("secret-b", 1), title: "Thread Beta" };
    const refA = scopeThreadRef(ENVIRONMENT_ID, alpha.id);
    const refB = scopeThreadRef(ENVIRONMENT_ID, beta.id);
    using _environment = installFakeEnvironment([alpha, beta]);
    const firstGate = deferred<void>();
    const calls: SecretStorePastedInput[] = [];
    using _rpc = answerRpc(WS_METHODS.secretsStorePasted, (input: SecretStorePastedInput) => {
      calls.push(input);
      if (calls.length === 1) {
        return Effect.promise(() => firstGate.promise).pipe(
          Effect.andThen(Effect.succeed({ file: "/tmp/secret-alpha.env" })),
        );
      }
      return Effect.fail(new SecretRequestError({ reason: "store_failed" }));
    });

    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText(`Answer 0 for ${alpha.id}.`)).toBeVisible();
    await vi.waitFor(() => {
      expect(
        appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.pastedSecretFiles,
      ).toBe(true);
      expect(
        appAtomRegistry.get(serverEnvironment.storePastedSecret.permissionAtom(ENVIRONMENT_ID)),
      ).toBe(true);
    });
    const editorA = page.getByRole("textbox", { name: "Message Thread Alpha" });
    await expect.element(editorA).toBeVisible();
    pasteText(editorA.element(), `OPENAI_API_KEY=${FIRST_KEY}\nANTHROPIC_API_KEY=${SECOND_KEY}`);

    const chipsA = page.getByTestId("pasted-secret-chips");
    await expect.element(chipsA.getByRole("button", { name: "OPENAI_API_KEY" })).toBeVisible();
    await expect.element(chipsA.getByRole("button", { name: "ANTHROPIC_API_KEY" })).toBeVisible();

    await userEvent.click(chipsA.getByRole("button", { name: "Secure all" }));
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });

    // Switch to Thread Beta while the first save is still in flight.
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: beta.id },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${beta.id}.`)).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Message Thread Beta" })).toBeVisible();
    expect(document.querySelector('[data-testid="pasted-secret-chips"]')).toBeNull();

    // Remounting Alpha while the save is still in flight preserves busy state and blocks duplicates.
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: alpha.id },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${alpha.id}.`)).toBeVisible();
    const inFlightChips = page.getByTestId("pasted-secret-chips");
    await expect.element(inFlightChips.getByRole("button", { name: "Securing..." })).toBeDisabled();
    expect(calls).toHaveLength(1);

    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: beta.id },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${beta.id}.`)).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Message Thread Beta" })).toBeVisible();
    expect(document.querySelector('[data-testid="pasted-secret-chips"]')).toBeNull();

    firstGate.resolve();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });

    // Thread Beta must stay completely untouched.
    expect(useComposerDraftStore.getState().getComposerDraft(refB)).toBeNull();
    expect(hasPendingKeys(composerTargetKey(refB))).toBe(false);

    // Switching back to Thread Alpha shows saved reference, failed chip, and safe error message.
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: alpha.id },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${alpha.id}.`)).toBeVisible();
    const returnedChips = page.getByTestId("pasted-secret-chips");
    await expect
      .element(returnedChips.getByRole("button", { name: "ANTHROPIC_API_KEY" }))
      .toBeVisible();
    expect(returnedChips.getByRole("button", { name: "OPENAI_API_KEY" }).query()).toBeNull();
    await expect.element(returnedChips.getByRole("button", { name: "Secure all" })).toBeEnabled();
    const alert = returnedChips.getByRole("alert");
    await expect.element(alert).toBeVisible();
    expect(alert.element().textContent).not.toContain(FIRST_KEY);
    expect(alert.element().textContent).not.toContain(SECOND_KEY);

    const promptA = useComposerDraftStore.getState().getComposerDraft(refA)?.prompt ?? "";
    expect(promptA).toContain("/tmp/secret-alpha.env");
    expect(promptA).not.toContain(FIRST_KEY);
    expect(promptA).not.toContain(SECOND_KEY);
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  });

  it("ignores delayed Secure all completion after clearComposerContent and id reuse", async () => {
    using _reset = setupPastedSecretTest();
    const thread = { ...threadWithHistory("discard-reuse", 1), title: "Discard Reuse" };
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    const threadKey = composerTargetKey(threadRef);
    using _environment = installFakeEnvironment([thread]);
    const firstGate = deferred<void>();
    const calls: SecretStorePastedInput[] = [];
    using _rpc = answerRpc(WS_METHODS.secretsStorePasted, (input: SecretStorePastedInput) => {
      calls.push(input);
      if (calls.length === 1) {
        return Effect.promise(() => firstGate.promise).pipe(
          Effect.andThen(Effect.succeed({ file: "/tmp/stale-discard.env" })),
        );
      }
      return Effect.fail(new SecretRequestError({ reason: "store_failed" }));
    });

    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await vi.waitFor(() => {
      expect(
        appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.pastedSecretFiles,
      ).toBe(true);
      expect(
        appAtomRegistry.get(serverEnvironment.storePastedSecret.permissionAtom(ENVIRONMENT_ID)),
      ).toBe(true);
    });
    const editor = page.getByRole("textbox", { name: "Message Discard Reuse" });
    await expect.element(editor).toBeVisible();
    pasteText(editor.element(), `OPENAI_API_KEY=${FIRST_KEY}\nANTHROPIC_API_KEY=${SECOND_KEY}`);
    const chips = page.getByTestId("pasted-secret-chips");
    await expect.element(chips.getByRole("button", { name: "OPENAI_API_KEY" })).toBeVisible();
    await userEvent.click(chips.getByRole("button", { name: "Secure all" }));
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const staleToken = capturePendingKeySaveToken(threadKey);

    // Clear content mid-save and immediately reuse the same owner id with a new key.
    await act(() => useComposerDraftStore.getState().clearComposerContent(threadRef));
    expect(hasPendingKeys(threadKey)).toBe(false);
    expect(isSavingPendingKeys(threadKey)).toBe(false);
    const replacementKey = appendPendingKeys(
      [],
      [
        {
          name: "GEMINI_API_KEY",
          value: "AIzaSyntheticReplacement000111222333",
          text: "GEMINI_API_KEY=AIzaSyntheticReplacement000111222333",
        },
      ],
    );
    await act(() => setPendingKeys(threadKey, replacementKey));
    expect(hasPendingKeys(threadKey)).toBe(true);

    firstGate.resolve();
    await vi.waitFor(() => {
      expect(finishSavingPendingKeys).toHaveBeenCalledWith(threadKey, staleToken, null);
    });

    expect(calls).toHaveLength(1);
    expect(hasPendingKeys(threadKey)).toBe(true);
    expect(isSavingPendingKeys(threadKey)).toBe(false);
    expect(pendingKeyError(threadKey)).toBeNull();
    const promptAfter = useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "";
    expect(promptAfter).not.toContain("/tmp/stale-discard.env");
    await expect.element(chips.getByRole("button", { name: "GEMINI_API_KEY" })).toBeVisible();
  });

  it("aborts stale environment saves when a draft retargets across environments during Secure all", async () => {
    using _reset = setupPastedSecretTest();
    const projectAlpha = ProjectId.make("project-alpha");
    const otherEnv = EnvironmentId.make("env-retarget-dest");
    const projectBeta = ProjectId.make("project-beta");
    const draftId = DraftId.make("draft-retarget-secure");
    using _environment = installFakeEnvironment([], {
      extraProjects: [{ id: projectAlpha, title: "alpha" }],
    });
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        "logical:draft-retarget",
        scopeProjectRef(ENVIRONMENT_ID, projectAlpha),
        draftId,
      );
    const firstGate = deferred<void>();
    const calls: SecretStorePastedInput[] = [];
    using _rpc = answerRpc(WS_METHODS.secretsStorePasted, (input: SecretStorePastedInput) => {
      calls.push(input);
      if (calls.length === 1) {
        return Effect.promise(() => firstGate.promise).pipe(
          Effect.andThen(Effect.succeed({ file: "/tmp/stale-origin-env.env" })),
        );
      }
      return Effect.succeed({ file: "/tmp/second-origin-env.env" });
    });

    await page.viewport(1400, 900);
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await vi.waitFor(() => {
      expect(
        appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.pastedSecretFiles,
      ).toBe(true);
      expect(
        appAtomRegistry.get(serverEnvironment.storePastedSecret.permissionAtom(ENVIRONMENT_ID)),
      ).toBe(true);
    });
    const editor = page.getByRole("textbox").first();
    await expect.element(editor).toBeVisible();
    pasteText(editor.element(), `OPENAI_API_KEY=${FIRST_KEY}\nANTHROPIC_API_KEY=${SECOND_KEY}`);
    const chips = page.getByTestId("pasted-secret-chips");
    await expect.element(chips.getByRole("button", { name: "OPENAI_API_KEY" })).toBeVisible();
    await userEvent.click(chips.getByRole("button", { name: "Secure all" }));
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const staleToken = capturePendingKeySaveToken(draftId);

    // Retarget the same draft id to a project on another environment while key 1 is in flight.
    await act(() =>
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(
          "logical:draft-retarget",
          scopeProjectRef(otherEnv, projectBeta),
          draftId,
        ),
    );
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.environmentId).toBe(otherEnv);
    expect(isSavingPendingKeys(draftId)).toBe(false);
    expect(hasPendingKeys(draftId)).toBe(true);

    firstGate.resolve();
    await vi.waitFor(() => {
      expect(finishSavingPendingKeys).toHaveBeenCalledWith(draftId, staleToken, null);
    });

    expect(calls).toHaveLength(1);
    expect(hasPendingKeys(draftId)).toBe(true);
    expect(isSavingPendingKeys(draftId)).toBe(false);
    expect(pendingKeyError(draftId)).toBeNull();
    const promptAfter = useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "";
    expect(promptAfter).not.toContain("/tmp/stale-origin-env.env");
    expect(promptAfter).not.toContain("/tmp/second-origin-env.env");
    expect(promptAfter).not.toContain(FIRST_KEY);
    expect(promptAfter).not.toContain(SECOND_KEY);
  });
});
