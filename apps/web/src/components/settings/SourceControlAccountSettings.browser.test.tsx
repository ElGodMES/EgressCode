import { RegistryContext } from "@effect/atom-react";
import {
  readHostCredentialSettings,
  sourceControlClients,
  type HostCredentialSettings,
} from "@egresscode/client-runtime/source-control-clients";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
  type SourceControlProviderAuth,
} from "@egresscode/contracts";
import { applyServerSettingsPatch } from "@egresscode/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  settings: null as ServerSettings | null,
  broadcasting: false,
  updateSettings: vi.fn(),
  registry: null as AtomRegistry.AtomRegistry | null,
  permissionAtoms: new Map<string, Atom.Writable<boolean>>(),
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
  useEnvironmentSettings: ((
    _environmentId: EnvironmentId,
    selector?: (s: ServerSettings) => unknown,
  ) => (selector ? selector(state.settings!) : state.settings!)) as never,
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

import { SourceControlAccountSettings } from "./SourceControlAccountSettings";

const environmentId = EnvironmentId.make("env-1");
const githubDefinition = sourceControlClients.find("github")!;
const gitlabDefinition = sourceControlClients.find("gitlab")!;

function setup(
  hosts: HostCredentialSettings["hosts"] = {},
  broadcasting = false,
  canUpdateSettings = true,
) {
  vi.clearAllMocks();
  state.broadcasting = broadcasting;
  state.permissionAtoms.clear();
  state.registry = AtomRegistry.make();
  state.permissionAtoms.set(environmentId, Atom.make(canUpdateSettings));
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    sourceControlHosts: {
      github: { hosts },
      gitlab: { hosts: {} },
    },
  };
  state.updateSettings.mockImplementation(
    async (request: { environmentId: EnvironmentId; input: { patch: ServerSettingsPatch } }) => {
      state.settings = applyServerSettingsPatch(state.settings!, request.input.patch);
      return AsyncResult.success(undefined);
    },
  );
}

const githubAuth: SourceControlProviderAuth = {
  status: "authenticated",
  account: Option.some("personal"),
  host: Option.some("github.com"),
  detail: Option.none(),
  accounts: [
    { host: "github.com", account: "personal", active: true, authenticated: true },
    { host: "github.com", account: "work", active: false, authenticated: true },
  ],
};

const renderAccountSettings = (props: Parameters<typeof SourceControlAccountSettings>[0]) => (
  <RegistryContext.Provider value={state.registry!}>
    <SourceControlAccountSettings {...props} />
  </RegistryContext.Provider>
);

