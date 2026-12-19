import type { SourceControlProviderAuth } from "@egresscode/contracts";
import type {
  HostAccountChoice,
  HostCredentialSettings,
} from "@egresscode/client-runtime/source-control-clients";

export type DiscoveredAccount = NonNullable<SourceControlProviderAuth["accounts"]>[number];
export type AccountRuleScope = "owners" | "repositories";

export interface HostAccountGroup {
  readonly host: string;
  readonly activeAccount: string | null;
  readonly selectable: ReadonlyArray<string>;
  readonly broken: ReadonlyArray<DiscoveredAccount>;
  readonly environmentVariable: string | null;
}

export interface HostAccountChoiceChange {
  readonly enabled?: boolean;
  readonly account?: string | null;
  readonly owners?: Readonly<Record<string, string | null>>;
  readonly repositories?: Readonly<Record<string, string | null>>;
}

export interface AccountRuleFallback {
  readonly account: string | null;
  readonly source: "owner" | "host" | "active" | "none";
}

function isValidRuleSegment(segment: string): boolean {
  return /^[\w.-]+$/u.test(segment) && segment !== "." && segment !== "..";
}

export function normalizeAccountRuleKey(scope: AccountRuleScope, raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  const segments = value.split("/");
  if (segments.length !== (scope === "owners" ? 1 : 2)) return null;
  return segments.every(isValidRuleSegment) ? value : null;
}

export function groupHostAccounts(
  accounts: ReadonlyArray<DiscoveredAccount>,
): ReadonlyArray<HostAccountGroup> {
  const hosts = [...new Set(accounts.map((entry) => entry.host))];
  return hosts.map((host) => {
    const entries = accounts.filter((entry) => entry.host === host);
    const stored = entries.filter((entry) => entry.environmentVariable === undefined);
    const selectable = stored.filter((entry) => entry.authenticated);
    return {
      host,
      activeAccount: (selectable.find((entry) => entry.active) ?? selectable[0])?.account ?? null,
      selectable: selectable.map((entry) => entry.account),
      broken: stored.filter((entry) => !entry.authenticated),
      environmentVariable:
        entries.find((entry) => entry.environmentVariable)?.environmentVariable ?? null,
    };
  });
}

export function hostAccountGroupsWithSaved(
  accounts: ReadonlyArray<DiscoveredAccount>,
  savedHosts: HostCredentialSettings["hosts"],
): ReadonlyArray<HostAccountGroup> {
  const groups = groupHostAccounts(accounts);
  const seen = new Set(groups.map((entry) => entry.host.trim().toLowerCase()));
  const extra: HostAccountGroup[] = [];
  for (const rawHost of Object.keys(savedHosts)) {
    const host = rawHost.trim().toLowerCase();
    if (!host || seen.has(host)) continue;
    seen.add(host);
    extra.push({
      host,
      activeAccount: null,
      selectable: [],
      broken: [],
      environmentVariable: null,
    });
  }
  return [...groups, ...extra];
}

export function resolveAccountRuleFallback(input: {
  readonly choice: HostAccountChoice | undefined;
  readonly group: HostAccountGroup | undefined;
  readonly scope: AccountRuleScope;
  readonly key: string;
}): AccountRuleFallback {
  const selectable = new Set(input.group?.selectable ?? []);
  if (input.scope === "repositories") {
    const owner = input.key.trim().toLowerCase().split("/")[0];
    const ownerAccount =
      owner && input.choice?.owners && Object.hasOwn(input.choice.owners, owner)
        ? input.choice.owners[owner]
        : undefined;
    if (ownerAccount !== undefined && selectable.has(ownerAccount)) {
      return { account: ownerAccount, source: "owner" };
    }
  }
  if (input.choice?.account !== undefined && selectable.has(input.choice.account)) {
    return { account: input.choice.account, source: "host" };
  }
  if (input.group?.activeAccount) {
    return { account: input.group.activeAccount, source: "active" };
  }
  return { account: null, source: "none" };
}

function mergeAccountRules(
  previous: Readonly<Record<string, string>> | undefined,
  patch: Readonly<Record<string, string | null>>,
  scope: AccountRuleScope,
): Readonly<Record<string, string>> | undefined {
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(previous ?? {})) {
    if (key && value) entries.set(key, value);
  }
  for (const [rawKey, rawAccount] of Object.entries(patch)) {
    const normalized = normalizeAccountRuleKey(scope, rawKey);
    if (rawAccount === null) {
      entries.delete(rawKey);
      if (normalized !== null) {
        for (const existing of entries.keys()) {
          if (existing.trim().toLowerCase() === normalized) entries.delete(existing);
        }
      }
      continue;
    }
    const account = rawAccount.trim();
    if (normalized === null || account === "") continue;
    for (const existing of entries.keys()) {
      if (existing !== normalized && existing.trim().toLowerCase() === normalized) {
        entries.delete(existing);
      }
    }
    entries.set(normalized, account);
  }
  return entries.size > 0 ? Object.fromEntries(entries) : undefined;
}

export function nextHostAccountChoices(
  current: HostCredentialSettings["hosts"],
  host: string,
  change: HostAccountChoiceChange,
): HostCredentialSettings["hosts"] {
  const hostKey = host.trim().toLowerCase();
  if (!hostKey) return current;
  const previous = Object.hasOwn(current, hostKey) ? current[hostKey] : undefined;
  const enabled = change.enabled ?? previous?.enabled ?? true;
  const account =
    change.account === undefined ? previous?.account : change.account?.trim() || undefined;
  const owners =
    change.owners === undefined
      ? previous?.owners && Object.keys(previous.owners).length > 0
        ? previous.owners
        : undefined
      : mergeAccountRules(previous?.owners, change.owners, "owners");
  const repositories =
    change.repositories === undefined
      ? previous?.repositories && Object.keys(previous.repositories).length > 0
        ? previous.repositories
        : undefined
      : mergeAccountRules(previous?.repositories, change.repositories, "repositories");
  const rest = Object.fromEntries(
    Object.entries(current).filter(([key]) => key !== hostKey && key !== host),
  );
  if (enabled && account === undefined && owners === undefined && repositories === undefined) {
    return rest;
  }
  return {
    ...rest,
    [hostKey]: {
      enabled,
      ...(account === undefined ? {} : { account }),
      ...(owners === undefined ? {} : { owners }),
      ...(repositories === undefined ? {} : { repositories }),
    },
  };
}
