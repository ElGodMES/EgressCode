import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  mcpServerDescription,
  mcpServerStatus,
} from "@egresscode/client-runtime/state/mcp-servers";
import {
  isSecretReference,
  type EnvironmentId,
  type McpMarketplaceCredentials,
  type McpMarketplaceServerId,
  type McpServerDiscoveryItem,
  type SecretReference,
  type SettingsSecretValue,
} from "@egresscode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon, ChevronDownIcon, DatabaseIcon, GlobeIcon } from "lucide-react";
import { useContext, useRef, useState, type ElementType } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { mcpServersEnvironment } from "../../state/mcpServers";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { Label } from "../ui/label";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import {
  MCP_MARKETPLACE_SERVERS,
  normalizeEnabledMcpMarketplaceIds,
  toggleMcpMarketplaceServer,
  type McpMarketplaceServer,
} from "./mcpMarketplace";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import {
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import { mcpServerSettingsSearchId, useSearchableSetting } from "./settingsSearch";

type ConfigurableMcpServerId = "postgres";
type ServerIconComponent = ElementType<{ className?: string; "aria-hidden"?: boolean }>;

interface PendingToggleOverride {
  readonly enabled: boolean;
  readonly seq: number;
  readonly settled: boolean;
}

type PendingToggleOverrides = Partial<Record<McpMarketplaceServerId, PendingToggleOverride>>;

interface PendingToggleState {
  readonly environmentId: EnvironmentId;
  readonly mutationSeq: number;
  readonly overrides: PendingToggleOverrides;
}

const SERVER_ICONS: Readonly<Record<McpMarketplaceServerId, ServerIconComponent>> = {
  postgres: DatabaseIcon,
  deepwiki: GlobeIcon,
  blender: BoxIcon,
};

function isConfigurableServerId(id: McpMarketplaceServerId): id is ConfigurableMcpServerId {
  return id === "postgres";
}

function hasSecretValue(value: SettingsSecretValue | undefined): boolean {
  return typeof value === "string" ? value.length > 0 : value !== undefined;
}

function mcpServerStatusDot(
  discoveryItem: McpServerDiscoveryItem | undefined,
  isEnabled: boolean,
  runtimeAvailable: boolean,
): string {
  if (!runtimeAvailable) return "bg-warning";
  if (!isEnabled) return "bg-muted-foreground/35";
  if (discoveryItem === undefined) return "bg-muted-foreground/35";
  return discoveryItem.configStatus === "ready" ? "bg-success" : "bg-warning";
}

function McpServerMark({
  serverId,
  dotClassName,
}: {
  readonly serverId: McpMarketplaceServerId;
  readonly dotClassName: string;
}) {
  const Icon = SERVER_ICONS[serverId];
  return (
    <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
      <Icon className="size-4.5 text-foreground/80" aria-hidden />
      <span
        className={cn(
          "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
          dotClassName,
        )}
        aria-hidden
      />
    </span>
  );
}

function McpServerCredentialForm({
  environmentId,
  serverId,
  savedValue,
  discoveryItem,
  canUpdateSettings,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverId: ConfigurableMcpServerId;
  readonly savedValue: SettingsSecretValue | undefined;
  readonly discoveryItem: McpServerDiscoveryItem | undefined;
  readonly canUpdateSettings: boolean;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const secretSources = useSecretSources(environmentId);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save Postgres MCP connection string",
  });
  const [pending, setPending] = useState<{
    readonly key: string;
    readonly draft: string | SecretReference;
  } | null>(null);
  const [validity, setValidity] = useState<{
    readonly key: string;
    readonly valid: boolean;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  const isSaved = hasSecretValue(savedValue);
  const sourceKey = JSON.stringify(savedValue ?? "");
  const draft =
    pending?.key === sourceKey ? pending.draft : isSecretReference(savedValue) ? savedValue : "";
  const secretValid = validity?.key === sourceKey ? validity.valid : true;
  const submission = typeof draft === "string" ? draft.trim() : draft;
  const inputId = `mcp-${serverId}-secret-${environmentId}`;
  const fieldKey: keyof McpMarketplaceCredentials = "postgresDatabaseUrl";

  const save = async (nextValue: SettingsSecretValue) => {
    setSaving(true);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          mcpMarketplaceCredentials: {
            [fieldKey]: nextValue,
          },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setPending(null);
      setValidity(null);
      onSaved();
    }
  };

  const statusNote = (() => {
    if (isSaved) {
      if (discoveryItem?.configStatus === "not_configured" && discoveryItem.detail) {
        return discoveryItem.detail;
      }
      return isSecretReference(savedValue)
        ? gt("Saved secret reference.")
        : gt("Saved on the server.");
    }
    if (discoveryItem?.credentialSource === "environment") {
      return discoveryItem.detail
        ? gt("Using {variable} from the server environment. Save a value here to override it.", {
            variable: discoveryItem.detail,
          })
        : gt("Using a credential from the server environment. Save a value here to override it.");
    }
    return gt("No connection string saved; the server falls back to DATABASE_URL.");
  })();

  const locked = !canUpdateSettings || saving;

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!locked && secretValid && submission !== "") {
          void save(submission);
        }
      }}
    >
      <fieldset disabled={locked} className="contents">
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
          <T>
            A connection string saved here is used before{" "}
            <code className="rounded bg-muted px-1 py-px text-2xs">DATABASE_URL</code>. Access is
            read-only via{" "}
            <code className="rounded bg-muted px-1 py-px text-2xs">@bytebase/dbhub</code>.
          </T>
        </p>

        <div className="grid gap-1.5">
          <Label htmlFor={inputId}>
            <T>Connection string</T>
          </Label>
          <SecretSourceInput
            id={inputId}
            size="sm"
            className="min-w-0 flex-1"
            disabled={locked}
            aria-label={gt("Postgres MCP connection string")}
            placeholder="postgresql://user:pass@localhost:5432/db"
            environmentId={environmentId}
            configured={isSaved && !isSecretReference(savedValue)}
            value={draft}
            sources={secretSources}
            onChange={(event) => setPending({ key: sourceKey, draft: event.target.value })}
            onSecretChange={(secret) => setPending({ key: sourceKey, draft: secret ?? "" })}
            onValidityChange={(valid) => setValidity({ key: sourceKey, valid })}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">{statusNote}</p>
          <div className="flex shrink-0 gap-2">
            {isSaved ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={locked}
                onClick={() => void save("")}
              >
                <T>Remove</T>
              </Button>
            ) : null}
            <Button type="submit" size="xs" disabled={locked || !secretValid || submission === ""}>
              <T>Save</T>
            </Button>
          </div>
        </div>
      </fieldset>
    </form>
  );
}

