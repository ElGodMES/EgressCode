import { PrimaryConnectionTarget } from "@egresscode/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ServerConfig,
  ThreadId,
  type SimMemoryRecord,
} from "@egresscode/contracts";
import { RegistryProvider } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { Route as ThreadRoute } from "../routes/_chat.$environmentId.$threadId";
import { Route as SettingsRoute } from "../routes/_chat.settings";
import { Route as MemoryRoute } from "../routes/_chat.settings.memory";
import { Route as ProvidersRoute } from "../routes/_chat.settings.providers";
import { Route as SecretsRoute } from "../routes/_chat.settings.secrets";
import { simMemoryEnvironment } from "../state/simMemory";
import { makeThreadFixture } from "../test-fixtures";
import type { EnvironmentPresentation } from "../state/environments";
import type { Project } from "../types";
import { CommandPalette } from "./CommandPalette";
import { MissionControlChecklistDag } from "./chat/missionControl/MissionControlChecklistDag";
import { MissionControlVisualScratchpad } from "./chat/missionControl/MissionControlVisualScratchpad";
import { SettingsScopeProvider } from "./settings/SettingsScopeContext";
import { validateSettingsRouteSearch } from "./settings/settingsScopeNavigation";
import { SidebarProvider } from "./ui/sidebar";

const remote = EnvironmentId.make("remote-memory");
const local = EnvironmentId.make("local-memory");
const alpha = ProjectId.make("alpha");
const beta = ProjectId.make("beta");
const threadId = ThreadId.make("memory-links-thread");
const lessonId = "abcd1234";
const thread = makeThreadFixture({ environmentId: remote, id: threadId, projectId: alpha });

const state = vi.hoisted(() => ({
  environments: [] as EnvironmentPresentation[],
  projects: [] as Project[],
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  read: false,
  readOnPrimary: false,
  create: false,
  createOnPrimary: true,
  records: [] as SimMemoryRecord[],
  updates: new EventTarget(),
}));

function subscribeToFixture(c: () => void) {
  state.updates.addEventListener("change", c);
  return () => state.updates.removeEventListener("change", c);
}

vi.mock("../env", async (original) => ({
  ...(await original<typeof import("../env")>()),
  isSecretsFeatureEnabled: true,
}));

vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({ environments: state.environments }),
  usePrimaryEnvironmentId: () => local,
}));

vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => useSyncExternalStore(subscribeToFixture, () => state.projects),
  useThreadShell: useFixtureThreadShell,
  useQuietThreadShell: useFixtureThreadShell,
}));

function useFixtureThreadShell(ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) {
  return useSyncExternalStore(subscribeToFixture, () =>
    ref?.environmentId === remote && ref.threadId === threadId ? state.thread : null,
  );
}

vi.mock("../state/simMemory", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    simMemoryEnvironment: {
      list: Object.assign(
        vi.fn(() => Atom.make(AsyncResult.success({ records: state.records }))),
        {
          permissionAtom: (id: EnvironmentId | null) =>
            Atom.make((id === local && state.readOnPrimary) || (id === remote && state.read)),
        },
      ),
      create: {
        permissionAtom: (id: EnvironmentId | null) =>
          Atom.make((id === local && state.createOnPrimary) || (id === remote && state.create)),
      },
      revise: { permissionAtom: () => Atom.make(false) },
      setStatus: { permissionAtom: () => Atom.make(false) },
      setScope: { permissionAtom: () => Atom.make(false) },
      recordObservation: { permissionAtom: () => Atom.make(false) },
    },
  };
});

