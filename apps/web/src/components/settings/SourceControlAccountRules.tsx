import type { HostAccountChoice } from "@egresscode/client-runtime/source-control-clients";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { redactedPlaceholder } from "./RedactedSensitiveText";
import {
  normalizeAccountRuleKey,
  resolveAccountRuleFallback,
  type AccountRuleFallback,
  type AccountRuleScope,
  type HostAccountGroup,
} from "./SourceControlAccountSettings.logic";

export function RedactedLogin(props: {
  readonly account: string;
  readonly revealed: boolean;
  readonly label?: string;
}) {
  const gt = useGT();
  return props.revealed ? (
    <span className="min-w-0 truncate font-mono text-2xs">{props.account}</span>
  ) : (
    <span className="min-w-0 truncate font-mono text-2xs">
      <span className="select-none blur-xs" aria-hidden>
        {redactedPlaceholder(props.account)}
      </span>
      <span className="sr-only">{props.label ?? gt("Hidden account")}</span>
    </span>
  );
}

function FallbackAccountText({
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
        <T>
          no signed-in <Var>{cliName}</Var> account
        </T>
      </span>
    );
  }
  if (fallback.source === "owner") {
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        <T>
          owner rule (<RedactedLogin revealed={revealed} account={fallback.account} />)
        </T>
      </span>
    );
  }
  if (fallback.source === "host") {
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        <T>
          host default (<RedactedLogin revealed={revealed} account={fallback.account} />)
        </T>
      </span>
    );
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <T>
        active <Var>{cliName}</Var> account (
        <RedactedLogin revealed={revealed} account={fallback.account} />)
      </T>
    </span>
  );
}

