import { describe, expect, it } from "vite-plus/test";

import {
  groupHostAccounts,
  hostAccountGroupsWithSaved,
  nextHostAccountChoices,
  normalizeAccountRuleKey,
  resolveAccountRuleFallback,
} from "./SourceControlAccountSettings.logic";

describe("groupHostAccounts", () => {
  it("groups logins by host, keeping broken and environment logins out of the picker", () => {
    expect(
      groupHostAccounts([
        { host: "github.com", account: "personal", active: true, authenticated: true },
        { host: "github.com", account: "work", active: false, authenticated: true },
        { host: "github.com", account: "old", active: false, authenticated: false, error: "bad" },
        {
          host: "github.com",
          account: "bot",
          active: false,
          authenticated: true,
          environmentVariable: "GH_TOKEN",
        },
        { host: "ghe.acme.test", account: "jm", active: false, authenticated: true },
      ]),
    ).toEqual([
      {
        host: "github.com",
        activeAccount: "personal",
        selectable: ["personal", "work"],
        broken: [
          { host: "github.com", account: "old", active: false, authenticated: false, error: "bad" },
        ],
        environmentVariable: "GH_TOKEN",
      },
      {
        host: "ghe.acme.test",
        activeAccount: "jm",
        selectable: ["jm"],
        broken: [],
        environmentVariable: null,
      },
    ]);
  });

  it("includes saved hosts missing from discovery so stale rules remain removable", () => {
    const groups = hostAccountGroupsWithSaved(
      [{ host: "github.com", account: "personal", active: true, authenticated: true }],
      {
        "ghe.acme.test": {
          enabled: true,
          owners: { acme: "work" },
        },
      },
    );
    expect(groups.map((entry) => entry.host)).toEqual(["github.com", "ghe.acme.test"]);
    expect(groups[1]).toEqual({
      host: "ghe.acme.test",
      activeAccount: null,
      selectable: [],
      broken: [],
      environmentVariable: null,
    });
  });
});

describe("normalizeAccountRuleKey", () => {
  it("normalizes valid owner and repository keys and rejects invalid ones", () => {
    expect(normalizeAccountRuleKey("owners", "  Acme-Org ")).toBe("acme-org");
    expect(normalizeAccountRuleKey("owners", "acme/repo")).toBeNull();
    expect(normalizeAccountRuleKey("owners", "..")).toBeNull();
    expect(normalizeAccountRuleKey("owners", "bad owner")).toBeNull();
    expect(normalizeAccountRuleKey("owners", "")).toBeNull();

    expect(normalizeAccountRuleKey("repositories", "  Acme/Web.App ")).toBe("acme/web.app");
    expect(normalizeAccountRuleKey("repositories", "acme")).toBeNull();
    expect(normalizeAccountRuleKey("repositories", "acme/sub/repo")).toBeNull();
    expect(normalizeAccountRuleKey("repositories", "acme/..")).toBeNull();
    expect(normalizeAccountRuleKey("repositories", "acme/repo?x=1")).toBeNull();
    expect(normalizeAccountRuleKey("repositories", "acme/ bad")).toBeNull();
  });
});

describe("resolveAccountRuleFallback", () => {
  const group = {
    host: "github.com",
    activeAccount: "active",
    selectable: ["active", "host-pin", "owner-login"],
    broken: [],
    environmentVariable: null,
  };

  it("falls through owner -> host pin -> active CLI, skipping stale logins", () => {
    expect(
      resolveAccountRuleFallback({
        choice: {
          enabled: true,
          account: "host-pin",
          owners: { acme: "owner-login" },
        },
        group,
        scope: "repositories",
        key: "acme/web",
      }),
    ).toEqual({ account: "owner-login", source: "owner" });

    expect(
      resolveAccountRuleFallback({
        choice: {
          enabled: true,
          account: "host-pin",
          owners: { acme: "gone-owner" },
        },
        group,
        scope: "repositories",
        key: "acme/web",
      }),
    ).toEqual({ account: "host-pin", source: "host" });

    expect(
      resolveAccountRuleFallback({
        choice: {
          enabled: true,
          account: "gone-host",
          owners: { acme: "gone-owner" },
        },
        group,
        scope: "repositories",
        key: "acme/web",
      }),
    ).toEqual({ account: "active", source: "active" });

    expect(
      resolveAccountRuleFallback({
        choice: {
          enabled: true,
          account: "host-pin",
          owners: { acme: "owner-login" },
        },
        group,
        scope: "owners",
        key: "acme",
      }),
    ).toEqual({ account: "host-pin", source: "host" });

    expect(
      resolveAccountRuleFallback({
        choice: { enabled: true },
        group: { ...group, activeAccount: null, selectable: [] },
        scope: "repositories",
        key: "acme/web",
      }),
    ).toEqual({ account: null, source: "none" });
  });
});

describe("nextHostAccountChoices", () => {
  it("pins an account, keeps other hosts, and drops a host back on the CLI defaults", () => {
    const other = { "ghe.acme.test": { enabled: false } };
    const pinned = nextHostAccountChoices(other, "github.com", { account: "work" });
    expect(pinned).toEqual({ ...other, "github.com": { enabled: true, account: "work" } });

    const disabled = nextHostAccountChoices(pinned, "github.com", { enabled: false });
    expect(disabled["github.com"]).toEqual({ enabled: false, account: "work" });

    expect(
      nextHostAccountChoices(disabled, "github.com", { enabled: true, account: null }),
    ).toEqual(other);
  });

  it("preserves owner and repository overrides when toggling enabled or changing/clearing host pin", () => {
    const initial = {
      "ghe.acme.test": { enabled: false, owners: { corp: "corp-bot" } },
      "github.com": {
        enabled: true,
        account: "personal",
        owners: { acme: "work" },
        repositories: { "acme/infra": "infra-bot" },
      },
    };

    const disabled = nextHostAccountChoices(initial, "github.com", { enabled: false });
    expect(disabled).toEqual({
      ...initial,
      "github.com": {
        enabled: false,
        account: "personal",
        owners: { acme: "work" },
        repositories: { "acme/infra": "infra-bot" },
      },
    });

    const clearedPin = nextHostAccountChoices(disabled, "github.com", {
      enabled: true,
      account: null,
    });
    expect(clearedPin).toEqual({
      ...initial,
      "github.com": {
        enabled: true,
        owners: { acme: "work" },
        repositories: { "acme/infra": "infra-bot" },
      },
    });
  });

  it("adds, updates, normalizes, and deletes owner/repository rules while dropping empty host entries", () => {
    const added = nextHostAccountChoices({}, "GitHub.COM", {
      owners: { " Acme ": " work " },
      repositories: { "Acme/Web": "web-bot" },
    });
    expect(added).toEqual({
      "github.com": {
        enabled: true,
        owners: { acme: "work" },
        repositories: { "acme/web": "web-bot" },
      },
    });

    const updated = nextHostAccountChoices(added, "github.com", {
      repositories: { "acme/web": "other", "acme/bad/key": "ignored" },
    });
    expect(updated["github.com"]).toEqual({
      enabled: true,
      owners: { acme: "work" },
      repositories: { "acme/web": "other" },
    });

    const removedRepo = nextHostAccountChoices(updated, "github.com", {
      repositories: { "Acme/Web": null },
    });
    expect(removedRepo["github.com"]).toEqual({
      enabled: true,
      owners: { acme: "work" },
    });

    expect(nextHostAccountChoices(removedRepo, "github.com", { owners: { acme: null } })).toEqual(
      {},
    );
  });
});
