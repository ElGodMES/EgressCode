import { describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
} from "@egresscode/contracts";

const testState = vi.hoisted(() => {
  let completeProjectFileRead: (value: null) => void = () => undefined;
  let projectFileRead = Promise.resolve<null>(null);
  let projectRemoved = false;
  let connectedEnvironmentIds = ["environment-primary", "environment-ssh"];
  let primaryProviders: Array<Record<string, unknown>> = [
    { instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready" },
  ];
  let sshProviders: Array<Record<string, unknown>> = [
    { instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready" },
  ];
  let openDraftSession: {
    readonly environmentId: string;
    readonly logicalProjectKey: string;
    readonly promotedTo: null;
    readonly threadId: string;
    readonly createdAt: string;
    readonly runtimeMode: string;
    readonly interactionMode: string;
  } | null = null;
  let openDraftComposer: Record<string, unknown> | null = null;
  let stickyState: {
    readonly stickyModelSelectionByProvider: Record<string, { instanceId: string; model: string }>;
    readonly stickyModelSelectionEnvironmentByProvider: Record<string, string>;
    readonly stickyActiveProvider: string | null;
    readonly stickyActiveProviderEnvironmentId: string | null;
  } = {
    stickyModelSelectionByProvider: {},
    stickyModelSelectionEnvironmentByProvider: {},
    stickyActiveProvider: null,
    stickyActiveProviderEnvironmentId: null,
  };
  let targetSettings: Record<string, unknown> = {
    defaultThreadEnvMode: "local" as "local" | "worktree" | null,
    newWorktreesStartFromOrigin: false,
    defaultModelSelection: null,
    defaultRuntimeMode: "full-access" as RuntimeMode,
    providerInstances: {},
  };
  let storedDraft: {
    readonly draftId: string;
    readonly environmentId: string;
    readonly promotedTo: null;
    readonly threadId: string;
  } | null = null;
  let openDraftRoute: { readonly kind: "draft"; readonly draftId: string } | null = null;
  let draftsWithUserText = new Set<string>();
  const router = {
    state: {
      location: { href: "/" },
      matches: [{ params: {} }],
    },
    navigate: vi.fn(async (request: { readonly params: { readonly draftId: string } }) => {
      router.state.location.href = `/draft/${request.params.draftId}`;
    }),
    buildLocation: (request: { readonly params: { readonly draftId: string } }) => ({
      href: `/draft/${request.params.draftId}`,
    }),
  };
  const draftStore = {
    get stickyModelSelectionByProvider() {
      return stickyState.stickyModelSelectionByProvider;
    },
    get stickyModelSelectionEnvironmentByProvider() {
      return stickyState.stickyModelSelectionEnvironmentByProvider;
    },
    get stickyActiveProvider() {
      return stickyState.stickyActiveProvider;
    },
    get stickyActiveProviderEnvironmentId() {
      return stickyState.stickyActiveProviderEnvironmentId;
    },
    getComposerDraft: vi.fn((draftId: string) =>
      openDraftComposer !== null && openDraftRoute?.draftId === draftId
        ? { draftId, ...openDraftComposer }
        : { draftId },
    ),
    getDraftSessionByLogicalProjectKey: vi.fn(() => storedDraft),
    getDraftSession: vi.fn(() =>
      openDraftRoute === null
        ? null
        : (openDraftSession ?? {
            environmentId: "environment-ssh",
            logicalProjectKey: "remote-project",
            promotedTo: null,
            threadId: "thread-open",
            createdAt: "2026-01-01T00:00:00.000Z",
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
    ),
    getDraftThread: vi.fn(() => null),
    applyStickyState: vi.fn(),
    setDraftThreadContext: vi.fn(),
    setLogicalProjectDraftThreadId: vi.fn(),
    setModelSelection: vi.fn(),
    setPrompt: vi.fn(),
  };

  return {
    completeProjectFileRead: (value: null) => completeProjectFileRead(value),
    draftStore,
    get projectFileRead() {
      return projectFileRead;
    },
    get projectRemoved() {
      return projectRemoved;
    },
    get connectedEnvironmentIds() {
      return connectedEnvironmentIds;
    },
    disconnect(environmentId: string) {
      connectedEnvironmentIds = connectedEnvironmentIds.filter((id) => id !== environmentId);
    },
    removeProject() {
      projectRemoved = true;
    },
    hasUserText: (draft: { readonly draftId?: string } | null | undefined) =>
      draft?.draftId !== undefined && draftsWithUserText.has(draft.draftId),
    giveUserText(draftId: string) {
      draftsWithUserText = new Set([...draftsWithUserText, draftId]);
    },
    get openDraftRoute() {
      return openDraftRoute;
    },
    registerDraft(draft: NonNullable<typeof storedDraft>) {
      storedDraft = draft;
    },
    openEmptyDraft(draftId: string) {
      openDraftRoute = { kind: "draft", draftId };
    },
    get targetSettings() {
      return targetSettings;
    },
    get primaryProviders() {
      return primaryProviders;
    },
    get sshProviders() {
      return sshProviders;
    },
    setProviders(
      nextPrimary: Array<Record<string, unknown>>,
      nextSsh: Array<Record<string, unknown>>,
    ) {
      primaryProviders = nextPrimary;
      sshProviders = nextSsh;
    },
    setTargetSettingsPatch(patch: Record<string, unknown>) {
      targetSettings = { ...targetSettings, ...patch };
    },
    setOpenDraftCarry(input: {
      readonly draftId: string;
      readonly environmentId: string;
      readonly activeProvider: string;
      readonly model: string;
    }) {
      openDraftRoute = { kind: "draft", draftId: input.draftId };
      openDraftSession = {
        environmentId: input.environmentId,
        logicalProjectKey: "other-project",
        promotedTo: null,
        threadId: "thread-carry",
        createdAt: "2026-01-01T00:00:00.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
      };
      openDraftComposer = {
        activeProvider: input.activeProvider,
        modelSelectionByProvider: {
          [input.activeProvider]: { instanceId: input.activeProvider, model: input.model },
        },
        modelSelectionExplicit: true,
      };
    },
    setStickyState(next: typeof stickyState) {
      stickyState = next;
    },
    reset(
      nextStoredDraft: typeof storedDraft,
      workspaceDefaults = {
        envMode: "local" as "local" | "worktree" | null,
        startFromOrigin: false,
      },
    ) {
      storedDraft = nextStoredDraft;
      openDraftRoute = null;
      openDraftSession = null;
      openDraftComposer = null;
      stickyState = {
        stickyModelSelectionByProvider: {},
        stickyModelSelectionEnvironmentByProvider: {},
        stickyActiveProvider: null,
        stickyActiveProviderEnvironmentId: null,
      };
      primaryProviders = [
        { instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready" },
      ];
      sshProviders = [
        { instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready" },
      ];
      draftsWithUserText = new Set();
      projectRemoved = false;
      connectedEnvironmentIds = ["environment-primary", "environment-ssh"];
      targetSettings = {
        defaultThreadEnvMode: workspaceDefaults.envMode,
        newWorktreesStartFromOrigin: workspaceDefaults.startFromOrigin,
        defaultModelSelection: null,
        defaultRuntimeMode: "full-access",
        providerInstances: {},
      };
      router.state.location.href = "/";
      router.navigate.mockClear();
      draftStore.applyStickyState.mockClear();
      draftStore.setDraftThreadContext.mockClear();
      draftStore.setLogicalProjectDraftThreadId.mockClear();
      draftStore.setModelSelection.mockClear();
      draftStore.setPrompt.mockClear();
      projectFileRead = new Promise<null>((resolve) => {
        completeProjectFileRead = resolve;
      });
    },
    router,
  };
});

const testServerConfigs = () =>
  new Map([
    [
      "environment-primary",
      {
        providers: testState.primaryProviders,
        settings: {
          ...testState.targetSettings,
          providerInstances: {},
          newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin,
        },
      },
    ],
    [
      "environment-ssh",
      {
        providers: testState.sshProviders,
        settings: testState.targetSettings,
      },
    ],
  ]);

vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === "connected-environment-ids"
        ? testState.connectedEnvironmentIds
        : testServerConfigs(),
  },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "primary-settings"
      ? { newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin }
      : testServerConfigs(),
}));
vi.mock("@egresscode/client-runtime/environment", () => ({
  scopedProjectKey: (ref: { environmentId: string; projectId: string }) =>
    `${ref.environmentId}:${ref.projectId}`,
  scopeProjectRef: (environmentId: string, projectId: string) => ({ environmentId, projectId }),
  scopeThreadRef: (environmentId: string, threadId: string) => ({ environmentId, threadId }),
}));
vi.mock("@egresscode/contracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@egresscode/contracts")>()),
  DEFAULT_RUNTIME_MODE: "default",
  DEFAULT_SERVER_SETTINGS: {},
}));
vi.mock("@egresscode/shared/projectSettings", () => ({
  resolveProjectSettings: (
    settings: Record<string, unknown>,
    _projectId: unknown,
    _project: unknown,
    projectFile?: { defaultThreadEnvMode?: "local" | "worktree" } | null,
  ) => ({
    settings:
      projectFile === undefined
        ? settings
        : {
            ...settings,
            defaultThreadEnvMode:
              settings.defaultThreadEnvMode ?? projectFile?.defaultThreadEnvMode ?? "local",
          },
    sources: { defaultModelSelection: "environment", defaultThreadEnvMode: "environment" },
    overrides: {},
  }),
  resolveNewThreadEnvMode: (input: {
    projectSettings: { settings: { defaultThreadEnvMode: "local" | "worktree" } };
  }) => input.projectSettings.settings.defaultThreadEnvMode,
}));
vi.mock("@tanstack/react-router", () => ({
  useParams: () => null,
  useRouter: () => testState.router,
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <T>(callback: T) => callback,
  useMemo: <T>(factory: () => T) => factory(),
}));
vi.mock("../components/Sidebar.logic", () => ({
  orderItemsByPreferredIds: ({ items }: { items: unknown[] }) => items,
}));
vi.mock("../composerDraftStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../composerDraftStore")>();
  const useComposerDraftStore = Object.assign(() => null, {
    getState: () => testState.draftStore,
  });
  return {
    composerDraftHasUserContent: (draft: { readonly draftId?: string } | null | undefined) =>
      testState.hasUserText(draft),
    markPromotedDraftThreadByRef: vi.fn(),
    resolveEligibleStickyState: actual.resolveEligibleStickyState,
    useComposerDraftStore,
  };
});
vi.mock("../lib/chatThreadActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/chatThreadActions")>()),
  hasExplicitComposerModelSelection: () => false,
}));
vi.mock("../providerInstances", () => ({
  resolveDefaultProviderModelSelection: () => null,
  resolveProjectDefaultProviderModelSelection: () => null,
}));
vi.mock("../lib/ecProjectFileDefaults", () => ({
  readEcProjectFile: () => testState.projectFileRead,
}));
vi.mock("../lib/utils", () => ({
  newDraftId: () => "draft-delayed",
  newThreadId: () => "thread-delayed",
}));
vi.mock("@egresscode/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "remote-project",
  getProjectOrderKey: () => "remote-project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../state/entities", () => {
  const project = {
    id: "project-remote",
    environmentId: "environment-ssh",
    workspaceRoot: "/remote/project",
    defaultThreadEnvMode: null,
    defaultModelSelection: null,
  };
  return {
    readProject: () => (testState.projectRemoved ? null : project),
    readProjects: () => (testState.projectRemoved ? [] : [project]),
    readThreadShell: () => null,
    readThreadShells: () => [],
    useProjects: () => [],
    useThread: () => null,
  };
});
vi.mock("../state/projects", () => ({ defaultProjectFallbackReadyAtom: () => true }));
vi.mock("../state/olderSettledShelf", () => ({ readUnloadedThreadCount: () => 0 }));
vi.mock("../state/presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: "connected-environment-ids" },
}));
vi.mock("../state/server", () => ({
  environmentServerConfigsAtom: {},
  primaryServerSettingsAtom: "primary-settings",
}));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteTarget: () => testState.openDraftRoute,
}));
vi.mock("../uiStateStore", () => ({
  legacyProjectCwdPreferenceKey: () => "remote-project",
  useUiStateStore: () => [],
}));
vi.mock("./useSettings", () => ({ getClientSettings: () => ({}) }));

