import { PrimaryConnectionTarget } from "@egresscode/client-runtime/connection";
import {
  AuthAccessWriteScope,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_USAGE_SAVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
  ServerConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@egresscode/contracts";
import { applyServerSettingsPatch } from "@egresscode/shared/serverSettings";
import { AsyncResult } from "effect/reactivity";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import {
  readAppearanceModePreference,
  readThemePreference,
  setAppearanceMode,
  setTheme,
} from "../../hooks/useTheme";
import { ensureLocalApi } from "../../localApi";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import {
  readEnvironment,
  useEnvironment,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useProjects } from "../../state/entities";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { GeneralSettingsPanel, useSettingsRestore } from "./SettingsPanels";
import { TeamExecutionBudgets } from "./UsageProviderSettings";
import { AppearanceSettingsPanel } from "./AppearanceSettingsPanel";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { SystemSettingsPanel } from "./SystemSettingsPanel";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { SettingsScopeProvider } from "./SettingsScopeContext";

vi.mock(import("../../lib/archivedThreadsState"), { spy: true });
vi.mock(import("../../state/environments"), { spy: true });
vi.mock(import("../../state/session"), { spy: true });
vi.mock(import("../../state/entities"), { spy: true });
vi.mock(import("../../state/use-atom-command"), { spy: true });

const decodeServerConfig = Schema.decodeSync(ServerConfig);

function connectedEnvironment(
  label: string,
): ReturnType<typeof useEnvironments>["environments"][number] {
  const environmentId = EnvironmentId.make(label);
  const serverConfig = decodeServerConfig({
    environment: {
      environmentId,
      label,
      platform: { os: "windows", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "ec_session",
    },
    cwd: "/workspace",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {
      sidebarAutoSettleAfterDays: 42,
      responseStreamingMode: "turn",
      enableAgentBrowserAccess: false,
    },
  });
  return {
    environmentId,
    label,
    displayUrl: "http://localhost:12345",
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig,
  };
}

function RestoreControl() {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore();
  return (
    <button
      type="button"
      disabled={changedSettingLabels.length === 0}
      onClick={() => void restoreDefaults()}
    >
      Restore device defaults
    </button>
  );
}

function setup(
  stack: DisposableStack,
  dirtyDevice: boolean,
  environments = [connectedEnvironment("Desk"), connectedEnvironment("Server")],
) {
  const [primary] = environments;
  let currentEnvironments = environments;
  vi.mocked(useEnvironments).mockImplementation(() => ({
    isReady: true,
    networkStatus: "online",
    environments: currentEnvironments,
    presentationById: new Map(currentEnvironments.map((entry) => [entry.environmentId, entry])),
  }));
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary!.environmentId);
  vi.mocked(readEnvironment).mockImplementation(
    (id) => currentEnvironments.find((entry) => entry.environmentId === id) ?? null,
  );
  vi.mocked(useEnvironment).mockImplementation((id) => (id ? readEnvironment(id) : null));
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useProjects).mockReturnValue([]);
  vi.mocked(useEnvironmentsWithScope).mockImplementation(
    (entries) => new Set(entries.map((entry) => entry.environmentId)),
  );
  const serverWrite = vi.fn(
    async (request: { environmentId: EnvironmentId; input: { patch: ServerSettingsPatch } }) => {
      const environment = readEnvironment(request.environmentId)!;
      const settings = applyServerSettingsPatch(
        environment.serverConfig!.settings,
        request.input.patch,
      );
      currentEnvironments = currentEnvironments.map((entry) =>
        entry.environmentId === environment.environmentId
          ? { ...entry, serverConfig: { ...entry.serverConfig!, settings } }
          : entry,
      );
      return AsyncResult.success(settings);
    },
  );
  vi.mocked(useAtomCommand).mockReturnValue(serverWrite as ReturnType<typeof useAtomCommand>);
  stack.defer(() => {
    vi.mocked(useEnvironments).mockRestore();
    vi.mocked(usePrimaryEnvironmentId).mockRestore();
    vi.mocked(readEnvironment).mockRestore();
    vi.mocked(useEnvironment).mockRestore();
    vi.mocked(readEnvironmentScope).mockRestore();
    vi.mocked(useEnvironmentsWithScope).mockRestore();
    vi.mocked(useProjects).mockRestore();
    vi.mocked(useAtomCommand).mockRestore();
  });

  const api = ensureLocalApi();
  const confirm = vi.spyOn(api.dialogs, "confirm").mockResolvedValue(true);
  const persist = vi.spyOn(api.persistence, "setClientSettings").mockResolvedValue();
  stack.defer(() => {
    confirm.mockRestore();
    persist.mockRestore();
  });
  const previousSettings = getClientSettings();
  const previousTheme = readThemePreference();
  const previousMode = readAppearanceModePreference(previousTheme);
  stack.defer(() => {
    __setClientSettingsForTests(previousSettings);
    setTheme(previousTheme);
    setAppearanceMode(previousMode);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    wordWrap: dirtyDevice ? !DEFAULT_CLIENT_SETTINGS.wordWrap : DEFAULT_CLIENT_SETTINGS.wordWrap,
  });
  setTheme(dirtyDevice ? "dark" : "system");
  setAppearanceMode(dirtyDevice ? "dark" : "system");
  return { confirm, persist, serverWrite };
}