function project(id: ProjectId, environmentId: EnvironmentId): Project {
  return {
    id,
    environmentId,
    title: id,
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

function record(id: string, projectId: ProjectId): SimMemoryRecord {
  return {
    id,
    projectId,
    lessonId,
    text: "Distilled project lesson",
    scope: "project",
    status: "active",
    date: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    occurrences: 1,
    revision: 1,
    modelStats: [],
  };
}

const decodeServerConfig = Schema.decodeSync(ServerConfig);

function environment(environmentId: EnvironmentId): EnvironmentPresentation {
  const label = environmentId;
  return {
    environmentId,
    label,
    displayUrl: null,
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
    serverConfig: decodeServerConfig({
      environment: {
        environmentId,
        label,
        platform: { os: "linux", arch: "x64" },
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
      cwd: "/work",
      keybindingsConfigPath: "/work/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/work/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
      },
      settings: {},
    }),
  };
}

function setup({ read = true, create = true, readOnPrimary = false, createOnPrimary = true } = {}) {
  state.environments = [local, remote].map(environment);
  state.projects = [project(alpha, remote), project(beta, remote), project(alpha, local)];
  state.thread = thread;
  state.read = read;
  state.readOnPrimary = readOnPrimary;
  state.create = create;
  state.createOnPrimary = createOnPrimary;
  state.records = [record("other-project", beta), record("canonical-alpha", alpha)];
  vi.mocked(simMemoryEnvironment.list).mockClear();
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
}

function checklist(root?: string) {
  return (
    <MissionControlChecklistDag
      environmentId={remote}
      threadId={threadId}
      defaultCompact={false}
      receipts={[]}
      checklist={[
        {
          id: "distilled-task",
          text: "Distilled task",
          ...(root === undefined ? {} : { root }),
          status: "completed",
          acceptanceCriteria: "Record the lesson",
          lessonDistillationStatus: "distilled",
          distilledLessonId: lessonId,
        },
      ]}
    />
  );
}

function renderPalette(href: string) {
  return render(
    <RegistryProvider>
      <CommandPalette>{null}</CommandPalette>
    </RegistryProvider>,
    { router: href },
  );
}

function scopedSettingsPath() {
  const checkout = `${remote}:/work/alpha`;
  return {
    scope: { project: checkout, machine: remote, checkout },
    href: `/settings/general?${new URLSearchParams({ project: checkout, machine: remote, checkout })}`,
  };
}

function scratchpad() {
  return (
    <MissionControlVisualScratchpad
      environmentId={remote}
      threadId={threadId}
      notesPage={{ notes: "A scratchpad note", entries: [], truncated: false, totalBytes: 18 }}
      cursor={null}
      isOlderPending={false}
      olderError={null}
      onLoadOlder={() => {}}
      onShowLatest={() => {}}
      defaultExpanded
    />
  );
}

function RoutedMemorySettings() {
  const search = useLocation({ select: (location) => location.search });
  return (
    <SettingsScopeProvider search={validateSettingsRouteSearch(search)} onChange={() => {}}>
      <Outlet />
    </SettingsScopeProvider>
  );
}

async function singleEnvironmentSettingsRouter(
  source: "/settings/providers" | "/settings/secrets",
) {
  const rootRoute = createRootRoute({
    component: () => (
      <SidebarProvider>
        <CommandPalette>
          <Outlet />
        </CommandPalette>
      </SidebarProvider>
    ),
  });
  const chatRoute = createRoute({ getParentRoute: () => rootRoute, id: "_chat" });
  const settingsRoute = SettingsRoute.update({
    getParentRoute: () => chatRoute,
    path: "/settings",
  } as never);
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      chatRoute.addChildren([
        settingsRoute.addChildren([
          ProvidersRoute.update({
            getParentRoute: () => settingsRoute,
            path: "/providers",
          } as never),
          SecretsRoute.update({ getParentRoute: () => settingsRoute, path: "/secrets" } as never),
          MemoryRoute.update({ getParentRoute: () => settingsRoute, path: "/memory" } as never),
        ]),
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [source] }),
    disableGlobalCatchBoundary: true,
  });
  await router.load();
  return router;
}

it.each([
  { source: "/settings/providers", result: "Open Memory" },
  { source: "/settings/providers", result: "SIM memory" },
  { source: "/settings/secrets", result: "Open Memory" },
  { source: "/settings/secrets", result: "SIM memory" },
] as const)(
  "preserves the implicit primary from $source when selecting $result",
  async ({ source, result }) => {
    setup({ readOnPrimary: true, createOnPrimary: false });
    const router = await singleEnvironmentSettingsRouter(source);
    await using _screen = await render(
      <RegistryProvider>
        <RouterProvider router={router} />
      </RegistryProvider>,
      { router: false },
    );
    expect(router.state.location.pathname).toBe(source);
    expect(router.state.location.search).toEqual({});

    openCommandPalette({ query: "Memory" });
    await expect.element(page.getByRole("option", { name: new RegExp(result) })).toBeVisible();
    expect(page.getByRole("option", { name: /Create memory/ }).query()).toBeNull();
    await page.getByRole("option", { name: new RegExp(result) }).click();
    await expect
      .element(page.getByRole("heading", { name: "SIM memory", exact: true }))
      .toBeVisible();
    expect(router.state.location.pathname).toBe("/settings/memory");
    expect(router.state.location.search).toEqual({ machine: local });
  },
);