import { resolveDefaultProjectRef, useNewThreadHandler } from "./useHandleNewThread";

describe.each([
  ["new", null],
  [
    "reusable",
    {
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-existing",
    },
  ],
])("useNewThreadHandler with a %s draft", (_, draft) => {
  it("abandons a delayed draft open when the user navigates elsewhere", async () => {
    testState.reset(draft);
    const openThread = useNewThreadHandler();
    const pendingOpen = openThread(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { replace: true },
    );

    testState.router.state.location.href = "/usage";
    testState.completeProjectFileRead(null);
    await pendingOpen;

    expect(testState.router.state.location.href).toBe("/usage");
    expect(testState.router.navigate).not.toHaveBeenCalled();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).not.toHaveBeenCalled();
  });

  it("resolves to the draft another opener showed for the same project meanwhile", async () => {
    testState.reset(draft);
    const pendingOpen = useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { replace: true },
    );

    // The location moves before the route matches do.
    testState.registerDraft({
      draftId: "draft-home",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-home",
    });
    testState.router.state.location.href = "/draft/draft-home";
    testState.completeProjectFileRead(null);

    await expect(pendingOpen).resolves.toEqual({
      draftId: "draft-home",
      threadId: "thread-home",
    });
    expect(testState.router.navigate).not.toHaveBeenCalled();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).not.toHaveBeenCalled();
  });

  it("sets the prompt before the draft shows", async () => {
    testState.reset(draft);
    const pendingOpen = useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { prompt: "Read the playbook. " },
    );

    testState.completeProjectFileRead(null);
    const opened = await pendingOpen;

    expect(testState.draftStore.setPrompt).toHaveBeenCalledWith(
      opened?.draftId,
      "Read the playbook. ",
    );
    expect(testState.draftStore.setPrompt.mock.invocationCallOrder[0]).toBeLessThan(
      testState.router.navigate.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("abandons a delayed draft open when the project is removed meanwhile", async () => {
    testState.reset(draft);
    const pendingOpen = useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { replace: true },
    );

    testState.removeProject();
    testState.completeProjectFileRead(null);

    await expect(pendingOpen).resolves.toBeNull();
    expect(testState.router.navigate).not.toHaveBeenCalled();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).not.toHaveBeenCalled();
  });
});

