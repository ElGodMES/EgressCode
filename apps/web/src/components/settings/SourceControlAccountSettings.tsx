import { thrownErrorMessage } from "@egresscode/client-runtime/errors";
import { squashAtomCommandFailure } from "@egresscode/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SourceControlProviderAuth } from "@egresscode/contracts";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";

import { useBroadcastModeEnabled } from "../../hooks/useBroadcastMode";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { m as resolveMessage } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  hostAccountGroupsWithSaved,
  nextHostAccountChoices,
  type HostAccountChoiceChange,
} from "./SourceControlAccountSettings.logic";
import {
  readHostCredentialSettings,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
} from "@egresscode/client-runtime/source-control-clients";
import { RedactedLogin, SourceControlAccountRules } from "./SourceControlAccountRules";

/** Sentinel select value for "follow the CLI's active login"; logins never contain spaces. */
const ACTIVE_ACCOUNT = "active cli account";

export function SourceControlAccountSettings({
  environmentId,
  definition,
  credentials,
  auth,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly auth: SourceControlProviderAuth;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const broadcasting = useBroadcastModeEnabled();
  const { hosts } = useEnvironmentSettings(environmentId, (settings) =>
    readHostCredentialSettings(settings, definition.kind),
  );
  const { label } = definition;
  const { cliName } = credentials;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${label} account settings`,
  });
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const controlsDisabled = saving || !canUpdateSettings;
  const effectivelyRevealed = revealed && !broadcasting;
  const groups = hostAccountGroupsWithSaved(auth.accounts ?? [], hosts);

  const save = async (host: string, change: HostAccountChoiceChange): Promise<boolean> => {
    if (!canUpdateSettings || saving) return false;
    setSaving(true);
    setSaveError(null);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          sourceControlHosts: {
            [definition.kind]: { hosts: nextHostAccountChoices(hosts, host, change) },
          },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      onSaved();
      return true;
    }
    const failure = squashAtomCommandFailure(result);
    setSaveError(
      failure instanceof Error
        ? (thrownErrorMessage(failure, resolveMessage) ?? failure.message)
        : gt("Could not save account settings."),
    );
    return false;
  };

  if (groups.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>
          Sign in with{" "}
          <code className="rounded bg-muted px-1 py-px text-2xs">
            <Var>{credentials.loginCommand}</Var>
          </code>{" "}
          on the server host, then rescan to choose accounts here.
        </T>
      </p>
    );
  }

  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
          <T>
            Choose which{" "}
            <code className="rounded bg-muted px-1 py-px text-2xs">
              <Var>{cliName}</Var>
            </code>{" "}
            login each <Var>{label}</Var> host uses, or turn a host off.
          </T>
        </p>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          disabled={broadcasting}
          onClick={() => setRevealed((current) => !current)}
          aria-label={
            effectivelyRevealed
              ? gt("Hide {label} accounts", { label })
              : gt("Reveal {label} accounts", { label })
          }
          aria-pressed={effectivelyRevealed}
        >
          {effectivelyRevealed ? <EyeOffIcon /> : <EyeIcon />}
        </Button>
      </div>
      {!canUpdateSettings ? (
        <p className="text-xs text-muted-foreground">
          <T>This connection lacks permission to change settings on this environment.</T>
        </p>
      ) : null}
      {saveError ? (
        <p role="alert" className="text-xs text-destructive">
          {saveError}
        </p>
      ) : null}
      {groups.map((group) => {
        const hostKey = group.host.trim().toLowerCase();
        const choice = Object.hasOwn(hosts, hostKey) ? hosts[hostKey] : undefined;
        const enabled = choice?.enabled ?? true;
        const stalePin =
          choice?.account !== undefined && !group.selectable.includes(choice.account);
        const pinned = choice?.account !== undefined && !stalePin ? choice.account : ACTIVE_ACCOUNT;
        return (
          <div key={group.host} className="grid gap-2">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <span className="text-xs font-medium text-foreground">{group.host}</span>
                {group.selectable.length === 1 && group.selectable[0] !== undefined ? (
                  <p className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                    <span>
                      <T>Signed in as</T>
                    </span>
                    <RedactedLogin revealed={effectivelyRevealed} account={group.selectable[0]} />
                  </p>
                ) : group.selectable.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      No signed-in <Var>{cliName}</Var> accounts on this host.
                    </T>
                  </p>
                ) : null}
              </div>
              <Switch
                checked={enabled}
                disabled={controlsDisabled}
                aria-label={gt("Use {label} on {host}", { label, host: group.host })}
                onCheckedChange={(checked) => void save(group.host, { enabled: checked })}
              />
            </div>
            {group.selectable.length > 1 ? (
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-muted-foreground">
                  <T>Account</T>
                </span>
                <div className="w-64 max-w-full">
                  <Select
                    value={pinned}
                    disabled={controlsDisabled || !enabled}
                    onValueChange={(value) => {
                      if (controlsDisabled || !enabled || typeof value !== "string") return;
                      void save(group.host, {
                        account: value === ACTIVE_ACCOUNT ? null : value,
                      });
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={gt("{label} account for {host}", { label, host: group.host })}
                    >
                      <SelectValue>
                        {(value: string) =>
                          value === ACTIVE_ACCOUNT ? (
                            <span className="flex min-w-0 items-center gap-1">
                              {group.activeAccount ? (
                                <T>
                                  Active <Var>{cliName}</Var> account (
                                  <RedactedLogin
                                    revealed={effectivelyRevealed}
                                    account={group.activeAccount}
                                  />
                                  )
                                </T>
                              ) : (
                                <T>
                                  Active <Var>{cliName}</Var> account
                                </T>
                              )}
                            </span>
                          ) : (
                            <RedactedLogin revealed={effectivelyRevealed} account={value} />
                          )
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem value={ACTIVE_ACCOUNT}>
                        <span className="flex min-w-0 items-center gap-1">
                          {group.activeAccount ? (
                            <T>
                              Active <Var>{cliName}</Var> account (
                              <RedactedLogin
                                revealed={effectivelyRevealed}
                                account={group.activeAccount}
                              />
                              )
                            </T>
                          ) : (
                            <T>
                              Active <Var>{cliName}</Var> account
                            </T>
                          )}
                        </span>
                      </SelectItem>
                      {group.selectable.map((account, index) => (
                        <SelectItem key={account} value={account}>
                          <RedactedLogin
                            revealed={effectivelyRevealed}
                            account={account}
                            label={gt("Account {number}", { number: index + 1 })}
                          />
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>
            ) : null}
            {stalePin ? (
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-warning">
                  <T>
                    The chosen login is no longer signed in, so the active <Var>{cliName}</Var>{" "}
                    login is used.
                  </T>
                </p>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={controlsDisabled}
                  onClick={() => void save(group.host, { account: null })}
                >
                  <T>Use active login</T>
                </Button>
              </div>
            ) : null}
            {group.broken.map((entry) => (
              <p
                key={entry.account}
                className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground/70"
              >
                {entry.error ? (
                  <T>
                    <RedactedLogin revealed={effectivelyRevealed} account={entry.account} />{" "}
                    <span>
                      can&apos;t be used: <Var>{entry.error}</Var>
                    </span>
                  </T>
                ) : (
                  <T>
                    <RedactedLogin revealed={effectivelyRevealed} account={entry.account} />{" "}
                    <span>
                      can&apos;t be used: <Var>{cliName}</Var> reports this login as invalid.
                    </span>
                  </T>
                )}
              </p>
            ))}
            {group.environmentVariable ? (
              <p className="text-xs text-warning">
                <T>
                  <Var>{group.environmentVariable}</Var> is set on the server, so it overrides the
                  account chosen here until it is unset.
                </T>
              </p>
            ) : null}
            {credentials.accountRules ? (
              <SourceControlAccountRules
                host={group.host}
                cliName={cliName}
                choice={choice}
                group={group}
                enabled={enabled}
                canEdit={canUpdateSettings}
                revealed={effectivelyRevealed}
                saving={saving}
                onSaveRule={(scope, key, account) =>
                  save(group.host, { [scope]: { [key]: account } })
                }
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