describe("SourceControlAccountSettings", () => {
  it("validates, adds, normalizes, preserves overrides, and removes stale rules", async () => {
    setup({
      "ghe.acme.test": { enabled: false, owners: { corp: "corp-bot" } },
      "github.com": {
        enabled: true,
        account: "personal",
        owners: { oldorg: "gone-login" },
      },
    });
    const onSaved = vi.fn();

    await using screen = await render(
      renderAccountSettings({
        environmentId,
        definition: githubDefinition,
        credentials: githubDefinition.credentials!,
        auth: githubAuth,
        onSaved,
      }),
    );

    const rowFor = (target: string) => {
      let node = screen.getByText(target).element().parentElement;
      while (
        node &&
        !node.querySelector(`button[aria-label="Remove account rule for ${target}"]`)
      ) {
        node = node.parentElement;
      }
      expect(node?.parentElement).not.toBeNull();
      return node!.parentElement!;
    };

    await expect.element(screen.getByText("Owner and repository rules").first()).toBeVisible();
    await expect.element(screen.getByText("ghe.acme.test")).toBeVisible();
    await expect.element(screen.getByText("corp")).toBeVisible();
    await expect.element(screen.getByText("oldorg")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Remove account rule for corp" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Remove account rule for oldorg" }))
      .toBeVisible();
    expect(screen.getByText(/no longer signed in/i).elements()).toHaveLength(2);
    expect(rowFor("corp").textContent).toMatch(
      /no longer signed in, so this uses no signed-in gh account/i,
    );
    expect(rowFor("oldorg").textContent).toMatch(/no longer signed in/i);

    const keyInput = screen.getByRole("textbox", { name: "Owner for github.com account rule" });
    await userEvent.fill(keyInput, "acme/invalid");
    await expect
      .element(screen.getByText("Enter a valid owner name without slashes."))
      .toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();

    await userEvent.fill(keyInput, "  Acme-Org ");
    await userEvent.click(screen.getByRole("button", { name: "Add rule" }));

    await vi.waitFor(() => expect(state.updateSettings).toHaveBeenCalledTimes(1));
    expect(
      state.updateSettings.mock.calls[0]?.[0].input.patch.sourceControlHosts.github.hosts,
    ).toEqual({
      "ghe.acme.test": { enabled: false, owners: { corp: "corp-bot" } },
      "github.com": {
        enabled: true,
        account: "personal",
        owners: { oldorg: "gone-login", "acme-org": "personal" },
      },
    });
    expect(onSaved).toHaveBeenCalledTimes(1);

    await screen.rerender(
      renderAccountSettings({
        environmentId,
        definition: githubDefinition,
        credentials: githubDefinition.credentials!,
        auth: githubAuth,
        onSaved,
      }),
    );

    // Toggling the host off must keep saved owner rules intact.
    await userEvent.click(screen.getByRole("switch", { name: "Use GitHub on github.com" }));
    await vi.waitFor(() => expect(state.updateSettings).toHaveBeenCalledTimes(2));
    expect(readHostCredentialSettings(state.settings!, "github").hosts["github.com"]).toEqual({
      enabled: false,
      account: "personal",
      owners: { oldorg: "gone-login", "acme-org": "personal" },
    });

    await screen.rerender(
      renderAccountSettings({
        environmentId,
        definition: githubDefinition,
        credentials: githubDefinition.credentials!,
        auth: githubAuth,
        onSaved,
      }),
    );

    // Stale rule remains removable even while the host is disabled.
    await userEvent.click(screen.getByRole("button", { name: "Remove account rule for oldorg" }));
    await vi.waitFor(() => expect(state.updateSettings).toHaveBeenCalledTimes(3));
    expect(readHostCredentialSettings(state.settings!, "github").hosts["github.com"]).toEqual({
      enabled: false,
      account: "personal",
      owners: { "acme-org": "personal" },
    });

    await screen.rerender(
      renderAccountSettings({
        environmentId,
        definition: githubDefinition,
        credentials: githubDefinition.credentials!,
        auth: githubAuth,
        onSaved,
      }),
    );
    await expect.element(screen.getByText(/no longer signed in/i)).toBeVisible();
    expect(rowFor("corp").textContent).toMatch(
      /no longer signed in, so this uses no signed-in gh account/i,
    );
  });

  it("shows saved state and disables all host and rule mutations when read-only or revoked", async () => {
    const hosts: HostCredentialSettings["hosts"] = {
      "ghe.acme.test": { enabled: false, owners: { corp: "corp-bot" } },
      "github.com": {
        enabled: true,
        account: "stale-pin",
        owners: { acme: "personal" },
        repositories: { "acme/old": "gone-login" },
      },
    };
    setup(hosts, false, false);
    const onSaved = vi.fn();

    await using screen = await render(
      renderAccountSettings({
        environmentId,
        definition: githubDefinition,
        credentials: githubDefinition.credentials!,
        auth: githubAuth,
        onSaved,
      }),
    );

    await expect
      .element(
        screen.getByText(
          "This connection lacks permission to change settings on this environment.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText("github.com")).toBeVisible();
    await expect.element(screen.getByText("ghe.acme.test")).toBeVisible();
    await expect.element(screen.getByText("acme")).toBeVisible();
    await expect.element(screen.getByText("acme/old")).toBeVisible();
    await expect.element(screen.getByText("corp")).toBeVisible();

    await expect
      .element(screen.getByRole("button", { name: "Reveal GitHub accounts" }))
      .toBeEnabled();
    await expect
      .element(screen.getByRole("switch", { name: "Use GitHub on github.com" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("combobox", { name: "GitHub account for github.com" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Use active login" })).toBeDisabled();
    await expect
      .element(screen.getByRole("switch", { name: "Use GitHub on ghe.acme.test" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("combobox", { name: "Account for acme" })).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Remove account rule for acme" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Remove account rule for acme/old" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Remove account rule for corp" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("combobox", { name: "Rule scope for github.com" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("textbox", { name: "Owner for github.com account rule" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("combobox", { name: "Account for new github.com rule" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
    expect(state.updateSettings).not.toHaveBeenCalled();

    // Grant permission live on the same mounted registry, enter a valid rule, then revoke live.
    await act(() => {
      state.registry!.set(getPermissionAtom(environmentId), true);
    });

    const keyInput = screen.getByRole("textbox", { name: "Owner for github.com account rule" });
    await expect.element(keyInput).toBeEnabled();
    await userEvent.fill(keyInput, "neworg");
    await expect.element(screen.getByRole("button", { name: "Add rule" })).toBeEnabled();

    await act(() => {
      state.registry!.set(getPermissionAtom(environmentId), false);
    });

    await expect
      .element(
        screen.getByText(
          "This connection lacks permission to change settings on this environment.",
        ),
      )
      .toBeVisible();
    await expect.element(keyInput).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
    await expect
      .element(screen.getByRole("switch", { name: "Use GitHub on github.com" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Use active login" })).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Remove account rule for acme" }))
      .toBeDisabled();

    const form = keyInput.element().closest("form");
    expect(form).not.toBeNull();
    form!.requestSubmit();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("disables mutation controls while a save is pending and re-enables them afterwards", async () => {
    setup({
      "github.com": {
        enabled: true,
        account: "stale-pin",
        owners: { acme: "personal" },
      },
    });
    let finishSave!: () => void;
    state.updateSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = () => resolve(AsyncResult.success(undefined));
        }),
    );

    await using screen = await render(
      renderAccountSettings({
        environmentId,
        definition: githubDefinition,
        credentials: githubDefinition.credentials!,
        auth: githubAuth,
        onSaved: () => {},
      }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Use active login" }));
    await expect
      .element(screen.getByRole("switch", { name: "Use GitHub on github.com" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("combobox", { name: "GitHub account for github.com" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Remove account rule for acme" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("textbox", { name: "Owner for github.com account rule" }))
      .toBeDisabled();

    await act(() => {
      finishSave();
    });

    await expect
      .element(screen.getByRole("switch", { name: "Use GitHub on github.com" }))
      .toBeEnabled();
    await expect
      .element(screen.getByRole("button", { name: "Remove account rule for acme" }))
      .toBeEnabled();
  });

  it("keeps logins redacted under broadcast mode and surfaces save errors", async () => {
    setup({}, true);
    state.updateSettings.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("disk full"))),
    );
    const onSaved = vi.fn();

    await using screen = await render(
      renderAccountSettings({
        environmentId,
        definition: githubDefinition,
        credentials: githubDefinition.credentials!,
        auth: githubAuth,
        onSaved,
      }),
    );

    await expect
      .element(screen.getByRole("button", { name: "Reveal GitHub accounts" }))
      .toBeDisabled();
    expect(screen.container.textContent).not.toContain("personal");
    expect(screen.container.textContent).not.toContain("work");

    const keyInput = screen.getByRole("textbox", { name: "Owner for github.com account rule" });
    await userEvent.fill(keyInput, "acme");
    await userEvent.click(screen.getByRole("button", { name: "Add rule" }));

    await expect.element(screen.getByRole("alert")).toHaveTextContent("disk full");
    await expect.element(keyInput).toHaveValue("acme");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("does not render owner/repository rules for providers without accountRules (GitLab)", async () => {
    setup({});
    const gitlabAuth: SourceControlProviderAuth = {
      status: "authenticated",
      account: Option.some("gl-user"),
      host: Option.some("gitlab.com"),
      detail: Option.none(),
      accounts: [{ host: "gitlab.com", account: "gl-user", active: true, authenticated: true }],
    };

    await using screen = await render(
      renderAccountSettings({
        environmentId,
        definition: gitlabDefinition,
        credentials: {
          cliName: "glab",
          cliLabel: "GitLab CLI",
          loginCommand: "glab auth login",
          tokenEnvVar: "GITLAB_TOKEN",
          tokenAccess: "api",
          newTokenUrl: (host) => `https://${host}`,
        },
        auth: gitlabAuth,
        onSaved: () => {},
      }),
    );

    await expect.element(screen.getByText("gitlab.com")).toBeVisible();
    await expect.element(screen.getByText("Owner and repository rules")).not.toBeInTheDocument();
  });
});
