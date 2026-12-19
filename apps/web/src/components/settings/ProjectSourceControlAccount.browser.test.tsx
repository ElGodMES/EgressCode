import { RegistryContext } from "@effect/atom-react";
import {
  readHostCredentialSettings,
  type HostCredentialSettings,
} from "@egresscode/client-runtime/source-control-clients";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type ServerSettings,
  type ServerSettingsPatch,
  type SourceControlDiscoveryResult,
} from "@egresscode/contracts";
import { applyServerSettingsPatch } from "@egresscode/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

const state = vi.hoisted(() => ({
  broadcasting: false,
  settingsByEnv: new Map<string, ServerSettings>(),
  discoveryByEnv: new Map<string, SourceControlDiscoveryResult>(),
  registry: null as AtomRegistry.AtomRegistry | null,
  permissionAtoms: new Map<string, Atom.Writable<boolean>>(),
  updateSettings: vi.fn(),
}));

const getPermissionAtom = (environmentId: EnvironmentId) => {
  let atom = state.permissionAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make(true);
    state.permissionAtoms.set(environmentId, atom);
  }
  return atom;
};

vi.mock(import("../../hooks/useBroadcastMode"), async (original) => ({
  ...(await original()),
  useBroadcastModeEnabled: () => state.broadcasting,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
  useEnvironmentSettings: ((
    environmentId: EnvironmentId,
    selector?: (s: ServerSettings) => unknown,
  ) => {
    const settings = state.settingsByEnv.get(environmentId) ?? DEFAULT_SERVER_SETTINGS;
    return selector ? selector(settings) : settings;
  }) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: () => null,
  usePrimaryEnvironmentId: () => null,
  useEnvironment: () => null,
  useEnvironments: (() => ({
    environments: [envA, envB].map((environmentId) => ({
      environmentId,
      label: environmentId === envA ? "Machine A" : "Machine B",
      connection: { phase: "connected" },
      serverConfig: { settings: state.settingsByEnv.get(environmentId) ?? DEFAULT_SERVER_SETTINGS },
    })),
  })) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: { environmentId: EnvironmentId } | null) => ({
    data: query ? (state.discoveryByEnv.get(query.environmentId) ?? null) : null,
    isPending: false,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/sourceControl"), async (original) => ({
  ...(await original()),
  sourceControlEnvironment: {
    discovery: (input: { environmentId: EnvironmentId }) => input,
  } as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: Object.assign(actual.serverEnvironment.updateSettings, {
        permissionAtom: (environmentId: EnvironmentId) => getPermissionAtom(environmentId),
      }),
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.updateSettings) as never,
}));

import { ProjectSourceControlAccount } from "./ProjectSourceControlAccount";

function makeMember(environmentId: EnvironmentId, remoteUrl: string): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(`proj-${environmentId}`),
    environmentId,
    environmentLabel: environmentId === envA ? "Machine A" : "Machine B",
    physicalProjectKey: `${environmentId}:/work/repo`,
    title: "Repo",
    workspaceRoot: "/work/repo",
    repositoryIdentity: {
      canonicalKey: remoteUrl,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl,
      },
    },
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function githubDiscovery(
  accounts: NonNullable<
    SourceControlDiscoveryResult["sourceControlProviders"][number]["auth"]["accounts"]
  >,
): SourceControlDiscoveryResult {
  return {
    versionControlSystems: [],
    sourceControlProviders: [
      {
        kind: SourceControlProviderKind.make("github"),
        label: "GitHub",
        status: "available",
        version: Option.some("2.81.0"),
        installHint: "",
        detail: Option.none(),
        auth: {
          status: "authenticated",
          account: Option.some(accounts[0]?.account ?? "personal"),
          host: Option.some("github.com"),
          detail: Option.none(),
          accounts,
        },
      },
    ],
  };
}

