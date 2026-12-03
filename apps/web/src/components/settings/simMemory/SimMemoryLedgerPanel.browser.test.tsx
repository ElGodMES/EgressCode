import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
} from "@egresscode/client-runtime/connection";
import { createSimMemoryEnvironmentAtoms } from "@egresscode/client-runtime/state/sim-memory";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ServerConfig,
  ServerProvider,
  WS_METHODS,
  type AuthSessionState,
  type SimMemoryCreateInput,
  type SimMemoryListInput,
  type SimMemoryRecord,
  type SimMemoryRecordObservationInput,
  type SimMemoryReviseInput,
  type SimMemorySetScopeInput,
  type SimMemorySetStatusInput,
} from "@egresscode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@egresscode/contracts/settings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import { buildSidebarProjectSnapshots } from "../../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../../state/environments";
import type { Project } from "../../../types";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";

import { SettingsScopeProvider } from "../SettingsScopeContext";
import { SimMemoryLedgerPanel } from "./SimMemoryLedgerPanel";
import {
  memoryLedgerScopeKey,
  validateMemoryLedgerSearch,
  type SimMemoryLedgerSearch,
} from "./simMemoryLedger.logic";

const local = EnvironmentId.make("desk");
const remote = EnvironmentId.make("studio");
const projectId = ProjectId.make("private-project");
const anotherProjectId = ProjectId.make("another-project");
const legacy: SimMemoryRecord = {
  id: "same-id",
  lessonId: "legacy",
  text: "Keep the disk copy",
  projectId,
  scope: "project",
  date: "2026-06-01",
  updatedAt: "2026-06-01T00:00:00Z",
  occurrences: 1,
  revision: 1,
  status: "active",
  modelStats: [],
};
const modern = { ...legacy, text: "Wait for studio backup", domain: "ops" };
const writeOperations = vi.hoisted(
  () => ["create", "revise", "setStatus", "setScope", "recordObservation"] as const,
);
type WriteOperation = (typeof writeOperations)[number];
type Operation = "list" | WriteOperation;
type WriteInput =
  | SimMemoryCreateInput
  | SimMemoryReviseInput
  | SimMemorySetScopeInput
  | SimMemorySetStatusInput
  | SimMemoryRecordObservationInput;
type Query = { environmentId: EnvironmentId; input: SimMemoryListInput };
type ListResult = AsyncResult.AsyncResult<{ readonly records: readonly SimMemoryRecord[] }, string>;
const success = (records: readonly SimMemoryRecord[]) => AsyncResult.success({ records });

const serverConfig = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId: local,
    label: "Desk",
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
  settings: {},
});

const decodeProvider = Schema.decodeSync(ServerProvider);

function configuredProvider(instanceId: string, displayName: string, slug: string, name: string) {
  return decodeProvider({
    instanceId,
    driver: "codex",
    displayName,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: legacy.updatedAt,
    models: [{ slug, name, isCustom: false, capabilities: null }],
  });
}

function machine(
  environmentId: EnvironmentId,
  label: string,
  offline: boolean,
): EnvironmentPresentation {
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
    connection: { phase: offline ? "offline" : "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: offline ? null : serverConfig,
  };
}

function makeCreateRpc() {
  const dispatch =
    vi.fn<
      (
        method: typeof WS_METHODS.simMemoryCreate,
        environmentId: EnvironmentId,
        input: SimMemoryCreateInput,
      ) => void
    >();
  const sessions = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(
      AsyncResult.success({
        authenticated: true,
        auth: serverConfig.auth,
        scopes: [AuthOrchestrationReadScope],
        permissions: [AuthOrchestrationReadScope],
      }),
    ),
  );
  const runtime = Atom.runtime(
    Layer.effect(
      EnvironmentRegistry.EnvironmentRegistry,
      Effect.gen(function* () {
        const supervisors = new Map(
          yield* Effect.forEach([local, remote], (environmentId) =>
            SubscriptionRef.make(
              Option.some({
                client: {
                  [WS_METHODS.simMemoryCreate]: (input: SimMemoryCreateInput) =>
                    Effect.sync(() => {
                      dispatch(WS_METHODS.simMemoryCreate, environmentId, input);
                      const { projectId: _oldProjectId, ...base } = legacy;
                      return { ...base, ...input.fields, id: "created", scope: input.scope };
                    }),
                },
              }),
            ).pipe(
              Effect.map(
                (session) =>
                  [
                    environmentId,
                    {
                      target: machine(environmentId, environmentId, false).entry.target,
                      session,
                    } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"],
                  ] as const,
              ),
            ),
          ),
        );
        return {
          run: (environmentId: EnvironmentId, effect: Effect.Effect<unknown>) =>
            Effect.provideService(
              effect,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisors.get(environmentId)!,
            ),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      }),
    ),
  );
  return { runtime, dispatch, sessions, create: createSimMemoryEnvironmentAtoms(runtime).create };
}

