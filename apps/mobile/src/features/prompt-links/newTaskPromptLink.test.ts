import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
} from "@egresscode/contracts";
import { EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID } from "@egresscode/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  setComposerDraftText: vi.fn(),
  updateComposerDraftSettings: vi.fn(),
  serverConfigsAtom: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyMap<EnvironmentId, ServerConfig>
  >,
}));

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.serverConfigsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(new Map());
  return { environmentServerConfigsAtom: mocks.serverConfigsAtom };
});

vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("@react-navigation/native", () => ({ StackActions: { push: vi.fn(), replace: vi.fn() } }));
vi.mock("gt-react-native", () => ({ msg: (text: string) => text }));
vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));
vi.mock("../../lib/appLinking", () => ({
  findLinkedRoute: vi.fn(),
  findStackRoute: vi.fn(),
  updateLinkedRoute: vi.fn(),
}));
vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: { dispatch: vi.fn(), getRootState: vi.fn() },
}));
vi.mock("../../lib/scopedEntities", () => ({ scopedThreadKey: vi.fn() }));
vi.mock("../../state/projects", () => ({ environmentProjects: {}, projectEnvironment: {} }));
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../../state/threads", () => ({ environmentThreadShells: {} }));
vi.mock("../../state/workspace", () => ({ workspaceConnections: {}, workspaceStateAtom: {} }));
vi.mock("./prompt-link-actions", () => ({
  applyLinkedPromptToThreadDraft: vi.fn(),
  showPromptLinkNotice: vi.fn(),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  createNewTaskDraft: vi.fn(),
  setComposerDraftText: mocks.setComposerDraftText,
  updateComposerDraftSettings: mocks.updateComposerDraftSettings,
  waitForComposerDraftsLoaded: vi.fn(),
}));

import { appAtomRegistry } from "../../state/atom-registry";
import { writeDraft } from "./newTaskPromptLink";

describe("writeDraft (mobile prompt links)", () => {
  const environmentId = EnvironmentId.make("env-mobile");
  const draftKey = "new-task:env-mobile:project-1";

  const makeProvider = (instanceId: string, driver: string, modelSlug: string) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready" as const,
    availability: "available" as const,
    auth: { status: "authenticated" as const },
    models: [
      { slug: modelSlug, name: modelSlug, isCustom: false, isDefault: true, capabilities: null },
    ],
  });

  function setup() {
    mocks.setComposerDraftText.mockReset();
    mocks.updateComposerDraftSettings.mockReset();
    appAtomRegistry.set(mocks.serverConfigsAtom, new Map());
  }

  it("blocks native OpenAI prompt links behind explicit local choice regardless of catalog order", () => {
    setup();
    const savedWork = makeProvider("saved-work", "openai", "gpt-6-luna");
    const personal = makeProvider("private", "openai", "gpt-6-luna");
    const codex = makeProvider("codex", "codex", "gpt-5.4");

    for (const providers of [
      [savedWork, personal, codex],
      [personal, savedWork, codex],
    ]) {
      mocks.setComposerDraftText.mockReset();
      mocks.updateComposerDraftSettings.mockReset();
      appAtomRegistry.set(
        mocks.serverConfigsAtom,
        new Map([[environmentId, { providers } as unknown as ServerConfig]]),
      );

      const unavailable = writeDraft(draftKey, environmentId, {
        prompt: { text: "Check billing guard", hiddenCharacters: 0 },
        provider: "openai",
        model: null,
        pullRequest: null,
      });

      expect(unavailable).toBe(true);
      expect(mocks.setComposerDraftText).toHaveBeenCalledWith(draftKey, "Check billing guard");
      expect(mocks.updateComposerDraftSettings).toHaveBeenCalledWith(draftKey, {
        modelSelection: {
          instanceId: EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID,
          model: "select-model",
        },
      });
    }
  });

  it("preserves requested native model name on explicit-choice placeholder and keeps non-native links working", () => {
    setup();
    const savedWork = makeProvider("saved-work", "openai", "gpt-6-luna");
    const claude = makeProvider("work-claude", "claudeAgent", "claude-sonnet-4-6");
    appAtomRegistry.set(
      mocks.serverConfigsAtom,
      new Map([[environmentId, { providers: [savedWork, claude] } as unknown as ServerConfig]]),
    );

    expect(
      writeDraft(draftKey, environmentId, {
        prompt: { text: "Audit", hiddenCharacters: 0 },
        provider: "openai",
        model: "gpt-6-luna",
        pullRequest: null,
      }),
    ).toBe(true);
    expect(mocks.updateComposerDraftSettings).toHaveBeenLastCalledWith(draftKey, {
      modelSelection: {
        instanceId: EXPLICIT_BILLING_ACCOUNT_REQUIRED_INSTANCE_ID,
        model: "gpt-6-luna",
      },
    });

    expect(
      writeDraft(draftKey, environmentId, {
        prompt: { text: "Hello Claude", hiddenCharacters: 0 },
        provider: "claude",
        model: "claude-sonnet-4-6",
        pullRequest: null,
      }),
    ).toBe(false);
    expect(mocks.updateComposerDraftSettings).toHaveBeenLastCalledWith(draftKey, {
      modelSelection: {
        instanceId: ProviderInstanceId.make("work-claude"),
        model: "claude-sonnet-4-6",
      },
    });
  });
});