it("does not offer device restore when only the two connected servers have changes", async () => {
  using stack = new DisposableStack();
  const { confirm, persist, serverWrite } = setup(stack, false);
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <RestoreControl />
    </SettingsScopeProvider>,
  );

  await expect
    .element(screen.getByRole("button", { name: "Restore device defaults" }))
    .toBeDisabled();
  expect(confirm).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
  expect(serverWrite).not.toHaveBeenCalled();
});

it("restores the theme and client preferences without writing to either connected server", async () => {
  using stack = new DisposableStack();
  const { confirm, persist, serverWrite } = setup(stack, true);
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <RestoreControl />
    </SettingsScopeProvider>,
  );

  const restore = screen.getByRole("button", { name: "Restore device defaults" });
  await userEvent.click(restore);

  expect(confirm).toHaveBeenCalledWith(
    "Restore default settings?\nThis will reset: Theme, Follow system, Word wrap.",
    { variant: "destructive" },
  );
  expect(readThemePreference()).toBe("system");
  expect(readAppearanceModePreference(readThemePreference())).toBe("system");
  await vi.waitFor(() => expect(persist).toHaveBeenCalledWith(DEFAULT_CLIENT_SETTINGS));
  expect(serverWrite).not.toHaveBeenCalled();
  await expect.element(restore).toBeDisabled();
});