function project(id: ProjectId, title: string): Project {
  return {
    id,
    environmentId: local,
    title,
    workspaceRoot: "/workspace/" + id,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: legacy.updatedAt,
    updatedAt: legacy.updatedAt,
  };
}
const projects = [
  project(projectId, "Private project"),
  project(anotherProjectId, "Other project"),
];
const groups = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: local,
  resolveEnvironmentLabel: () => "Desk",
});
const privateGroup = groups.find((group) => group.id === projectId)!;
const projectFile = Atom.make(AsyncResult.initial());
const currentFixture = vi.hoisted(() => ({
  value: undefined as ReturnType<typeof setup> | undefined,
}));
const fixture = () => currentFixture.value!;

vi.mock(import("../../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    environments: fixture().environments,
    isReady: true,
    networkStatus: "online" as const,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => local,
  useEnvironmentProviders: () => fixture().providers,
}));
vi.mock(import("@egresscode/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((
      ...args: Parameters<typeof actual.createEnvironmentSessionAtoms>
    ) => {
      const atoms = actual.createEnvironmentSessionAtoms(...args);
      return {
        ...atoms,
        sessionStateAtom: (environmentId: EnvironmentId) => {
          const createRpc = currentFixture.value?.createRpc;
          return createRpc?.runtime === args[0]
            ? createRpc.sessions(environmentId)
            : atoms.sessionStateAtom(environmentId);
        },
      };
    }) as typeof actual.createEnvironmentSessionAtoms,
  };
});
vi.mock(import("../useSettingsProjectGroups"), () => ({ useSettingsProjectGroups: () => groups }));
vi.mock(import("../../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: () => projectFile,
}));
vi.mock(import("../../../state/simMemory"), () => ({
  simMemoryEnvironment: Object.fromEntries([
    [
      "list",
      Object.assign((target: Query) => fixture().list(target), {
        permissionAtom: (environmentId: EnvironmentId) =>
          fixture().permission("list", environmentId),
      }),
    ],
    ...writeOperations.map((operation) => [
      operation,
      {
        permissionAtom: (environmentId: EnvironmentId) =>
          operation === "create" && fixture().createRpc
            ? fixture().createRpc!.create.permissionAtom(environmentId)
            : fixture().permission(operation, environmentId),
        run: (
          registry: AtomRegistry.AtomRegistry,
          { environmentId, input }: { environmentId: EnvironmentId; input: WriteInput },
        ) =>
          operation === "create" && fixture().createRpc && "fields" in input && "scope" in input
            ? fixture().createRpc!.create.run(registry, { environmentId, input })
            : fixture().write(operation, registry, environmentId, input),
      },
    ]),
    [
      "refreshEnvironment",
      (...args: Parameters<ReturnType<typeof setup>["refresh"]>) => fixture().refresh(...args),
    ],
  ]),
}));