function McpServerRow({
  environmentId,
  server,
  discoveryItem,
  npxAvailable,
  installHint,
  enabledIds,
  credentials,
  canUpdateSettings,
  onToggle,
  onCredentialSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: McpMarketplaceServer;
  readonly discoveryItem: McpServerDiscoveryItem | undefined;
  readonly npxAvailable: boolean;
  readonly installHint: string | null;
  readonly enabledIds: ReadonlyArray<McpMarketplaceServerId>;
  readonly credentials: McpMarketplaceCredentials | undefined;
  readonly canUpdateSettings: boolean;
  readonly onToggle: (serverId: McpMarketplaceServerId, enabled: boolean) => void;
  readonly onCredentialSaved: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const isEnabled = enabledIds.includes(server.id);
  const configurable = isConfigurableServerId(server.id);
  const runtimeAvailable =
    (server.runtime !== "npx" || npxAvailable) &&
    discoveryItem?.runtimeAvailable !== false &&
    discoveryItem?.configStatus !== "unavailable";
  const dotClassName = mcpServerStatusDot(discoveryItem, isEnabled, runtimeAvailable);
  const description = mcpServerDescription(server, messages);
  const status = mcpServerStatus(server, discoveryItem, isEnabled, messages);
  const showInstallHint =
    server.runtime === "npx" &&
    !npxAvailable &&
    installHint !== null &&
    installHint.trim().length > 0 &&
    !(status?.includes(installHint) ?? false);

  const [isExpanded, setIsExpanded] = useState(false);
  const searchTargetId = useSettingsSearchTargetId();
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(null);
  const rowSearchTargetId = configurable ? mcpServerSettingsSearchId(server.id) : undefined;
  const targetsThisRow = rowSearchTargetId !== undefined && searchTargetId === rowSearchTargetId;
  if (targetsThisRow && !isExpanded && seenSearchTargetId !== searchTargetId) {
    setIsExpanded(true);
  }
  if (seenSearchTargetId !== searchTargetId) setSeenSearchTargetId(searchTargetId);

  const badge = !runtimeAvailable ? (
    <Badge variant="warning" size="sm">
      <T>Unavailable</T>
    </Badge>
  ) : discoveryItem?.configStatus === "not_configured" ? (
    <Badge variant={isEnabled ? "warning" : "secondary"} size="sm">
      <T>Not configured</T>
    </Badge>
  ) : null;

  const handleCheckedChange = (checked: boolean) => {
    const nextEnabled = Boolean(checked);
    if (nextEnabled && configurable && discoveryItem?.configStatus === "not_configured") {
      setIsExpanded(true);
    }
    onToggle(server.id, nextEnabled);
  };

  return (
    <div className="first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20">
      <div className="px-3 py-3 sm:px-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <McpServerMark serverId={server.id} dotClassName={dotClassName} />
              <span className="truncate text-sm font-medium text-foreground">{server.name}</span>
              {badge}
            </div>
            <div className="space-y-0.5">
              <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
                {description}
              </p>
              {status !== null || showInstallHint ? (
                <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-2xs leading-normal text-muted-foreground/75">
                  {status !== null ? <span>{status}</span> : null}
                  {showInstallHint ? <span>{installHint}</span> : null}
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {configurable ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                onClick={() => setIsExpanded((open) => !open)}
                aria-expanded={isExpanded}
                aria-label={gt("Toggle {label} details", { label: server.name })}
              >
                <ChevronDownIcon
                  className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
                />
              </Button>
            ) : null}
            <Switch
              checked={isEnabled}
              disabled={!canUpdateSettings}
              onCheckedChange={handleCheckedChange}
              aria-label={gt("Enable {server} MCP server", { server: server.name })}
            />
          </div>
        </div>
      </div>

      {configurable ? (
        <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
          <CollapsibleContent>
            <div className="px-3 pb-4 pt-1 sm:px-4">
              <SettingsSearchTarget id={rowSearchTargetId}>
                <McpServerCredentialForm
                  key={`${server.id}-${environmentId}`}
                  environmentId={environmentId}
                  serverId={server.id}
                  savedValue={credentials?.postgresDatabaseUrl}
                  discoveryItem={discoveryItem}
                  canUpdateSettings={canUpdateSettings}
                  onSaved={onCredentialSaved}
                />
              </SettingsSearchTarget>
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}

/** Curated stdio MCP servers managed per server environment. */
export function McpServersSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const searchableSetting = useSearchableSetting();
  const title = gt("MCP servers");
  const discovery = useEnvironmentQuery(
    mcpServersEnvironment.discovery({ environmentId, input: {} }),
    messages,
  );
  const rawEnabledIds = useEnvironmentSettings(
    environmentId,
    (settings) => settings.enabledMcpMarketplaceIds,
  );
  const credentials = useEnvironmentSettings(
    environmentId,
    (settings) => settings.mcpMarketplaceCredentials,
  );
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save MCP servers",
  });

  const rawServerEnabledIds = rawEnabledIds ?? [];
  const serverEnabledIds = normalizeEnabledMcpMarketplaceIds(rawServerEnabledIds);
  const [pendingState, setPendingState] = useState<PendingToggleState>(() => ({
    environmentId,
    mutationSeq: 0,
    overrides: {},
  }));
  const activeOverrides =
    pendingState.environmentId === environmentId ? pendingState.overrides : {};

  if (pendingState.environmentId !== environmentId) {
    setPendingState({
      environmentId,
      mutationSeq: pendingState.mutationSeq,
      overrides: {},
    });
  } else {
    const hasSettledSyncedOverride = MCP_MARKETPLACE_SERVERS.some((server) => {
      const entry = activeOverrides[server.id];
      return (
        entry !== undefined &&
        entry.settled &&
        serverEnabledIds.includes(server.id) === entry.enabled
      );
    });
    if (hasSettledSyncedOverride) {
      const nextOverrides: PendingToggleOverrides = { ...activeOverrides };
      for (const server of MCP_MARKETPLACE_SERVERS) {
        const entry = nextOverrides[server.id];
        if (
          entry !== undefined &&
          entry.settled &&
          serverEnabledIds.includes(server.id) === entry.enabled
        ) {
          delete nextOverrides[server.id];
        }
      }
      setPendingState({
        environmentId,
        mutationSeq: pendingState.mutationSeq,
        overrides: nextOverrides,
      });
    }
  }

  const effectiveEnabledIds = MCP_MARKETPLACE_SERVERS.reduce<readonly string[]>((ids, server) => {
    const override = activeOverrides[server.id];
    return override === undefined
      ? ids
      : toggleMcpMarketplaceServer(ids, server.id, override.enabled);
  }, rawServerEnabledIds);
  const enabledIds = normalizeEnabledMcpMarketplaceIds(effectiveEnabledIds);
  const toggleRef = useRef<{
    environmentId: EnvironmentId;
    effectiveIds: ReadonlyArray<string>;
    seqByServer: Partial<Record<McpMarketplaceServerId, number>>;
    mutationSeq: number;
  }>({
    environmentId,
    effectiveIds: effectiveEnabledIds,
    seqByServer: {},
    mutationSeq: 0,
  });

  const discoveryById = new Map(
    (discovery.data?.servers ?? []).map((item) => [item.id, item] as const),
  );
  const npxAvailable = discovery.data?.npxAvailable ?? true;
  const installHint = discovery.data?.installHint ?? null;

  const handleToggle = (serverId: McpMarketplaceServerId, nextEnabled: boolean) => {
    const tracker =
      toggleRef.current.environmentId === environmentId
        ? toggleRef.current
        : {
            environmentId,
            effectiveIds: rawServerEnabledIds,
            seqByServer: {},
            mutationSeq: pendingState.mutationSeq,
          };

    const baseIds =
      tracker.mutationSeq > pendingState.mutationSeq ? tracker.effectiveIds : effectiveEnabledIds;
    const seq = (tracker.seqByServer[serverId] ?? 0) + 1;
    const nextIds = toggleMcpMarketplaceServer(baseIds, serverId, nextEnabled);
    const mutationSeq = tracker.mutationSeq + 1;

    toggleRef.current = {
      environmentId,
      effectiveIds: nextIds,
      seqByServer: { ...tracker.seqByServer, [serverId]: seq },
      mutationSeq,
    };

    setPendingState((previous) => ({
      environmentId,
      mutationSeq,
      overrides: {
        ...(previous.environmentId === environmentId ? previous.overrides : {}),
        [serverId]: { enabled: nextEnabled, seq, settled: false },
      },
    }));

    void (async () => {
      let succeeded = false;
      let persistedEnabledIds: ReadonlyArray<string> | undefined;
      try {
        const result = await updateSettings({
          environmentId,
          input: {
            patch: {
              enabledMcpMarketplaceIds: nextIds,
            },
          },
        });
        if (result._tag === "Success") {
          succeeded = true;
          const savedIds = result.value?.enabledMcpMarketplaceIds;
          if (Array.isArray(savedIds)) {
            persistedEnabledIds = savedIds;
          }
        }
      } catch {
        succeeded = false;
      }

      if (
        toggleRef.current.environmentId !== environmentId ||
        toggleRef.current.seqByServer[serverId] !== seq
      ) {
        return;
      }

      const persistedEnabled =
        succeeded && persistedEnabledIds !== undefined
          ? persistedEnabledIds.includes(serverId)
          : undefined;
      if (!succeeded || (persistedEnabled !== undefined && persistedEnabled !== nextEnabled)) {
        const serverEnabled = serverEnabledIds.includes(serverId);
        const reconciledEnabled = persistedEnabled ?? serverEnabled;
        const reconciledMutationSeq = toggleRef.current.mutationSeq + 1;
        toggleRef.current = {
          ...toggleRef.current,
          effectiveIds: toggleMcpMarketplaceServer(
            toggleRef.current.effectiveIds,
            serverId,
            reconciledEnabled,
          ),
          mutationSeq: reconciledMutationSeq,
        };
        setPendingState((previous) => {
          if (previous.environmentId !== environmentId) return previous;
          if (previous.overrides[serverId]?.seq !== seq) return previous;
          const nextOverrides: PendingToggleOverrides = { ...previous.overrides };
          if (reconciledEnabled === serverEnabled) {
            delete nextOverrides[serverId];
          } else {
            nextOverrides[serverId] = { enabled: reconciledEnabled, seq, settled: true };
          }
          return {
            environmentId,
            mutationSeq: reconciledMutationSeq,
            overrides: nextOverrides,
          };
        });
        return;
      }

      setPendingState((previous) => {
        if (previous.environmentId !== environmentId) return previous;
        const current = previous.overrides[serverId];
        if (current?.seq !== seq) return previous;
        return {
          ...previous,
          overrides: {
            ...previous.overrides,
            [serverId]: { ...current, settled: true },
          },
        };
      });
    })();
  };

  const handleCredentialSaved = () => {
    mcpServersEnvironment.refresh(registry, environmentId);
  };

  if (discovery.data === null && discovery.isPending) {
    return (
      <SettingsSection id={searchableSetting("mcp-servers").id} title={title}>
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-8 w-full" />
        </div>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection id={searchableSetting("mcp-servers").id} title={title}>
      {discovery.data === null && discovery.error !== null ? (
        <SettingsRow
          title={gt("Could not inspect MCP servers")}
          description={discovery.error}
          control={
            <Button size="xs" variant="outline" onClick={discovery.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      ) : null}
      {MCP_MARKETPLACE_SERVERS.map((server) => (
        <McpServerRow
          key={`${server.id}-${environmentId}`}
          environmentId={environmentId}
          server={server}
          discoveryItem={discoveryById.get(server.id)}
          npxAvailable={npxAvailable}
          installHint={installHint}
          enabledIds={enabledIds}
          credentials={credentials}
          canUpdateSettings={canUpdateSettings}
          onToggle={handleToggle}
          onCredentialSaved={handleCredentialSaved}
        />
      ))}
    </SettingsSection>
  );
}