function selectProject(environment: ReturnType<typeof connectedEnvironment>) {
  const project = {
    id: ProjectId.make("repo"),
    environmentId: environment.environmentId,
    title: "Repo",
    workspaceRoot: "/repo",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
  vi.mocked(useProjects).mockReturnValue([project]);
  const [group] = buildSidebarProjectSnapshots({
    projects: [project],
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: environment.environmentId,
    resolveEnvironmentLabel: () => environment.label,
  });
  return { project: group!.projectKey };
}

it("persists device appearance and notifications with a project selected without writing to a server", async () => {
  using stack = new DisposableStack();
  const desk = connectedEnvironment("Desk");
  const { persist, serverWrite } = setup(stack, false, [desk]);
  await using screen = await render(
    <SettingsScopeProvider search={selectProject(desk)} onChange={() => {}}>
      <GeneralSettingsPanel />
      <AppearanceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await userEvent.click(screen.getByRole("switch", { name: "In-app notifications" }));
  await userEvent.click(screen.getByRole("combobox", { name: "Thread notifications" }));
  await userEvent.click(page.getByRole("option", { name: "Sound only" }));
  await userEvent.click(screen.getByRole("combobox", { name: "Chat width" }));
  await userEvent.click(page.getByRole("option", { name: "Wide" }));
  const contrast = screen.getByRole("slider", { name: "Contrast", exact: true });
  (contrast.element() as HTMLInputElement).focus();
  await userEvent.keyboard("{ArrowRight}");

  const expected = {
    inAppNotificationsEnabled: true,
    notificationMode: "sound",
    chatWidth: "wide",
    appearanceContrast: DEFAULT_CLIENT_SETTINGS.appearanceContrast + 5,
  };
  await vi.waitFor(() =>
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining(expected)),
  );
  expect(getClientSettings()).toMatchObject(expected);
  expect(serverWrite).not.toHaveBeenCalled();
});

it("keeps per-project permissions in Projects instead of Agent Teams", async () => {
  using stack = new DisposableStack();
  const desk = connectedEnvironment("Desk");
  setup(stack, false, [desk]);
  const search = selectProject(desk);
  const settings = (category: "teams" | "project") => (
    <SettingsScopeProvider search={search} onChange={() => {}}>
      <ProjectDefaultsSettings category={category} />
    </SettingsScopeProvider>
  );
  await using screen = await render(settings("teams"));
  const permissions = screen.getByRole("combobox", { name: "Default permissions" });
  await expect.element(permissions).not.toBeInTheDocument();
  await screen.rerender(settings("project"));
  await expect.element(permissions).toBeVisible();
});

it("offers pairing and authorized clients only for the project machine", async () => {
  using stack = new DisposableStack();
  const desk = connectedEnvironment("Desk");
  const server = connectedEnvironment("Server");
  setup(stack, false, [desk, server]);
  const access = vi
    .mocked(useEnvironmentScope)
    .mockImplementation(
      (environmentId, scope) =>
        environmentId === server.environmentId && scope === AuthAccessWriteScope,
    );
  stack.defer(() => access.mockRestore());
  await using screen = await render(
    <SettingsScopeProvider search={selectProject(server)} onChange={() => {}}>
      <SystemSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/maintenance" },
  );
  await expect.element(screen.getByRole("heading", { name: "Pair iPhone" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Authorized clients/ })).toBeVisible();
  const pairingSection = page.elementLocator(
    screen.container.querySelector("#connections-environment")!,
  );
  await expect
    .element(pairingSection.getByRole("heading", { name: server.label, exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("combobox", { name: "Environment", exact: true }))
    .not.toBeInTheDocument();
});

it("keeps System Advanced closed until opened even when archived threads exist", async () => {
  using stack = new DisposableStack();
  const desk = connectedEnvironment("Desk");
  setup(stack, false, [desk]);
  const projectId = ProjectId.make("archive-project");
  const id = ThreadId.make("archived");
  const instanceId = ProviderInstanceId.make("codex");
  const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
  const archive: OrchestrationV2ArchivedShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [
      {
        id: projectId,
        title: "Project",
        workspaceRoot: "/workspace/archive",
        defaultModelSelection: null,
        repositoryIdentity: null,
        scripts: [],
        createdAt: DateTime.formatIso(at),
        updatedAt: DateTime.formatIso(at),
      },
    ],
    threads: [
      {
        id,
        projectId,
        title: "Archived only",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        branch: null,
        worktreePath: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        activeProviderThreadId: null,
        lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        latestRunId: null,
        activeRunId: null,
        status: "idle",
        createdBy: "user",
        creationSource: "web",
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        latestUserMessageAt: null,
        hasActionableProposedPlan: false,
        itemCount: 0,
        visibleItemCount: 0,
        createdAt: at,
        updatedAt: at,
        archivedAt: at,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    ],
  };
  const snapshots = vi.mocked(useArchivedThreadSnapshots).mockImplementation((selected) => ({
    snapshots: selected.includes(desk.environmentId)
      ? [{ environmentId: desk.environmentId, snapshot: archive }]
      : [],
    error: null,
    isLoading: false,
    refresh: () => {},
  }));
  stack.defer(() => snapshots.mockRestore());
  await using screen = await render(
    <SettingsScopeProvider search={{ machine: desk.environmentId }} onChange={() => {}}>
      <SystemSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/maintenance" },
  );
  const advanced = screen.container.querySelector<HTMLDetailsElement>("#system-advanced");
  expect(advanced?.open).toBe(false);
  await expect.element(screen.getByText("Archived only", { exact: true })).not.toBeInTheDocument();
  await screen.getByText("Advanced", { exact: true }).click();
  await expect.element(screen.getByText("Archived only", { exact: true })).toBeVisible();
});

function customBudgetEnvironment(
  label: string,
  budget: NonNullable<ServerSettings["usageSaver"]["customBudget"]>,
) {
  const environment = connectedEnvironment(label);
  return {
    ...environment,
    serverConfig: {
      ...environment.serverConfig!,
      settings: {
        ...environment.serverConfig!.settings,
        usageSaver: {
          mode: "custom" as const,
          preserveVerificationQuality: true,
          customBudget: budget,
        },
      },
    },
  };
}

it("keeps each machine's limits when toggling verification quality and ignores untouched inputs", async () => {
  using stack = new DisposableStack();
  const desk = customBudgetEnvironment("Desk", { maxTotalTokens: 9000, maxCostUsd: 1.23456 });
  const server = customBudgetEnvironment("Server", {
    maxTotalTokens: 19000,
    maxMcpCalls: 7,
    maxCostUsd: 2.34567,
  });
  const { serverWrite } = setup(stack, false, [desk, server]);
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <TeamExecutionBudgets />
    </SettingsScopeProvider>,
  );
  await userEvent.click(screen.getByRole("spinbutton", { name: "Max total tokens" }));
  await userEvent.tab();
  const cost = screen.getByRole("spinbutton", { name: "Max cost (USD)" });
  await expect.element(cost).toHaveValue(1.23456);
  await userEvent.click(cost);
  await userEvent.tab();
  expect(serverWrite).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("switch", { name: "Preserve verification quality" }));
  await vi.waitFor(() => expect(serverWrite).toHaveBeenCalledTimes(2));
  for (const target of [desk, server]) {
    expect(serverWrite).toHaveBeenCalledWith({
      environmentId: target.environmentId,
      input: {
        patch: {
          usageSaver: { mode: "custom", preserveVerificationQuality: false },
        },
      },
    });
    expect(readEnvironment(target.environmentId)?.serverConfig?.settings.usageSaver).toEqual({
      ...target.serverConfig.settings.usageSaver,
      preserveVerificationQuality: false,
    });
  }

  const tokens = screen.getByRole("spinbutton", { name: "Max total tokens" });
  await userEvent.fill(tokens, "12000");
  await userEvent.tab();
  await vi.waitFor(() => {
    for (const target of [desk, server]) {
      expect(serverWrite).toHaveBeenCalledWith({
        environmentId: target.environmentId,
        input: {
          patch: {
            usageSaver: {
              mode: "custom",
              preserveVerificationQuality: false,
              customBudget: { maxTotalTokens: 12000 },
            },
          },
        },
      });
      expect(
        readEnvironment(target.environmentId)?.serverConfig?.settings.usageSaver.customBudget,
      ).toEqual({ ...target.serverConfig.settings.usageSaver.customBudget, maxTotalTokens: 12000 });
    }
  });
});

it("clears the custom cap on usage saver reset and keeps it cleared when Settings reopens", async () => {
  using stack = new DisposableStack();
  const desk = customBudgetEnvironment("Desk", { maxTotalTokens: 9000 });
  const { serverWrite } = setup(stack, false, [desk]);
  const open = () =>
    render(
      <AppAtomRegistryProvider>
        <SettingsScopeProvider search={{ machine: desk.environmentId }} onChange={() => {}}>
          <TeamExecutionBudgets />
        </SettingsScopeProvider>
      </AppAtomRegistryProvider>,
    );
  const reset = () => page.getByRole("button", { name: "usage saver", exact: true });
  {
    await using _screen = await open();
    await userEvent.click(reset());
    await vi.waitFor(() =>
      expect(serverWrite).toHaveBeenCalledExactlyOnceWith({
        environmentId: desk.environmentId,
        input: { patch: { usageSaver: { ...DEFAULT_USAGE_SAVER_SETTINGS, customBudget: null } } },
      }),
    );
    await expect.element(reset()).not.toBeInTheDocument();
  }
  await using reopened = await open();
  const mode = reopened.getByRole("combobox", { name: "Usage saver mode" });
  await expect.element(mode).toHaveTextContent("Balanced");
  await expect.element(reset()).not.toBeInTheDocument();
  await userEvent.click(mode);
  await userEvent.click(page.getByRole("option", { name: "Custom budget" }));
  await expect
    .element(reopened.getByRole("spinbutton", { name: "Max total tokens" }))
    .toHaveValue(null);
});

it("resets a secondary machine's usage saver cap from All environments", async () => {
  using stack = new DisposableStack();
  const desk = connectedEnvironment("Desk");
  const server = customBudgetEnvironment("Server", { maxTotalTokens: 9000 });
  setup(stack, false, [desk, server]);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <TeamExecutionBudgets />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>,
  );

  const reset = screen.getByRole("button", { name: "usage saver", exact: true });
  await expect.element(reset).toBeVisible();
  await expect.element(reset).toBeEnabled();
  await userEvent.click(reset);

  await vi.waitFor(() => {
    for (const { environmentId } of [desk, server]) {
      const usageSaver = readEnvironment(environmentId)?.serverConfig?.settings.usageSaver;
      expect(usageSaver).toEqual(DEFAULT_USAGE_SAVER_SETTINGS);
    }
  });
  await expect.element(reset).not.toBeInTheDocument();
});