function setup(
  options: {
    remoteOffline?: boolean;
    remoteResult?: ListResult;
    localRecords?: readonly SimMemoryRecord[];
    providers?: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>;
    useCreateRpc?: boolean;
  } = {},
) {
  const registry = AtomRegistry.make();
  const permissions = Atom.family((key: string) =>
    Atom.make(key.startsWith("list:") || key.endsWith(":" + local)),
  );
  const results = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ListResult>(
      environmentId === local
        ? success(options.localRecords ?? [legacy])
        : (options.remoteResult ?? success([modern])),
    ),
  );
  const dispatch =
    vi.fn<(operation: WriteOperation, environmentId: EnvironmentId, input: WriteInput) => void>();
  const queries = new Map<EnvironmentId, SimMemoryListInput>();
  const next = {
    registry,
    providers: options.providers ?? new Map(),
    createRpc: options.useCreateRpc ? makeCreateRpc() : undefined,
    environments: [
      machine(local, "Desk", false),
      machine(remote, "Studio", options.remoteOffline ?? false),
    ],
    queries,
    dispatch,
    permission: (operation: Operation, environmentId: EnvironmentId) =>
      permissions(operation + ":" + environmentId),
    result: results,
    refresh: vi.fn<(registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => void>(),
    list: ({ environmentId, input }: Query) => {
      queries.set(environmentId, input);
      return results(environmentId);
    },
    async write(
      operation: WriteOperation,
      activeRegistry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      input: WriteInput,
    ) {
      dispatch(operation, environmentId, input);
      const current = activeRegistry.get(results(environmentId));
      const records = current._tag === "Success" ? current.value.records : [];
      if (operation === "create" && "fields" in input && "scope" in input) {
        const { projectId: _oldProjectId, ...base } = legacy;
        const newRecord: SimMemoryRecord = {
          ...base,
          ...input.fields,
          id: "created",
          scope: input.scope,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        };
        activeRegistry.set(results(environmentId), success([...records, newRecord]));
        return AsyncResult.success(newRecord);
      }
      if (!("id" in input)) throw new Error(`Unexpected input for ${operation}`);
      const original = records.find((record) => record.id === input.id);
      if (!original) throw new Error(`Record not found on ${environmentId}`);
      if (operation === "recordObservation" && "result" in input) {
        return AsyncResult.success(original);
      }
      let nextRecord: SimMemoryRecord;
      if (operation === "setScope" && "scope" in input) {
        const { projectId: _oldProjectId, ...base } = original;
        nextRecord = {
          ...base,
          revision: original.revision + 1,
          scope: input.scope,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        };
      } else if (operation === "setStatus" && "status" in input) {
        nextRecord = { ...original, revision: original.revision + 1, status: input.status };
      } else if (operation === "revise" && "fields" in input) {
        nextRecord = { ...original, ...input.fields, revision: original.revision + 1 };
      } else {
        throw new Error(`Unexpected input for ${operation}`);
      }
      activeRegistry.set(
        results(environmentId),
        success(records.map((record) => (record.id === input.id ? nextRecord : record))),
      );
      return AsyncResult.success(nextRecord);
    },
  };
  currentFixture.value = next;
  return next;
}

function Fixture({ initial = {} }: { initial?: SimMemoryLedgerSearch }) {
  const [search, setSearch] = useState(initial);
  return (
    <RegistryContext.Provider value={fixture().registry}>
      <SettingsScopeProvider search={search} onChange={setSearch}>
        <SimMemoryLedgerPanel search={search} onSearchChange={setSearch} />
      </SettingsScopeProvider>
    </RegistryContext.Provider>
  );
}

it("shows usable legacy records while a second environment is offline", async () => {
  setup({ remoteOffline: true });
  await using screen = await render(<Fixture />);
  await expect.element(screen.getByText("Studio is offline.")).toBeVisible();
  await screen.getByRole("button", { name: /Keep the disk copy/ }).click();
  await expect.element(page.getByRole("dialog", { name: "Memory record" })).toBeVisible();
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await expect.element(sheet.getByText("General", { exact: true })).toBeVisible();
  await expect.element(sheet.getByText("No model evidence recorded.")).toBeVisible();
});

