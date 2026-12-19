import { thrownErrorMessage } from "@egresscode/client-runtime/errors";
import {
  accountRuleTargetForRemote,
  readHostCredentialSettings,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
} from "@egresscode/client-runtime/source-control-clients";
import { squashAtomCommandFailure } from "@egresscode/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@egresscode/contracts";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { useBroadcastModeEnabled } from "../../hooks/useBroadcastMode";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { m as resolveMessage } from "../../i18n/messages";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { RedactedLogin } from "./SourceControlAccountRules";
import {
  groupHostAccounts,
  nextHostAccountChoices,
  resolveAccountRuleFallback,
  type AccountRuleFallback,
} from "./SourceControlAccountSettings.logic";

/** Sentinel select value for "inherit owner / host / active CLI login"; logins never contain spaces. */
const INHERIT_ACCOUNT = "inherit default account";

interface ProjectAccountTarget {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly host: string;
  readonly repository: string;
}

function collectAccountTargets(
  members: ReadonlyArray<SidebarProjectGroupMember>,
): ReadonlyArray<ProjectAccountTarget> {
  const seen = new Set<string>();
  const targets: ProjectAccountTarget[] = [];
  for (const member of members) {
    const remoteUrl = member.repositoryIdentity?.locator.remoteUrl;
    if (!remoteUrl) continue;
    const resolved = accountRuleTargetForRemote(remoteUrl);
    if (!resolved) continue;
    const key = `${member.environmentId}:${resolved.definition.kind}:${resolved.host}:${resolved.repository}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      key,
      environmentId: member.environmentId,
      environmentLabel: member.environmentLabel,
      definition: resolved.definition,
      credentials: resolved.credentials,
      host: resolved.host,
      repository: resolved.repository,
    });
  }
  return targets;
}

function InheritLabel({
  fallback,
  cliName,
  revealed,
}: {
  readonly fallback: AccountRuleFallback;
  readonly cliName: string;
  readonly revealed: boolean;
}) {
  if (fallback.account === null) {
    return (
      <span>
        <T>Default</T>
      </span>
    );
  }
  if (fallback.source === "owner") {
    return (
      <span className="flex min-w-0 items-center gap-1">
        <T>
          Default (owner: <RedactedLogin revealed={revealed} account={fallback.account} />)
        </T>
      </span>
    );
  }
  if (fallback.source === "host") {
    return (
      <span className="flex min-w-0 items-center gap-1">
        <T>
          Default (host: <RedactedLogin revealed={revealed} account={fallback.account} />)
        </T>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-1">
      <T>
        Default (active <Var>{cliName}</Var>:{" "}
        <RedactedLogin revealed={revealed} account={fallback.account} />)
      </T>
    </span>
  );
}

function ProjectSourceControlAccountRow({
  target,
  revealed,
  showEnvironment,
}: {
  readonly target: ProjectAccountTarget;
  readonly revealed: boolean;
  readonly showEnvironment: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === target.environmentId);
  const connected = environment?.connection.phase === "connected";
  const canWriteSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(target.environmentId),
  );
  const { hosts, tokens, signIns } = useEnvironmentSettings(target.environmentId, (settings) =>
    readHostCredentialSettings(settings, target.definition.kind),
  );
  const discovery = useEnvironmentQuery(
    connected
      ? sourceControlEnvironment.discovery({ environmentId: target.environmentId, input: {} })
      : null,
    messages,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${target.definition.label} repository account`,
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const providerItem = discovery.data?.sourceControlProviders.find(
    (item) => item.kind === target.definition.kind,
  );
  const group = groupHostAccounts(providerItem?.auth.accounts ?? []).find(
    (entry) => entry.host.trim().toLowerCase() === target.host,
  );
  const choice = Object.hasOwn(hosts, target.host) ? hosts[target.host] : undefined;
  const enabled = choice?.enabled ?? true;
  const savedOverride =
    choice?.repositories && Object.hasOwn(choice.repositories, target.repository)
      ? choice.repositories[target.repository]
      : undefined;
  const ownerKey = target.repository.trim().toLowerCase().split("/")[0];
  const savedOwnerRule =
    ownerKey && choice?.owners && Object.hasOwn(choice.owners, ownerKey)
      ? choice.owners[ownerKey]
      : undefined;
  const selectable = group?.selectable ?? [];
  const discoveryLoaded = discovery.data !== null;
  const staleOverride =
    discoveryLoaded && savedOverride !== undefined && !selectable.includes(savedOverride);
  const hasValidRule =
    discoveryLoaded &&
    ((savedOverride !== undefined && selectable.includes(savedOverride)) ||
      (savedOwnerRule !== undefined && selectable.includes(savedOwnerRule)));
  const fallback = resolveAccountRuleFallback({
    choice,
    group,
    scope: "repositories",
    key: target.repository,
  });
  const savedToken = Object.hasOwn(tokens, target.host) ? tokens[target.host] : undefined;
  const hasSavedToken =
    typeof savedToken === "string" ? savedToken.length > 0 : savedToken !== undefined;
  const hasAppSignIn = (signIns[target.host] ?? "").length > 0;
  const envVar = group?.environmentVariable ?? null;
  const priorityOverridesFallback =
    hasSavedToken || envVar !== null || (hasAppSignIn && !hasValidRule);
  const { cliName } = target.credentials;
  const canEdit = connected && canWriteSettings && !saving;
  const selectDisabled = !canEdit || !enabled || !discoveryLoaded || selectable.length === 0;
  const selectedValue =
    savedOverride === undefined ? INHERIT_ACCOUNT : staleOverride ? "" : savedOverride;

  const save = async (account: string | null) => {
    if (!canEdit) return;
    setSaving(true);
    setSaveError(null);
    const result = await updateSettings({
      environmentId: target.environmentId,
      input: {
        patch: {
          sourceControlHosts: {
            [target.definition.kind]: {
              hosts: nextHostAccountChoices(hosts, target.host, {
                repositories: { [target.repository]: account },
              }),
            },
          },
        },
      },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setSaveError(
        failure instanceof Error
          ? (thrownErrorMessage(failure, resolveMessage) ?? failure.message)
          : gt("Could not save repository account."),
      );
    }
  };

  const title = showEnvironment
    ? `${target.definition.label} · ${target.environmentLabel ?? environment?.label ?? target.environmentId}`
    : `${target.definition.label} account`;

  return (
    <SettingsRow
      title={title}
      description={
        <span data-broadcast-private className="block truncate font-mono text-2xs">
          {target.host}/{target.repository}
        </span>
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {savedOverride !== undefined && (staleOverride || !enabled || selectable.length === 0) ? (
            <Button size="xs" variant="outline" disabled={!canEdit} onClick={() => void save(null)}>
              <T>Use default</T>
            </Button>
          ) : null}
          <div className="w-64 max-w-full">
            <Select
              value={selectedValue}
              disabled={selectDisabled}
              onValueChange={(value) => {
                if (selectDisabled || typeof value !== "string" || !value) return;
                const nextAccount = value === INHERIT_ACCOUNT ? null : value;
                if (nextAccount === (savedOverride ?? null)) return;
                void save(nextAccount);
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt("{label} account for {repository} on {host}", {
                  label: target.definition.label,
                  repository: target.repository,
                  host: target.host,
                })}
              >
                <SelectValue>
                  {(value: string) =>
                    value === INHERIT_ACCOUNT ? (
                      <InheritLabel fallback={fallback} cliName={cliName} revealed={revealed} />
                    ) : savedOverride !== undefined && value === "" ? (
                      <RedactedLogin revealed={revealed} account={savedOverride} />
                    ) : (
                      <RedactedLogin revealed={revealed} account={value} />
                    )
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value={INHERIT_ACCOUNT}>
                  <InheritLabel fallback={fallback} cliName={cliName} revealed={revealed} />
                </SelectItem>
                {selectable.map((account, index) => (
                  <SelectItem key={account} value={account}>
                    <RedactedLogin
                      revealed={revealed}
                      account={account}
                      label={gt("Account {number}", { number: index + 1 })}
                    />
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </div>
      }
    >
      <div className="grid gap-1.5 pb-2">
        {!connected ? (
          <p className="text-xs text-muted-foreground">
            <T>Reconnect this environment to change its repository account.</T>
          </p>
        ) : !canWriteSettings ? (
          <p className="text-xs text-muted-foreground">
            <T>This connection lacks permission to change settings on this environment.</T>
          </p>
        ) : !enabled ? (
          <p className="text-xs text-warning">
            <T>
              <Var>{target.host}</Var> is turned off on this environment. Turn it back on in
              Settings to use an account here.
            </T>
          </p>
        ) : staleOverride && savedOverride !== undefined ? (
          <p className="flex flex-wrap items-center gap-1 text-xs text-warning">
            {priorityOverridesFallback ? (
              <T>
                <RedactedLogin revealed={revealed} account={savedOverride} /> is no longer signed
                in.
              </T>
            ) : (
              <T>
                <RedactedLogin revealed={revealed} account={savedOverride} /> is no longer signed
                in, so this repository falls back to{" "}
                <InheritLabel fallback={fallback} cliName={cliName} revealed={revealed} />.
              </T>
            )}
          </p>
        ) : discoveryLoaded && selectable.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Sign in with{" "}
              <code className="rounded bg-muted px-1 py-px text-2xs">
                <Var>{target.credentials.loginCommand}</Var>
              </code>{" "}
              on this server to pick an account for this repository.
            </T>
          </p>
        ) : null}
        {hasSavedToken ? (
          <p className="text-xs text-warning">
            <T>
              A saved token for <Var>{target.host}</Var> overrides the account chosen here until it
              is removed.
            </T>
          </p>
        ) : hasAppSignIn && envVar ? (
          <p className="text-xs text-warning">
            <T>
              An app sign-in for <Var>{target.host}</Var> is used while active; if it falls back,{" "}
              <Var>{envVar}</Var> overrides CLI account choices until it is unset.
            </T>
          </p>
        ) : hasAppSignIn && hasValidRule ? (
          <p className="text-xs text-warning">
            <T>
              A signed-in repository or owner rule takes precedence over the app sign-in for{" "}
              <Var>{target.host}</Var>; the app sign-in remains the fallback until you sign out.
            </T>
          </p>
        ) : hasAppSignIn ? (
          <p className="text-xs text-warning">
            <T>
              An app sign-in for <Var>{target.host}</Var> is used unless a signed-in repository or
              owner rule applies; it remains the fallback until you sign out.
            </T>
          </p>
        ) : envVar ? (
          <p className="text-xs text-warning">
            <T>
              <Var>{envVar}</Var> is set on the server, so it overrides the account chosen here
              until it is unset.
            </T>
          </p>
        ) : null}
        {saveError ? (
          <p role="alert" className="text-xs text-destructive">
            {saveError}
          </p>
        ) : null}
      </div>
    </SettingsRow>
  );
}

export function ProjectSourceControlAccount({
  members,
}: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const broadcasting = useBroadcastModeEnabled();
  const [revealed, setRevealed] = useState(false);
  const targets = collectAccountTargets(members);
  if (targets.length === 0) return null;

  const effectivelyRevealed = revealed && !broadcasting;
  const distinctEnvironments = new Set(targets.map((target) => target.environmentId));
  const showEnvironment = distinctEnvironments.size > 1 || targets.length > 1;

  return (
    <SettingsSection
      title={gt("Source control account")}
      headerAction={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          disabled={broadcasting}
          onClick={() => setRevealed((current) => !current)}
          aria-label={
            effectivelyRevealed
              ? gt("Hide source control accounts")
              : gt("Reveal source control accounts")
          }
          aria-pressed={effectivelyRevealed}
        >
          {effectivelyRevealed ? <EyeOffIcon /> : <EyeIcon />}
        </Button>
      }
    >
      {targets.map((target) => (
        <ProjectSourceControlAccountRow
          key={target.key}
          target={target}
          revealed={effectivelyRevealed}
          showEnvironment={showEnvironment}
        />
      ))}
    </SettingsSection>
  );
}