it("preserves every machine's cap when an incomplete number is blurred", async () => {
  using stack = new DisposableStack();
  const desk = customBudgetEnvironment("Desk", { maxTotalTokens: 9000 });
  const server = customBudgetEnvironment("Server", { maxTotalTokens: 19000, maxCostUsd: 5 });
  const { serverWrite } = setup(stack, false, [desk, server]);
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <TeamExecutionBudgets />
    </SettingsScopeProvider>,
  );
  const input = screen.getByRole("spinbutton", { name: "Max total tokens" });
  await expect.element(input).toHaveValue(9000);
  await userEvent.fill(input, "1");
  await userEvent.keyboard("e");
  const element = input.element() as HTMLInputElement;
  expect(element.validity.badInput).toBe(true);
  expect(element.value).toBe("");
  await userEvent.tab();

  await expect.element(input).toHaveValue(9000);
  expect(serverWrite).not.toHaveBeenCalled();
  expect(
    readEnvironment(desk.environmentId)?.serverConfig?.settings.usageSaver.customBudget,
  ).toEqual({ maxTotalTokens: 9000 });
  expect(
    readEnvironment(server.environmentId)?.serverConfig?.settings.usageSaver.customBudget,
  ).toEqual({ maxTotalTokens: 19000, maxCostUsd: 5 });
});