async function remoteThreadRouter() {
  const rootRoute = createRootRoute({
    component: () => (
      <CommandPalette>
        {scratchpad()}
        <Outlet />
      </CommandPalette>
    ),
  });
  const chatRoute = createRoute({ getParentRoute: () => rootRoute, id: "_chat" });
  const settingsRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: "/settings",
    component: RoutedMemorySettings,
    validateSearch: validateSettingsRouteSearch,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      chatRoute.addChildren([
        ThreadRoute.update({
          getParentRoute: () => chatRoute,
          path: "/$environmentId/$threadId",
        } as never),
        settingsRoute.addChildren([
          MemoryRoute.update({ getParentRoute: () => settingsRoute, path: "/memory" } as never),
        ]),
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [`/${remote}/${threadId}`] }),
    disableGlobalCatchBoundary: true,
  });
  await router.load();
  return router;
}

it("does not offer Create on the writable primary while a read-only remote thread shell loads", async () => {
  setup({ create: false });
  state.thread = null;
  const router = await remoteThreadRouter();
  await using screen = await render(
    <RegistryProvider>
      <RouterProvider router={router} />
    </RegistryProvider>,
    { router: false },
  );

  openCommandPalette({ query: ">Create memory" });
  await expect.element(page.getByText("No matching actions.")).toBeVisible();
  expect(page.getByRole("option", { name: /Create memory/ }).query()).toBeNull();
  expect(screen.getByRole("dialog", { name: "Create memory" }).query()).toBeNull();

  await act(() => {
    state.thread = thread;
    state.updates.dispatchEvent(new Event("change"));
  });
  await expect.element(page.getByText("No matching actions.")).toBeVisible();
  expect(router.state.location.pathname).toBe(`/${remote}/${threadId}`);
});

it("waits for project alpha instead of offering Memory for sole visible project beta", async () => {
  setup();
  const alphaProject = project(alpha, remote);
  state.projects = [project(beta, remote), project(alpha, local)];
  const router = await remoteThreadRouter();
  await using screen = await render(
    <RegistryProvider>
      <RouterProvider router={router} />
    </RegistryProvider>,
    { router: false },
  );
  const scratchpadLink = screen.getByRole("link", { name: "Open Memory" });

  expect(scratchpadLink.query()).toBeNull();
  openCommandPalette({ query: ">Memory" });
  await expect.element(page.getByText("No matching actions.")).toBeVisible();
  expect(page.getByRole("option", { name: /Memory/ }).query()).toBeNull();

  await act(() => {
    state.projects = [alphaProject, ...state.projects];
    state.updates.dispatchEvent(new Event("change"));
  });
  await expect.element(page.getByRole("option", { name: /Open Memory/ })).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("dialog", { name: "Command palette" }))
    .not.toBeInTheDocument();
  await expect.element(scratchpadLink).toBeVisible();
  openCommandPalette({ query: "Create memory" });
  await expect.element(page.getByRole("option", { name: /Create memory/ })).toBeVisible();
  await expect
    .element(page.getByRole("combobox", { name: "Search commands, projects, and threads..." }))
    .toHaveFocus();
  await userEvent.keyboard("{Enter}");

  const editor = page.getByRole("dialog", { name: "Create memory" });
  await expect
    .element(editor.getByRole("combobox", { name: "Environment" }))
    .toHaveTextContent(remote);
  await expect.element(editor.getByRole("combobox", { name: "Project" })).toHaveTextContent(alpha);
  expect(router.state.location.search).toEqual({
    ...scopedSettingsPath().scope,
    environmentId: remote,
    scope: "project",
    action: "create",
  });
});