function setup(input: {
  hostsA?: HostCredentialSettings["hosts"];
  hostsB?: HostCredentialSettings["hosts"];
  tokensA?: HostCredentialSettings["tokens"];
  signInsA?: HostCredentialSettings["signIns"];
  accountsA?: NonNullable<
    SourceControlDiscoveryResult["sourceControlProviders"][number]["auth"]["accounts"]
  >;
  canWriteA?: boolean;
  canWriteB?: boolean;
  broadcasting?: boolean;
}) {
  vi.clearAllMocks();
  state.broadcasting = input.broadcasting ?? false;
  state.settingsByEnv.clear();
  state.discoveryByEnv.clear();
  state.permissionAtoms.clear();
  state.registry = AtomRegistry.make();
  state.permissionAtoms.set(envA, Atom.make(input.canWriteA ?? true));
  state.permissionAtoms.set(envB, Atom.make(input.canWriteB ?? true));
  state.settingsByEnv.set(envA, {
    ...DEFAULT_SERVER_SETTINGS,
    sourceControlHosts: {
      github: {
        hosts: input.hostsA ?? {},
        ...(input.tokensA ? { tokens: input.tokensA } : {}),
        ...(input.signInsA ? { signIns: input.signInsA } : {}),
      },
    },
  });
  state.settingsByEnv.set(envB, {
    ...DEFAULT_SERVER_SETTINGS,
    sourceControlHosts: { github: { hosts: input.hostsB ?? {} } },
  });
  state.discoveryByEnv.set(
    envA,
    githubDiscovery(
      input.accountsA ?? [
        { host: "github.com", account: "personal", active: true, authenticated: true },
        { host: "github.com", account: "work", active: false, authenticated: true },
      ],
    ),
  );
  state.discoveryByEnv.set(
    envB,
    githubDiscovery([
      { host: "github.com", account: "machine-b", active: true, authenticated: true },
    ]),
  );
  state.updateSettings.mockImplementation(
    async (request: { environmentId: EnvironmentId; input: { patch: ServerSettingsPatch } }) => {
      const current = state.settingsByEnv.get(request.environmentId) ?? DEFAULT_SERVER_SETTINGS;
      state.settingsByEnv.set(
        request.environmentId,
        applyServerSettingsPatch(current, request.input.patch),
      );
      return AsyncResult.success(undefined);
    },
  );
}

const renderProjectAccount = (members: ReadonlyArray<SidebarProjectGroupMember>) => (
  <RegistryContext.Provider value={state.registry!}>
    <ProjectSourceControlAccount members={members} />
  </RegistryContext.Provider>
);