it("clears only the edited cap on every machine and leaves it blank when Settings reopens", async () => {
  using stack = new DisposableStack();
  const desk = customBudgetEnvironment("Desk", { maxTotalTokens: 9000 });
  const server = customBudgetEnvironment("Server", { maxTotalTokens: 19000, maxCostUsd: 5 });
  const { serverWrite } = setup(stack, false, [desk, server]);
  const open = () =>
    render(
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <TeamExecutionBudgets />
      </SettingsScopeProvider>,
    );

  {
    await using screen = await open();
    const input = screen.getByRole("spinbutton", { name: "Max total tokens" });
    await expect.element(input).toHaveValue(9000);
    await userEvent.fill(input, "");
    await userEvent.tab();
    await vi.waitFor(() => {
      expect(serverWrite).toHaveBeenCalledTimes(2);
      for (const { environmentId } of [desk, server]) {
        expect(serverWrite).toHaveBeenCalledWith({
          environmentId,
          input: {
            patch: {
              usageSaver: {
                mode: "custom",
                preserveVerificationQuality: true,
                customBudget: { maxTotalTokens: null },
              },
            },
          },
        });
      }
      expect(
        readEnvironment(desk.environmentId)?.serverConfig?.settings.usageSaver.customBudget,
      ).toBeUndefined();
      expect(
        readEnvironment(server.environmentId)?.serverConfig?.settings.usageSaver.customBudget,
      ).toEqual({ maxCostUsd: 5 });
    });
  }
  await using reopened = await open();
  await expect
    .element(reopened.getByRole("spinbutton", { name: "Max total tokens" }))
    .toHaveValue(null);
});