it("opens Memory details and its editor above Settings", async () => {
  setup({
    localRecords: [
      { ...legacy, model: "source-model" },
      {
        ...modern,
        id: "provider-only",
        text: "Wait for the disk snapshot",
        requestedModel: "requested-only",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    ],
  });
  await page.viewport(1280, 900);
  await using screen = await render(
    <Dialog open>
      <DialogPopup className="max-h-[80vh] overflow-auto">
        <DialogTitle>Settings</DialogTitle>
        <Fixture />
      </DialogPopup>
    </Dialog>,
  );
  const card = screen.getByRole("button", { name: /Keep the disk copy/ });
  await card.click();
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  const revise = sheet.getByRole("button", { name: "Revise", exact: true });
  await expect.element(revise).toBeVisible();
  await vi.waitFor(() => {
    const button = revise.element();
    const { x, y, width, height } = button.getBoundingClientRect();
    expect(button.contains(document.elementFromPoint(x + width / 2, y + height / 2))).toBe(true);
  });
  await expect.element(sheet.getByText("source-model", { exact: true })).toBeVisible();
  await expect.element(sheet.getByText("No model evidence recorded.")).toBeVisible();

  await revise.click();
  const lesson = page.getByRole("textbox", { name: "Lesson" });
  await lesson.click();
  await expect.element(lesson).toHaveFocus();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(card.getByText("Source model", { exact: true })).toBeVisible();
  await expect.element(card.getByText("source-model", { exact: true })).toBeVisible();
  const providerCard = screen.getByRole("button", { name: /Wait for the disk snapshot/ });
  await expect.element(providerCard.getByText("Source provider", { exact: true })).toBeVisible();
  await expect.element(providerCard.getByText("codex", { exact: true })).toBeVisible();
  await expect.element(providerCard.getByText("Requested model", { exact: true })).toBeVisible();
  await expect.element(providerCard.getByText("requested-only", { exact: true })).toBeVisible();
  await expect.element(providerCard.getByText("No model evidence recorded.")).toBeVisible();
  await providerCard.click();
  await expect.element(sheet.getByText("Requested model", { exact: true })).toBeVisible();
  await expect.element(sheet.getByText("requested-only", { exact: true })).toBeVisible();
});

it("retries only the environment whose list failed without losing a working list", async () => {
  const { registry, refresh, result } = setup({
    remoteResult: AsyncResult.failure(Cause.fail("list failed")),
  });
  await using screen = await render(<Fixture />);
  await expect.element(screen.getByText("Could not load memory from Studio.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Keep the disk copy/ })).toBeVisible();
  await screen.getByRole("button", { name: "Retry Studio" }).click();
  expect(refresh.mock.calls).toEqual([[registry, remote]]);

  await act(() => registry.set(result(remote), success([modern])));
  await expect
    .element(screen.getByRole("button", { name: /Wait for studio backup/ }))
    .toBeVisible();
  await expect
    .element(screen.getByText("Could not load memory from Studio."))
    .not.toBeInTheDocument();
});

it("distinguishes an empty ledger from a search with no matches", async () => {
  const { registry, result } = setup({ localRecords: [], remoteResult: success([]) });
  await using screen = await render(<Fixture />);
  await expect.element(screen.getByText("No memory records yet.")).toBeVisible();
  await act(() => registry.set(result(local), success([legacy])));
  const search = screen.getByRole("searchbox", { name: "Search memory" });
  await search.fill("no matching phrase");
  await expect.element(screen.getByText("No memory matches these filters.")).toBeVisible();
  await expect.element(screen.getByText("Showing 0 of 1 records")).toBeVisible();
  await screen.getByRole("button", { name: /Remove search filter/ }).click();
  await expect.element(search).toHaveFocus();
  await expect.element(screen.getByRole("button", { name: /Keep the disk copy/ })).toBeVisible();
});

it("opens identical IDs in their own environments and returns keyboard focus to the record card", async () => {
  setup();
  await using screen = await render(<Fixture />);
  const studio = screen.getByRole("button", { name: /Wait for studio backup/ });
  await studio.click();
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await expect.element(sheet.getByText("Wait for studio backup", { exact: true })).toBeVisible();
  await expect.element(sheet.getByText("Studio", { exact: true })).toBeVisible();
  await expect.element(sheet.getByRole("button", { name: "Revise" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(studio).toHaveFocus();

  await screen.getByRole("button", { name: /Keep the disk copy/ }).click();
  await expect.element(sheet.getByText("Keep the disk copy", { exact: true })).toBeVisible();
  await expect.element(sheet.getByText("Desk", { exact: true })).toBeVisible();
});

it("asks which environment to open when an unqualified record ID matches both", async () => {
  setup();
  await using screen = await render(<Fixture initial={{ recordId: legacy.id }} />);
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await expect
    .element(
      screen.getByText("More than one environment has this record ID. Choose an environment."),
    )
    .toBeVisible();
  await expect.element(sheet).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Desk", exact: true })).toBeVisible();

  await screen.getByRole("button", { name: "Studio", exact: true }).click();
  await expect.element(sheet.getByText(modern.text, { exact: true })).toBeVisible();
  await expect.element(sheet.getByText("Studio", { exact: true })).toBeVisible();
  await expect.element(sheet.getByText(legacy.text, { exact: true })).not.toBeInTheDocument();
});

it("keeps a draft but blocks a revision when only its write grant is revoked", async () => {
  const { registry, permission } = setup();
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: /Keep the disk copy/ }).click();
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await sheet.getByRole("button", { name: "Revise", exact: true }).click();
  const lesson = page.getByRole("textbox", { name: "Lesson" });
  await lesson.fill("A draft that should remain");
  await act(() => registry.set(permission("revise", local), false));
  await expect.element(page.getByRole("button", { name: "Save revision" })).toBeDisabled();
  await expect.element(lesson).toHaveValue("A draft that should remain");
  await expect
    .element(
      page.getByText("You need permission to make this change in the destination environment."),
    )
    .toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(sheet.getByRole("button", { name: "Retire", exact: true })).toBeVisible();
  await expect
    .element(sheet.getByRole("button", { name: "Revise", exact: true }))
    .not.toBeInTheDocument();
});

it("hides an open revision when a successful scoped refresh omits the memory", async () => {
  const { registry, result, queries } = setup();
  const member = privateGroup.memberProjects[0]!;
  await using screen = await render(
    <Fixture initial={{ project: privateGroup.projectKey, checkout: member.physicalProjectKey }} />,
  );
  await screen.getByRole("button", { name: /Keep the disk copy/ }).click();
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await sheet.getByRole("button", { name: "Revise", exact: true }).click();
  const lesson = page.getByRole("textbox", { name: "Lesson" });
  await expect.element(lesson).toHaveValue(legacy.text);
  expect([...queries]).toEqual([[local, { projectIds: [projectId] }]]);

  await act(() => registry.set(result(local), success([])));

  await expect.element(lesson).not.toBeInTheDocument();
  await expect
    .element(sheet.getByText("This record is no longer available in the selected scope."))
    .toBeVisible();
});

it("defaults a scoped Create link to the authorized checkout's private project", async () => {
  const { dispatch, queries } = setup();
  const member = privateGroup.memberProjects[0]!;
  await using _screen = await render(
    <Fixture
      initial={{
        project: privateGroup.projectKey,
        checkout: member.physicalProjectKey,
        action: "create",
      }}
    />,
  );
  await expect
    .element(page.getByRole("combobox", { name: "Project" }))
    .toHaveTextContent("Private project");
  await page.getByRole("textbox", { name: "Lesson" }).fill("Stay inside this checkout");
  await page.getByRole("button", { name: "Create memory" }).click();
  await expect.element(page.getByRole("dialog", { name: "Memory record" })).toBeVisible();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith("create", local, {
    requestId: expect.any(String),
    scope: "project",
    projectId,
    fields: { text: "Stay inside this checkout" },
  });
  expect([...queries]).toEqual([[local, { projectIds: [projectId] }]]);
});

it("defaults New memory to private even with the global filter and restores focus on cancel", async () => {
  setup();
  await using screen = await render(<Fixture initial={{ scope: "global" }} />);
  const create = screen.getByRole("button", { name: "New memory" });
  await create.click();
  await expect
    .element(page.getByRole("combobox", { name: "Scope" }))
    .toHaveTextContent("Private project");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(create).toHaveFocus();
  await expect.element(screen.getByRole("button", { name: "Remove Scope filter" })).toBeVisible();
});

it("blocks Create when its selected destination loses the grant until another is chosen", async () => {
  const { registry, permission, dispatch } = setup();
  registry.set(permission("create", remote), true);
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: "New memory" }).click();

  const dialog = page.getByRole("dialog", { name: "Create memory" });
  const destination = dialog.getByRole("combobox", { name: "Environment" });
  const lesson = dialog.getByRole("textbox", { name: "Lesson" });
  const save = dialog.getByRole("button", { name: "Create memory" });
  await expect.element(destination).toHaveTextContent("Desk");
  await expect.element(save).toBeEnabled();
  await lesson.fill("Keep the draft when write access changes");
  await dialog.getByRole("combobox", { name: "Scope" }).click();
  await page.getByRole("option", { name: "Global", exact: true }).click();

  await act(() => registry.set(permission("create", local), false));

  await expect.element(save).toBeDisabled();
  await expect.element(lesson).toHaveValue("Keep the draft when write access changes");
  await expect
    .element(
      dialog.getByText("You need permission to make this change in the destination environment."),
    )
    .toBeVisible();
  expect(dispatch).not.toHaveBeenCalled();

  await destination.click();
  await page.getByRole("option", { name: "Studio", exact: true }).click();
  await expect.element(save).toBeEnabled();
  await save.click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith("create", remote, {
    requestId: expect.any(String),
    scope: "global",
    fields: { text: "Keep the draft when write access changes" },
  });
});

it("routes Create with configured models from the selected environment as grants change", async () => {
  const { registry, createRpc } = setup({
    useCreateRpc: true,
    providers: new Map([
      [local, [configuredProvider("desk-provider", "Desk provider", "desk-model", "Desk model")]],
      [
        remote,
        [configuredProvider("studio-provider", "Studio provider", "studio-model", "Studio model")],
      ],
    ]),
  });
  const { sessions, dispatch } = createRpc!;
  const grantCreate = (environmentId: EnvironmentId) =>
    registry.set(
      sessions(environmentId),
      AsyncResult.success({
        authenticated: true,
        auth: serverConfig.auth,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }),
    );
  const text = "Keep the same draft across a grant change";
  grantCreate(remote);
  await using screen = await render(<Fixture />);
  const create = screen.getByRole("button", { name: "New memory" });
  const dialog = page.getByRole("dialog", { name: "Create memory" });
  const destination = dialog.getByRole("combobox", { name: "Environment" });
  const lesson = dialog.getByRole("textbox", { name: "Lesson" });
  const configured = dialog.getByRole("combobox", { name: "Configured model" });
  const save = dialog.getByRole("button", { name: "Create memory" });
  async function openGlobalDraft() {
    await create.click();
    await lesson.fill(text);
    await dialog.getByRole("combobox", { name: "Scope" }).click();
    await page.getByRole("option", { name: "Global", exact: true }).click();
    await dialog.getByText("Additional details", { exact: true }).click();
  }

  await openGlobalDraft();
  await expect.element(destination).toHaveTextContent("Studio");
  await act(() => grantCreate(local));
  await expect.element(destination).toHaveTextContent("Studio");
  await expect.element(save).toBeEnabled();
  await expect.element(lesson).toHaveValue(text);
  await configured.click();
  await expect
    .element(page.getByRole("option"))
    .toHaveTextContent("Studio model · Studio provider");
  await page.getByRole("option", { name: /Studio model/ }).click();
  await save.click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith("simMemory.create", remote, {
    requestId: expect.any(String),
    scope: "global",
    fields: {
      text,
      model: "studio-model",
      providerInstanceId: ProviderInstanceId.make("studio-provider"),
    },
  });

  await page
    .getByRole("dialog", { name: "Memory record" })
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await openGlobalDraft();
  await expect.element(destination).toHaveTextContent("Desk");
  await configured.click();
  await page.getByRole("option", { name: /Desk model/ }).click();
  await expect.element(dialog.getByText("Provider instance Desk provider")).toBeVisible();
  await destination.click();
  await page.getByRole("option", { name: "Studio", exact: true }).click();
  await expect.element(lesson).toHaveValue(text);
  await expect
    .element(dialog.getByRole("textbox", { name: "Model", exact: true }))
    .toHaveValue("desk-model");
  await expect.element(dialog.getByText(/Provider instance/)).not.toBeInTheDocument();
  await configured.click();
  await expect
    .element(page.getByRole("option"))
    .toHaveTextContent("Studio model · Studio provider");
  await userEvent.keyboard("{Escape}");
  await save.click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch).toHaveBeenNthCalledWith(2, "simMemory.create", remote, {
    requestId: expect.any(String),
    scope: "global",
    fields: { text, model: "desk-model" },
  });
});

it("does not redirect an unauthorized explicit Create target to a writable environment", async () => {
  const { dispatch } = setup();
  await using _screen = await render(
    <Fixture initial={{ action: "create", environmentId: remote }} />,
  );
  const dialog = page.getByRole("dialog", { name: "Create memory" });
  await expect.element(dialog.getByRole("button", { name: "Create memory" })).toBeDisabled();
  await expect.element(dialog.getByRole("textbox", { name: "Lesson" })).toBeDisabled();
  expect(dispatch).not.toHaveBeenCalled();
});

it("dispatches a revision and an observation to the selected record's environment", async () => {
  const { registry, permission, dispatch } = setup();
  registry.set(permission("revise", remote), true);
  registry.set(permission("recordObservation", remote), true);
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: /Wait for studio backup/ }).click();
  const sheet = page.getByRole("dialog", { name: "Memory record" });

  await sheet.getByRole("button", { name: "Revise", exact: true }).click();
  await page.getByRole("textbox", { name: "Lesson" }).fill("Wait for the second studio backup");
  await page.getByRole("button", { name: "Save revision" }).click();
  await expect
    .element(sheet.getByText("Wait for the second studio backup", { exact: true }))
    .toBeVisible();

  await sheet.getByRole("button", { name: "Record observation", exact: true }).click();
  const observation = page.getByRole("dialog", { name: "Record an observation" });
  await observation.getByRole("textbox", { name: "Model", exact: true }).fill("studio-model");
  await observation.getByRole("combobox", { name: "Result" }).click();
  await page.getByRole("option", { name: "Pass", exact: true }).click();
  await observation.getByRole("textbox", { name: "Observation summary" }).fill("Backup verified");
  await observation.getByRole("button", { name: "Save observation" }).click();
  await expect.element(observation).not.toBeInTheDocument();

  expect(dispatch.mock.calls).toEqual([
    [
      "revise",
      remote,
      {
        id: modern.id,
        expectedRevision: modern.revision,
        requestId: expect.any(String),
        mode: "update_in_place",
        fields: { text: "Wait for the second studio backup", domain: modern.domain },
      },
    ],
    [
      "recordObservation",
      remote,
      {
        id: modern.id,
        requestId: expect.any(String),
        model: "studio-model",
        result: "pass",
        summary: "Backup verified",
      },
    ],
  ]);
});