describe("useNewThreadHandler", () => {
  it("keeps the text of a draft that gained some while it waited", async () => {
    testState.reset(null);
    const raced = {
      draftId: "draft-raced",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-raced",
    };
    testState.draftStore.getDraftSessionByLogicalProjectKey
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(raced as never);
    testState.giveUserText("draft-raced");

    const opened = await useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { prompt: "Read the playbook. " },
    );

    expect(opened?.draftId).toBe("draft-raced");
    expect(testState.draftStore.setPrompt).not.toHaveBeenCalled();
  });

  it("seeds the prompt into the empty draft that is already open", async () => {
    testState.reset(null);
    testState.openEmptyDraft("draft-open");

    const opened = await useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { prompt: "Read the playbook. " },
    );

    expect(opened?.draftId).toBe("draft-open");
    expect(testState.draftStore.setPrompt).toHaveBeenCalledWith(
      "draft-open",
      "Read the playbook. ",
    );
  });

  it("opens the draft without waiting on a project file from an offline machine", async () => {
    testState.reset(null, { envMode: null, startFromOrigin: false });
    testState.disconnect("environment-ssh");

    const opened = await useNewThreadHandler()({
      environmentId: "environment-ssh",
      projectId: "project-remote",
    } as never);

    expect(opened).toEqual({ draftId: "draft-delayed", threadId: "thread-delayed" });
    expect(testState.router.navigate).toHaveBeenCalledOnce();
  });

  it("blocks cross-server carry and passes destination billing metadata when codex is remapped to openai on the target server", async () => {
    testState.reset(null);
    testState.setProviders(
      [{ instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready" }],
      [{ instanceId: "codex", driver: "openai", enabled: true, installed: true, status: "ready" }],
    );
    testState.setTargetSettingsPatch({
      providerInstances: {
        codex: { driver: ProviderDriverKind.make("openai"), enabled: true, config: {} },
      },
    });
    testState.setOpenDraftCarry({
      draftId: "draft-from-primary",
      environmentId: "environment-primary",
      activeProvider: "codex",
      model: "gpt-5.4",
    });

    await useNewThreadHandler()({
      environmentId: EnvironmentId.make("environment-ssh"),
      projectId: ProjectId.make("project-remote"),
    });

    expect(testState.draftStore.setModelSelection).not.toHaveBeenCalled();
    expect(testState.draftStore.applyStickyState).toHaveBeenCalledWith(
      "draft-delayed",
      expect.objectContaining({
        targetEnvironmentId: "environment-ssh",
        billingSourcesForEnvironment: expect.any(Function),
      }),
    );
    const applyArgs = testState.draftStore.applyStickyState.mock.calls[0]?.[1] as {
      readonly billingSourcesForEnvironment: (id: EnvironmentId) => unknown;
    };
    const { resolveEligibleStickyState } = await import("../composerDraftStore");
    const eligible = resolveEligibleStickyState(
      {
        stickyModelSelectionByProvider: {
          [ProviderInstanceId.make("codex")]: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
        },
        stickyModelSelectionEnvironmentByProvider: {
          [ProviderInstanceId.make("codex")]: EnvironmentId.make("environment-primary"),
        },
        stickyActiveProvider: ProviderInstanceId.make("codex"),
        stickyActiveProviderEnvironmentId: EnvironmentId.make("environment-primary"),
      },
      EnvironmentId.make("environment-ssh"),
      { billingSourcesForEnvironment: applyArgs.billingSourcesForEnvironment as never },
    );
    expect(eligible.activeProvider).toBeNull();
    expect(eligible.modelSelectionByProvider).toEqual({});
  });

  it("preserves verified non-native carry across servers and remaps reusable drafts before applying sticky state", async () => {
    const reusable = {
      draftId: "draft-reusable-cross",
      environmentId: "environment-primary",
      promotedTo: null,
      threadId: "thread-reusable-cross",
    };
    testState.reset(reusable);
    testState.setOpenDraftCarry({
      draftId: "draft-from-primary",
      environmentId: "environment-primary",
      activeProvider: "codex",
      model: "gpt-5.4",
    });

    await useNewThreadHandler()({
      environmentId: EnvironmentId.make("environment-ssh"),
      projectId: ProjectId.make("project-remote"),
    });

    expect(
      testState.draftStore.setLogicalProjectDraftThreadId.mock.invocationCallOrder[0],
    ).toBeLessThan(testState.draftStore.applyStickyState.mock.invocationCallOrder[0] ?? Infinity);
    expect(testState.draftStore.setModelSelection).toHaveBeenCalledWith(
      "draft-reusable-cross",
      { instanceId: "codex", model: "gpt-5.4" },
      { replaceOptions: true },
    );
  });
});

describe("default project selection", () => {
  it("prefers the last used project in its environment and falls back when unavailable", () => {
    const projects = [
      { id: "project", environmentId: "first", workspaceRoot: "/first" },
      { id: "project", environmentId: "last-used", workspaceRoot: "/last-used" },
    ].map((project) => ({
      ...project,
      id: project.id as ProjectId,
      environmentId: project.environmentId as EnvironmentId,
      title: project.environmentId,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-09T00:00:00.000Z",
      updatedAt: "2026-11-09T00:00:00.000Z",
    }));
    expect(resolveDefaultProjectRef(projects, [], "last-used:project")).toEqual({
      environmentId: "last-used",
      projectId: "project",
    });
    expect(
      resolveDefaultProjectRef(projects.slice(0, 1), [], "last-used:project", false),
    ).toBeNull();
    expect(resolveDefaultProjectRef(projects.slice(0, 1), [], "last-used:project")).toEqual({
      environmentId: "first",
      projectId: "project",
    });
    expect(
      resolveDefaultProjectRef(
        [projects[0]!, { ...projects[1]!, archivedAt: "2026-11-09T00:00:00.000Z" }],
        [],
        "last-used:project",
      ),
    ).toEqual({ environmentId: "first", projectId: "project" });
  });
});
