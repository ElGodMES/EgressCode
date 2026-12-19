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
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  settings: null as ServerSettings | null,
  broadcasting: false,
  updateSettings: vi.fn(),
}));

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
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.updateSettings) as never,
}));

import { SourceControlAccountSettings } from "./SourceControlAccountSettings";

const environmentId = EnvironmentId.make("env-1");
const githubDefinition = sourceControlClients.find("github")!;
const gitlabDefinition = sourceControlClients.find("gitlab")!;

function setup(hosts: HostCredentialSettings["hosts"] = {}, broadcasting = false) {
  vi.clearAllMocks();
  state.broadcasting = broadcasting;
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
      <SourceControlAccountSettings
        environmentId={environmentId}
        definition={githubDefinition}
        credentials={githubDefinition.credentials!}
        auth={githubAuth}
        onSaved={onSaved}
      />,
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
      <SourceControlAccountSettings
        environmentId={environmentId}
        definition={githubDefinition}
        credentials={githubDefinition.credentials!}
        auth={githubAuth}
        onSaved={onSaved}
      />,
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
      <SourceControlAccountSettings
        environmentId={environmentId}
        definition={githubDefinition}
        credentials={githubDefinition.credentials!}
        auth={githubAuth}
        onSaved={onSaved}
      />,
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
      <SourceControlAccountSettings
        environmentId={environmentId}
        definition={githubDefinition}
        credentials={githubDefinition.credentials!}
        auth={githubAuth}
        onSaved={onSaved}
      />,
    );
    await expect.element(screen.getByText(/no longer signed in/i)).toBeVisible();
    expect(rowFor("corp").textContent).toMatch(
      /no longer signed in, so this uses no signed-in gh account/i,
    );
  });

  it("keeps logins redacted under broadcast mode and surfaces save errors", async () => {
    setup({}, true);
    state.updateSettings.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("disk full"))),
    );
    const onSaved = vi.fn();

    await using screen = await render(
      <SourceControlAccountSettings
        environmentId={environmentId}
        definition={githubDefinition}
        credentials={githubDefinition.credentials!}
        auth={githubAuth}
        onSaved={onSaved}
      />,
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
      <SourceControlAccountSettings
        environmentId={environmentId}
        definition={gitlabDefinition}
        credentials={{
          cliName: "glab",
          cliLabel: "GitLab CLI",
          loginCommand: "glab auth login",
          tokenEnvVar: "GITLAB_TOKEN",
          tokenAccess: "api",
          newTokenUrl: (host) => `https://${host}`,
        }}
        auth={gitlabAuth}
        onSaved={() => {}}
      />,
    );

    await expect.element(screen.getByText("gitlab.com")).toBeVisible();
    await expect.element(screen.getByText("Owner and repository rules")).not.toBeInTheDocument();
  });
});