it("opens Memory from the palette by keyboard and preserves all three Settings axes", async () => {
  setup();
  const { scope, href } = scopedSettingsPath();
  await using screen = await renderPalette(href);
  openCommandPalette({ query: "Open Memory" });
  await expect.element(page.getByRole("option", { name: /Open Memory/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/memory");
    expect(screen.router?.state.location.search).toEqual(scope);
  });
});

it("carries the authorized checkout and Create intent from Settings by keyboard", async () => {
  setup();
  const { scope, href } = scopedSettingsPath();
  await using screen = await renderPalette(href);
  openCommandPalette({ query: "Create memory" });
  await expect.element(page.getByRole("option", { name: /Create memory/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/memory");
    expect(screen.router?.state.location.search).toEqual({
      ...scope,
      environmentId: remote,
      scope: "project",
      action: "create",
    });
  });
});

it("retains the writable primary destination when the palette is intentionally unscoped", async () => {
  setup({ create: false });
  await using screen = await renderPalette("/settings/general");
  openCommandPalette({ query: "Create memory" });
  await expect.element(page.getByRole("option", { name: /Create memory/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/memory");
    expect(screen.router?.state.location.search).toEqual({
      environmentId: local,
      scope: "project",
      action: "create",
    });
  });
});

it("does not offer Create on a read-only checkout even if another machine can create", async () => {
  setup({ create: false });
  await using screen = await renderPalette(scopedSettingsPath().href);
  openCommandPalette({ query: "Memory" });
  await expect.element(page.getByRole("option", { name: /Open Memory/ })).toBeVisible();
  expect(page.getByRole("option", { name: /Create memory/ }).query()).toBeNull();
  expect(screen.router?.state.location.pathname).toBe("/settings/general");
});

it("opens the source checkout's Memory ledger from the scratchpad by keyboard", async () => {
  setup();
  const router = await remoteThreadRouter();
  await using screen = await render(
    <RegistryProvider>
      <RouterProvider router={router} />
    </RegistryProvider>,
    { router: false },
  );
  await userEvent.tab();
  await userEvent.tab();
  await expect.element(screen.getByRole("link", { name: "Open Memory" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("heading", { name: "SIM memory", exact: true }))
    .toBeVisible();
  expect(router.state.location.pathname).toBe("/settings/memory");
  expect(router.state.location.search).toEqual(scopedSettingsPath().scope);
});

it("resolves a checklist lesson only in the source project and shows the link in expanded details", async () => {
  setup();
  await using screen = await render(checklist());
  const link = screen.getByRole("link", { name: "View in Memory" });
  expect(link.query()).toBeNull();
  await screen.getByRole("button", { name: "Criteria" }).click();
  await expect.element(link).toBeVisible();
  expect(simMemoryEnvironment.list).toHaveBeenCalledWith({
    environmentId: remote,
    input: { projectIds: [alpha] },
  });
  await userEvent.tab();
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/memory");
    expect(screen.router?.state.location.search).toEqual({
      ...scopedSettingsPath().scope,
      recordEnvironmentId: remote,
      recordId: "canonical-alpha",
    });
  });
});

it("does not query or link distilled lessons without the source environment read grant", async () => {
  setup({ read: false });
  await using screen = await render(checklist());
  const criteria = screen.getByRole("button", { name: "Criteria" });
  await criteria.click();
  await expect.element(screen.getByText("Record the lesson")).toBeVisible();
  expect(screen.getByRole("link", { name: "View in Memory" }).query()).toBeNull();
  expect(simMemoryEnvironment.list).not.toHaveBeenCalled();
});

it("does not substitute another project's record when only its distilled ID matches", async () => {
  setup();
  state.records = [record("other-project", beta)];
  await using screen = await render(checklist());
  await screen.getByRole("button", { name: "Criteria" }).click();
  await expect.element(screen.getByText(lessonId, { exact: true })).toBeVisible();
  expect(screen.getByRole("link", { name: "View in Memory" }).query()).toBeNull();
});

it("does not query the thread project when a task names another project root", async () => {
  setup();
  await using screen = await render(checklist("/work/beta"));
  await screen.getByRole("button", { name: "Criteria" }).click();
  await expect.element(screen.getByText(lessonId, { exact: true })).toBeVisible();
  expect(screen.getByRole("link", { name: "View in Memory" }).query()).toBeNull();
  expect(simMemoryEnvironment.list).not.toHaveBeenCalled();
});
