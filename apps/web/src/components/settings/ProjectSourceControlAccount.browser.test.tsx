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
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

const state = vi.hoisted(() => ({
  broadcasting: false,
  settingsByEnv: new Map<string, ServerSettings>(),
  discoveryByEnv: new Map<string, SourceControlDiscoveryResult>(),
  permissionsByEnv: new Map<string, boolean>(),
  updateSettings: vi.fn(),
}));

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
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: ((atom: { environmentId?: EnvironmentId }) =>
    atom?.environmentId ? (state.permissionsByEnv.get(atom.environmentId) ?? true) : true) as never,
}));
vi.mock(import("../../state/server"), async (original) => ({
  ...(await original()),
  serverEnvironment: {
    updateSettings: {
      permissionAtom: (environmentId: EnvironmentId) => ({ environmentId }),
    },
  } as never,
}));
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
  broadcasting?: boolean;
}) {
  vi.clearAllMocks();
  state.broadcasting = input.broadcasting ?? false;
  state.settingsByEnv.clear();
  state.discoveryByEnv.clear();
  state.permissionsByEnv.clear();
  state.settingsByEnv.set(envA, {
    ...DEFAULT_SERVER_SETTINGS,
    sourceControlHosts: {
      github: {
        hosts: input.hostsA ?? {},
        ...(input.tokensA ? { tokens: input.tokensA } : {}),
      },
    },
  });
  state.settingsByEnv.set(envB, {
    ...DEFAULT_SERVER_SETTINGS,
    sourceControlHosts: { github: { hosts: input.hostsB ?? {} } },
  });
  state.discoveryByEnv.set(
    envA,
    githubDiscovery([
      { host: "github.com", account: "personal", active: true, authenticated: true },
      { host: "github.com", account: "work", active: false, authenticated: true },
    ]),
  );
  state.discoveryByEnv.set(
    envB,
    githubDiscovery([
      { host: "github.com", account: "machine-b", active: true, authenticated: true },
    ]),
  );
  state.permissionsByEnv.set(envA, true);
  state.permissionsByEnv.set(envB, true);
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

describe("ProjectSourceControlAccount", () => {
  it("renders nothing for non-accountRules remotes (GitLab)", async () => {
    setup({});
    await using screen = await render(
      <ProjectSourceControlAccount
        members={[makeMember(envA, "https://gitlab.com/acme/web.git")]}
      />,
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

    await using screen = await render(<ProjectSourceControlAccount members={members} />);

    await expect.element(screen.getByText("github.com/acme/web")).toBeVisible();
    await expect.element(screen.getByText("github.com/acme/other")).toBeVisible();
    await expect.element(screen.getByText(/no longer signed in/i)).toBeVisible();
    await expect.element(screen.getByText(/saved token for github\.com overrides/i)).toBeVisible();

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
      <ProjectSourceControlAccount
        members={[makeMember(envA, "https://github.com/acme/web.git")]}
      />,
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