function RuleRow({
  scope,
  ruleKey,
  account,
  choice,
  group,
  cliName,
  enabled,
  canEdit,
  revealed,
  saving,
  onSaveRule,
}: {
  readonly scope: AccountRuleScope;
  readonly ruleKey: string;
  readonly account: string;
  readonly choice: HostAccountChoice | undefined;
  readonly group: HostAccountGroup;
  readonly cliName: string;
  readonly enabled: boolean;
  readonly canEdit: boolean;
  readonly revealed: boolean;
  readonly saving: boolean;
  readonly onSaveRule: (
    scope: AccountRuleScope,
    key: string,
    account: string | null,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const stale = !group.selectable.includes(account);
  const fallback = resolveAccountRuleFallback({ choice, group, scope, key: ruleKey });
  const controlsDisabled = saving || !canEdit;
  const selectDisabled = controlsDisabled || !enabled || group.selectable.length === 0;

  return (
    <div className="grid gap-1.5 rounded-lg border border-border/70 bg-muted/20 px-2.5 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <code data-broadcast-private className="block truncate font-mono text-xs text-foreground">
            {ruleKey}
          </code>
          <span className="text-2xs text-muted-foreground">
            {scope === "repositories" ? gt("Repository override") : gt("Owner override")}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {group.selectable.length > 0 ? (
            <div className="w-48 max-w-full">
              <Select
                value={stale ? "" : account}
                disabled={selectDisabled}
                onValueChange={(value) => {
                  if (selectDisabled || typeof value !== "string" || !value || value === account) {
                    return;
                  }
                  void onSaveRule(scope, ruleKey, value);
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt("Account for {target}", { target: ruleKey })}
                >
                  <SelectValue>
                    {() => <RedactedLogin revealed={revealed} account={account} />}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {group.selectable.map((entry, index) => (
                    <SelectItem key={entry} value={entry}>
                      <RedactedLogin
                        revealed={revealed}
                        account={entry}
                        label={gt("Account {number}", { number: index + 1 })}
                      />
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : (
            <RedactedLogin revealed={revealed} account={account} />
          )}
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={controlsDisabled}
            aria-label={gt("Remove account rule for {target}", { target: ruleKey })}
            onClick={() => {
              if (controlsDisabled) return;
              void onSaveRule(scope, ruleKey, null);
            }}
          >
            <Trash2Icon className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>
      {stale ? (
        <p className="flex flex-wrap items-center gap-1 text-xs text-warning">
          <T>
            <RedactedLogin revealed={revealed} account={account} /> is no longer signed in, so this
            uses <FallbackAccountText fallback={fallback} cliName={cliName} revealed={revealed} />.
          </T>
        </p>
      ) : null}
    </div>
  );
}

export function SourceControlAccountRules({
  host,
  cliName,
  choice,
  group,
  enabled,
  canEdit,
  revealed,
  saving,
  onSaveRule,
}: {
  readonly host: string;
  readonly cliName: string;
  readonly choice: HostAccountChoice | undefined;
  readonly group: HostAccountGroup;
  readonly enabled: boolean;
  readonly canEdit: boolean;
  readonly revealed: boolean;
  readonly saving: boolean;
  readonly onSaveRule: (
    scope: AccountRuleScope,
    key: string,
    account: string | null,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const [scope, setScope] = useState<AccountRuleScope>("owners");
  const [draftKey, setDraftKey] = useState("");
  const [selectedAccount, setSelectedAccount] = useState<string>("");

  const activeSelection = group.selectable.includes(selectedAccount)
    ? selectedAccount
    : (group.selectable[0] ?? "");
  const normalizedDraft = normalizeAccountRuleKey(scope, draftKey);
  const showInvalidKey = draftKey.trim().length > 0 && normalizedDraft === null;
  const ownerEntries = Object.entries(choice?.owners ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const repositoryEntries = Object.entries(choice?.repositories ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const controlsDisabled = saving || !canEdit;
  const canAdd =
    !controlsDisabled &&
    enabled &&
    group.selectable.length > 0 &&
    activeSelection !== "" &&
    normalizedDraft !== null;

  const submitRule = async () => {
    if (!canAdd || normalizedDraft === null) return;
    const saved = await onSaveRule(scope, normalizedDraft, activeSelection);
    if (saved) setDraftKey("");
  };

  return (
    <div className="grid gap-2.5 border-t border-border/60 pt-2.5">
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-foreground">
          <T>Owner and repository rules</T>
        </p>
        <p className="text-xs text-muted-foreground">
          <T>
            Repository rules override owner rules, which override the <Var>{host}</Var> default and
            active <Var>{cliName}</Var> login.
          </T>
        </p>
      </div>

      {ownerEntries.length > 0 || repositoryEntries.length > 0 ? (
        <div className="grid gap-2">
          {ownerEntries.map(([ruleKey, account]) => (
            <RuleRow
              key={`owners:${ruleKey}`}
              scope="owners"
              ruleKey={ruleKey}
              account={account}
              choice={choice}
              group={group}
              cliName={cliName}
              enabled={enabled}
              canEdit={canEdit}
              revealed={revealed}
              saving={saving}
              onSaveRule={onSaveRule}
            />
          ))}
          {repositoryEntries.map(([ruleKey, account]) => (
            <RuleRow
              key={`repositories:${ruleKey}`}
              scope="repositories"
              ruleKey={ruleKey}
              account={account}
              choice={choice}
              group={group}
              cliName={cliName}
              enabled={enabled}
              canEdit={canEdit}
              revealed={revealed}
              saving={saving}
              onSaveRule={onSaveRule}
            />
          ))}
        </div>
      ) : null}

      {group.selectable.length > 0 ? (
        <form
          className="grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submitRule();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-32">
              <Select
                value={scope}
                disabled={controlsDisabled || !enabled}
                onValueChange={(value) => {
                  if (value === "owners" || value === "repositories") setScope(value);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt("Rule scope for {host}", { host })}>
                  <SelectValue>
                    {(value: string) => (value === "repositories" ? gt("Repository") : gt("Owner"))}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  <SelectItem value="owners">{gt("Owner")}</SelectItem>
                  <SelectItem value="repositories">{gt("Repository")}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
            <Input
              data-broadcast-field
              size="sm"
              className="min-w-40 flex-1"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={controlsDisabled || !enabled}
              aria-label={
                scope === "repositories"
                  ? gt("Repository for {host} account rule", { host })
                  : gt("Owner for {host} account rule", { host })
              }
              aria-invalid={showInvalidKey}
              placeholder={scope === "repositories" ? "owner/repo" : "owner"}
              value={draftKey}
              onChange={(event) => setDraftKey(event.target.value)}
            />
            <div className="w-44 max-w-full">
              <Select
                value={activeSelection}
                disabled={controlsDisabled || !enabled}
                onValueChange={(value) => {
                  if (typeof value === "string" && value) setSelectedAccount(value);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt("Account for new {host} rule", { host })}>
                  <SelectValue>
                    {(value: string) => <RedactedLogin revealed={revealed} account={value} />}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {group.selectable.map((entry, index) => (
                    <SelectItem key={entry} value={entry}>
                      <RedactedLogin
                        revealed={revealed}
                        account={entry}
                        label={gt("Account {number}", { number: index + 1 })}
                      />
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <Button type="submit" size="sm" variant="outline" disabled={!canAdd}>
              <T>Add rule</T>
            </Button>
          </div>
          {showInvalidKey ? (
            <p className="text-xs text-destructive">
              {scope === "repositories"
                ? gt("Enter a valid repository as owner/repo.")
                : gt("Enter a valid owner name without slashes.")}
            </p>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}