describe("ProjectSourceControlAccount", () => {
  it("renders nothing for non-accountRules remotes (GitLab)", async () => {
    setup({});
    await using screen = await render(
      renderProjectAccount([makeMember(envA, "https://gitlab.com/acme/web.git")]),
    );
    expect(screen.container.textContent).toBe("");
  });

  it("isolates environments and remotes, shows token warning, and handles stale overrides", async () => {
    setup({
      hostsA: {
        "github.com": {
          enabled: true,
          account: "personal",
          owners: { acme: "work" },
          repositories: { "acme/web": "gone-login" },
        },
        "ghe.acme.test": { enabled: false },
      },
      hostsB: {
        "github.com": {
          enabled: true,
          repositories: { "acme/other": "machine-b" },
        },
      },
      tokensA: { "github.com": "ghp_synthetic_placeholder" },
    });

    const members = [
      makeMember(envA, "https://github.com/Acme/Web.git"),
      makeMember(envB, "https://github.com/Acme/Other.git"),
    ];

    await using screen = await render(renderProjectAccount(members));

    await expect.element(screen.getByText("github.com/acme/web")).toBeVisible();
    await expect.element(screen.getByText("github.com/acme/other")).toBeVisible();
    await expect.element(screen.getByText(/is no longer signed in\./i)).toBeVisible();
    await expect.element(screen.getByText(/saved token for github\.com overrides/i)).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /falls back to|Default \(host:|Default \(owner:|Default \(active/i,
    );

    await userEvent.click(screen.getByRole("button", { name: "Use default" }));
    await vi.waitFor(() => expect(state.updateSettings).toHaveBeenCalledTimes(1));
    expect(state.updateSettings.mock.calls[0]?.[0].environmentId).toBe(envA);
    expect(state.settingsByEnv.get(envA)?.sourceControlHosts.github?.hosts).toEqual({
      "github.com": {
        enabled: true,
        account: "personal",
        owners: { acme: "work" },
      },
      "ghe.acme.test": { enabled: false },
    });
    // Machine B's override must remain untouched.
    expect(state.settingsByEnv.get(envB)?.sourceControlHosts.github?.hosts).toEqual({
      "github.com": {
        enabled: true,
        repositories: { "acme/other": "machine-b" },
      },
    });
  });

  it("enforces read-only access per environment and reacts to live revocation", async () => {
    setup({
      hostsA: {
        "github.com": {
          enabled: true,
          account: "personal",
          repositories: { "acme/web": "gone-login" },
        },
      },
      hostsB: {
        "github.com": {
          enabled: true,
          repositories: { "acme/other": "machine-b" },
        },
      },
      canWriteA: true,
      canWriteB: false,
    });

    await using screen = await render(
      renderProjectAccount([
        makeMember(envA, "https://github.com/acme/web.git"),
        makeMember(envB, "https://github.com/acme/other.git"),
      ]),
    );

    const permissionNotice =
      "This connection lacks permission to change settings on this environment.";
    await expect.element(screen.getByText(permissionNotice)).toBeVisible();
    await expect
      .element(
        screen.getByRole("combobox", { name: "GitHub account for acme/other on github.com" }),
      )
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Use default" })).toBeEnabled();
    await expect
      .element(screen.getByRole("combobox", { name: "GitHub account for acme/web on github.com" }))
      .toBeEnabled();

    await act(() => {
      state.registry!.set(getPermissionAtom(envA), false);
    });

    await expect.element(screen.getByRole("button", { name: "Use default" })).toBeDisabled();
    await expect
      .element(screen.getByRole("combobox", { name: "GitHub account for acme/web on github.com" }))
      .toBeDisabled();
    expect(screen.getByText(permissionNotice).elements()).toHaveLength(2);
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("matches GitHubRequestPolicy precedence for App sign-in, rules, env tokens, and saved tokens", async () => {
    const member = [makeMember(envA, "https://github.com/acme/web.git")];

    setup({ signInsA: { "github.com": "app-install" } });
    await using screen = await render(renderProjectAccount(member));
    await expect
      .element(
        screen.getByText(
          "An app sign-in for github.com is used unless a signed-in repository or owner rule applies; it remains the fallback until you sign out.",
        ),
      )
      .toBeVisible();
    expect(screen.container.textContent).not.toMatch(/overrides the account chosen here/i);

    setup({
      signInsA: { "github.com": "app-install" },
      hostsA: { "github.com": { enabled: true, repositories: { "acme/web": "work" } } },
    });
    await screen.rerender(renderProjectAccount(member));
    await expect
      .element(
        screen.getByText(
          "A signed-in repository or owner rule takes precedence over the app sign-in for github.com; the app sign-in remains the fallback until you sign out.",
        ),
      )
      .toBeVisible();

    // Stale repository rule falls through to a valid owner rule, which still precedes the App.
    setup({
      signInsA: { "github.com": "app-install" },
      hostsA: {
        "github.com": {
          enabled: true,
          owners: { acme: "work" },
          repositories: { "acme/web": "gone-login" },
        },
      },
    });
    await screen.rerender(renderProjectAccount(member));
    await expect
      .element(
        screen.getByText(
          "A signed-in repository or owner rule takes precedence over the app sign-in for github.com; the app sign-in remains the fallback until you sign out.",
        ),
      )
      .toBeVisible();
    await expect
      .element(screen.getByText(/is no longer signed in, so this repository falls back to/i))
      .toBeVisible();
    await expect.element(screen.getByText(/Default \(owner:/i)).toBeVisible();

    // Stale repository and owner rules do not outrank the App sign-in.
    setup({
      signInsA: { "github.com": "app-install" },
      hostsA: {
        "github.com": {
          enabled: true,
          account: "personal",
          owners: { acme: "gone-owner" },
          repositories: { "acme/web": "gone-login" },
        },
      },
    });
    await screen.rerender(renderProjectAccount(member));
    await expect
      .element(
        screen.getByText(
          "An app sign-in for github.com is used unless a signed-in repository or owner rule applies; it remains the fallback until you sign out.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText(/is no longer signed in\./i)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Use default" })).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /falls back to|Default \(host:|Default \(owner:|Default \(active/i,
    );
    expect(screen.container.textContent).not.toContain("gone-login");
    expect(screen.container.textContent).not.toContain("gone-owner");
    expect(screen.container.textContent).not.toContain("personal");

    // Without App sign-in or tokens, stale repository and owner rules fall back to host default.
    setup({
      hostsA: {
        "github.com": {
          enabled: true,
          account: "personal",
          owners: { acme: "gone-owner" },
          repositories: { "acme/web": "gone-login" },
        },
      },
    });
    await screen.rerender(renderProjectAccount(member));
    await expect
      .element(screen.getByText(/is no longer signed in, so this repository falls back to/i))
      .toBeVisible();
    await expect.element(screen.getByText(/Default \(host:/i)).toBeVisible();
    expect(screen.container.textContent).not.toMatch(/app sign-in/i);

    // With GH_TOKEN set, personalCredential returns source "env" without ruled=true, so App wins
    // while active and GH_TOKEN overrides CLI rules on fallback.
    setup({
      signInsA: { "github.com": "app-install" },
      hostsA: { "github.com": { enabled: true, repositories: { "acme/web": "work" } } },
      accountsA: [
        { host: "github.com", account: "personal", active: true, authenticated: true },
        { host: "github.com", account: "work", active: false, authenticated: true },
        {
          host: "github.com",
          account: "bot",
          active: false,
          authenticated: true,
          environmentVariable: "GH_TOKEN",
        },
      ],
    });
    await screen.rerender(renderProjectAccount(member));
    await expect
      .element(
        screen.getByText(
          "An app sign-in for github.com is used while active; if it falls back, GH_TOKEN overrides CLI account choices until it is unset.",
        ),
      )
      .toBeVisible();

    setup({
      signInsA: { "github.com": "app-install" },
      hostsA: {
        "github.com": {
          enabled: true,
          account: "personal",
          repositories: { "acme/web": "gone-login" },
        },
      },
      accountsA: [
        { host: "github.com", account: "personal", active: true, authenticated: true },
        {
          host: "github.com",
          account: "bot",
          active: false,
          authenticated: true,
          environmentVariable: "GH_TOKEN",
        },
      ],
    });
    await screen.rerender(renderProjectAccount(member));
    await expect.element(screen.getByText(/is no longer signed in\./i)).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "An app sign-in for github.com is used while active; if it falls back, GH_TOKEN overrides CLI account choices until it is unset.",
        ),
      )
      .toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /falls back to|Default \(host:|Default \(owner:|Default \(active/i,
    );

    // Saved token beats App sign-in, GH_TOKEN, and CLI rules.
    setup({
      tokensA: { "github.com": "ghp_synthetic_placeholder" },
      signInsA: { "github.com": "app-install" },
      hostsA: { "github.com": { enabled: true, repositories: { "acme/web": "work" } } },
      accountsA: [
        { host: "github.com", account: "personal", active: true, authenticated: true },
        { host: "github.com", account: "work", active: false, authenticated: true },
        {
          host: "github.com",
          account: "bot",
          active: false,
          authenticated: true,
          environmentVariable: "GH_TOKEN",
        },
      ],
    });
    await screen.rerender(renderProjectAccount(member));
    await expect
      .element(
        screen.getByText(
          "A saved token for github.com overrides the account chosen here until it is removed.",
        ),
      )
      .toBeVisible();
  });

  it("protects redacted identities in broadcast mode and surfaces save errors", async () => {
    setup({
      hostsA: {
        "github.com": {
          enabled: true,
          repositories: { "acme/web": "gone-login" },
        },
      },
      broadcasting: true,
    });
    state.updateSettings.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("offline"))),
    );

    await using screen = await render(
      renderProjectAccount([makeMember(envA, "https://github.com/acme/web.git")]),
    );

    await expect
      .element(screen.getByRole("button", { name: "Reveal source control accounts" }))
      .toBeDisabled();
    expect(screen.container.textContent).not.toContain("gone-login");
    expect(screen.container.textContent).not.toContain("personal");

    await userEvent.click(screen.getByRole("button", { name: "Use default" }));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("offline");
    expect(
      readHostCredentialSettings(state.settingsByEnv.get(envA)!, "github").hosts["github.com"]
        ?.repositories,
    ).toEqual({ "acme/web": "gone-login" });
  });
});