it("undoes a retirement using the latest record revision on the original environment", async () => {
  const { registry, result, dispatch } = setup();
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: /Keep the disk copy/ }).click();
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await sheet.getByRole("button", { name: "Retire", exact: true }).click();
  await page.getByRole("button", { name: "Retire memory", exact: true }).click();
  await expect.element(sheet.getByRole("button", { name: "Reactivate" })).toBeVisible();
  await act(() =>
    registry.set(result(local), success([{ ...legacy, status: "retired", revision: 7 }])),
  );
  await userEvent.keyboard("{Escape}");
  await screen.getByRole("button", { name: "Undo", exact: true }).click();
  await expect
    .element(screen.getByRole("button", { name: /Keep the disk copy.*Active/i }))
    .toBeVisible();
  expect(dispatch.mock.calls).toEqual([
    [
      "setStatus",
      local,
      { id: "same-id", expectedRevision: 1, status: "retired", requestId: expect.any(String) },
    ],
    [
      "setStatus",
      local,
      { id: "same-id", expectedRevision: 7, status: "active", requestId: expect.any(String) },
    ],
  ]);
});

it("asks for disclosure consent before undoing a move to a private project", async () => {
  const { projectId: _oldProjectId, ...base } = legacy;
  const { registry, result, dispatch } = setup({
    localRecords: [{ ...base, scope: "global" }],
  });
  await using screen = await render(<Fixture />);
  await screen.getByRole("button", { name: /Keep the disk copy/ }).click();
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await sheet.getByRole("button", { name: "Move to project" }).click();
  const move = page.getByRole("dialog", { name: "Move to a private project" });
  await move.getByRole("combobox", { name: "Destination project" }).click();
  await page.getByRole("option", { name: "Private project", exact: true }).click();
  await move.getByRole("button", { name: "Move to a private project" }).click();
  await expect.element(sheet.getByRole("button", { name: "Promote to global" })).toBeVisible();
  await act(() =>
    registry.set(
      result(local),
      success([{ ...legacy, revision: 8, rootCause: "New private evidence" }]),
    ),
  );
  await userEvent.keyboard("{Escape}");
  await screen.getByRole("button", { name: "Undo", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Promote to global memory" });
  await expect.element(confirmation.getByText("New private evidence")).toBeVisible();
  expect(dispatch).toHaveBeenCalledTimes(1);
  await confirmation.getByRole("button", { name: "Promote to global memory" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Undo", exact: true }))
    .not.toBeInTheDocument();
  expect(dispatch.mock.calls).toEqual([
    [
      "setScope",
      local,
      {
        id: "same-id",
        expectedRevision: 1,
        scope: "project",
        projectId,
        requestId: expect.any(String),
      },
    ],
    [
      "setScope",
      local,
      { id: "same-id", expectedRevision: 8, scope: "global", requestId: expect.any(String) },
    ],
  ]);
});

it("restores URL problemGroup on back navigation after selecting Uncategorized and resets cleanly when cleared", async () => {
  const { registry } = setup({
    remoteResult: success([{ ...modern, problemGroup: "Ops" }]),
  });
  const rootRoute = createRootRoute({
    component: () => (
      <RegistryContext.Provider value={registry}>
        <Outlet />
      </RegistryContext.Provider>
    ),
  });
  const memoryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/memory",
    validateSearch: validateMemoryLedgerSearch,
    component: function RoutedMemoryPanel() {
      const search = memoryRoute.useSearch();
      const navigate = memoryRoute.useNavigate();
      return (
        <SettingsScopeProvider
          search={search}
          onChange={(next) => {
            void navigate({
              search: { project: next.project, machine: next.machine, checkout: next.checkout },
            });
          }}
        >
          <div key={memoryLedgerScopeKey(search)}>
            <SimMemoryLedgerPanel
              search={search}
              onSearchChange={(updater, options) => {
                void navigate({
                  search: updater,
                  ...(options?.replace === undefined ? {} : { replace: options.replace }),
                });
              }}
            />
          </div>
        </SettingsScopeProvider>
      );
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([memoryRoute]),
    history: createMemoryHistory({ initialEntries: ["/settings/memory?problemGroup=Ops"] }),
    disableGlobalCatchBoundary: true,
  });
  await router.load();

  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const picker = screen.getByRole("combobox", { name: "Problem group" });
  const legacyCard = screen.getByRole("button", { name: /Keep the disk copy/ });
  const opsCard = screen.getByRole("button", { name: /Wait for studio backup/ });

  await expect.element(picker).toHaveTextContent("Ops");
  await expect.element(opsCard).toBeVisible();
  await expect.element(legacyCard).not.toBeInTheDocument();

  await picker.click();
  await page.getByRole("option", { name: "Uncategorized" }).click();
  await vi.waitFor(() => {
    expect(router.state.location.search.problemGroup).toBeUndefined();
  });
  await expect.element(picker).toHaveTextContent("Uncategorized");
  await expect.element(legacyCard).toBeVisible();
  await expect.element(opsCard).not.toBeInTheDocument();

  await act(() => router.history.back());
  await vi.waitFor(() => {
    expect(router.state.location.search.problemGroup).toBe("Ops");
  });
  await expect.element(picker).toHaveTextContent("Ops");
  await expect.element(opsCard).toBeVisible();
  await expect.element(legacyCard).not.toBeInTheDocument();

  await act(() => router.navigate({ to: "/settings/memory", search: {} }));
  await expect.element(picker).toHaveTextContent("All");
  await expect.element(screen.getByText("Showing 2 of 2 records")).toBeVisible();
  await expect.element(legacyCard).toBeVisible();
  await expect.element(opsCard).toBeVisible();

  await picker.click();
  await page.getByRole("option", { name: "Uncategorized" }).click();
  await expect.element(picker).toHaveTextContent("Uncategorized");
  await expect.element(legacyCard).toBeVisible();
  await expect.element(opsCard).not.toBeInTheDocument();

  await act(() => router.navigate({ to: "/settings/memory", search: { problemGroup: "Ops" } }));
  await expect.element(picker).toHaveTextContent("Ops");
  await expect.element(opsCard).toBeVisible();
  await expect.element(legacyCard).not.toBeInTheDocument();

  await act(() => router.history.back());
  await expect.element(picker).toHaveTextContent("All");
  await expect.element(screen.getByText("Showing 2 of 2 records")).toBeVisible();
});
