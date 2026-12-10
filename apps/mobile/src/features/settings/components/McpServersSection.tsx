import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  mcpServerDescription,
  mcpServerStatus,
} from "@egresscode/client-runtime/state/mcp-servers";
import { squashAtomCommandFailure } from "@egresscode/client-runtime/state/runtime";
import {
  isSecretReference,
  type EnvironmentId,
  type McpMarketplaceCredentials,
  type McpMarketplaceServerId,
  type McpServerDiscoveryItem,
  type McpServersDiscoveryResult,
  type SettingsSecretValue,
} from "@egresscode/contracts";
import {
  MCP_MARKETPLACE_SERVERS,
  normalizeEnabledMcpMarketplaceIds,
  toggleMcpMarketplaceServer,
  type McpMarketplaceServer,
} from "@egresscode/shared/mcpMarketplace";
import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useContext, useRef, useState } from "react";
import { Platform, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { m, type MessageResolver } from "../../../i18n/messages";
import { mcpServersEnvironment } from "../../../state/mcpServers";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsProviderRow } from "./SettingsProviderRow";
import { SettingsSection } from "./SettingsSection";

export type ConfigurableMcpServerId = "postgres";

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

const ICON_SIZE = Platform.OS === "android" ? 20 : 18;

const SERVER_SYMBOLS: Readonly<Record<McpMarketplaceServerId, AppSymbolName>> = {
  postgres: "internaldrive",
  deepwiki: "globe",
  blender: "cube",
};

const saveFailure = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : m(msg("The settings could not be saved."));
};

const hasSecretValue = (value: SettingsSecretValue | undefined): boolean =>
  typeof value === "string" ? value.length > 0 : value !== undefined;

export function isConfigurableMcpServerId(
  id: McpMarketplaceServerId,
): id is ConfigurableMcpServerId {
  return id === "postgres";
}

export function mcpServerReady(
  discoveryItem: McpServerDiscoveryItem | undefined,
  isEnabled: boolean,
  npxAvailable = true,
): boolean {
  return (
    isEnabled &&
    npxAvailable &&
    discoveryItem?.runtimeAvailable === true &&
    discoveryItem?.configStatus === "ready"
  );
}

/** Row status reflecting host runtime availability, credential readiness, and install hints. */
export function mcpServerRowStatus(
  server: Pick<McpMarketplaceServer, "id" | "runtime">,
  discoveryItem: McpServerDiscoveryItem | undefined,
  discovery: Pick<McpServersDiscoveryResult, "npxAvailable" | "installHint"> | null,
  isEnabled: boolean,
  resolve: MessageResolver = m,
): string | null {
  const status = mcpServerStatus(server, discoveryItem, isEnabled, resolve);
  const installHint = discovery?.installHint?.trim();
  if (
    server.runtime === "npx" &&
    discovery !== null &&
    !discovery.npxAvailable &&
    installHint &&
    !(status?.includes(installHint) ?? false)
  ) {
    return status === null ? installHint : `${status} ${installHint}`;
  }
  return status;
}

function McpServerIcon(props: { readonly serverId: McpMarketplaceServerId }) {
  return (
    <SymbolView
      name={SERVER_SYMBOLS[props.serverId]}
      size={ICON_SIZE}
      tintColorClassName="accent-icon"
    />
  );
}

/** Curated stdio MCP servers managed per selected environment. */
export function McpServersSection(props: {
  readonly environments: readonly SettingsTarget[];
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
}) {
  const gt = useGT();
  return (
    <>
      {props.environments.map((environment) => (
        <EnvironmentMcpServers
          key={environment.environmentId}
          environment={environment}
          title={
            props.environments.length > 1
              ? gt("MCP servers · {environment}", { environment: environment.label })
              : gt("MCP servers")
          }
          disabled={!props.canWrite(environment.environmentId)}
        />
      ))}
    </>
  );
}

function EnvironmentMcpServers(props: {
  readonly environment: SettingsTarget;
  readonly title: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environment } = props;
  const { environmentId } = environment;
  const discovery = useEnvironmentQuery(
    mcpServersEnvironment.discovery({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save MCP servers",
  });
  const navigation = useNavigation();
  const disabled = props.disabled || !canUpdate;

  const rawServerEnabledIds = environment.serverConfig.settings.enabledMcpMarketplaceIds ?? [];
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

  const hasDiscoveryError = discovery.data === null && Boolean(discovery.error);
  const npxAvailable = discovery.data?.npxAvailable ?? true;
  const discoveryById = new Map(
    (discovery.data?.servers ?? []).map((item) => [item.id, item] as const),
  );

  return (
    <SettingsSection
      title={props.title}
      footer={
        hasDiscoveryError
          ? (discovery.error ?? undefined)
          : gt("Enabled stdio servers start with agent sessions.")
      }
    >
      {MCP_MARKETPLACE_SERVERS.map((server, index) => {
        const discoveryItem = discoveryById.get(server.id);
        const isEnabled = enabledIds.includes(server.id);
        const configurableServerId = isConfigurableMcpServerId(server.id) ? server.id : null;
        return (
          <SettingsProviderRow
            key={server.id}
            icon={<McpServerIcon serverId={server.id} />}
            label={server.name}
            description={mcpServerDescription(server, messages)}
            status={mcpServerRowStatus(server, discoveryItem, discovery.data, isEnabled, messages)}
            ready={mcpServerReady(
              discoveryItem,
              isEnabled,
              server.runtime !== "npx" || npxAvailable,
            )}
            separated={index > 0}
            {...(configurableServerId !== null
              ? {
                  onPress: () =>
                    navigation.navigate("SettingsMcpServer", {
                      environmentId,
                      serverId: configurableServerId,
                    }),
                }
              : {})}
            toggle={{
              accessibilityLabel: gt("Enable {server} MCP server", { server: server.name }),
              value: isEnabled,
              disabled,
              onValueChange: (value) => handleToggle(server.id, value),
            }}
          />
        );
      })}
      {hasDiscoveryError ? (
        <View className="border-t border-border-subtle p-4">
          <Button label={gt("Scan again")} tone="secondary" onPress={discovery.refresh} />
        </View>
      ) : null}
    </SettingsSection>
  );
}

/** Credential editor for a configurable MCP server (`postgres`). */
export function McpServerCredentialForm(props: {
  readonly environment: SettingsTarget;
  readonly serverId: ConfigurableMcpServerId;
  readonly discoveryItem: McpServerDiscoveryItem | undefined;
  readonly disabled: boolean;
  readonly onSaved?: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { discoveryItem } = props;
  const { environmentId } = props.environment;
  const fieldKey: keyof McpMarketplaceCredentials = "postgresDatabaseUrl";
  const savedValue = props.environment.serverConfig.settings.mcpMarketplaceCredentials?.[fieldKey];
  const isSaved = hasSecretValue(savedValue);
  const isExternalReference = isSecretReference(savedValue);

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save Postgres MCP connection string",
  });
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const save = async (nextValue: string) => {
    setSaving(true);
    setFailure(null);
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
    if (result._tag !== "Success") {
      setFailure(saveFailure(result));
      return;
    }
    setDraft("");
    mcpServersEnvironment.refresh(registry, environmentId);
    props.onSaved?.();
  };

  const statusNote = (() => {
    if (isSaved) {
      if (discoveryItem?.configStatus === "not_configured" && discoveryItem.detail) {
        return discoveryItem.detail;
      }
      return isExternalReference
        ? gt(
            "Saved as an external secret reference. Enter a new value to replace it, or remove it.",
          )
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

  const placeholder = isSaved
    ? isExternalReference
      ? gt("Saved secret reference. Enter a new value to replace it")
      : gt("Saved. Enter a new value to replace it")
    : "postgresql://user:pass@localhost:5432/dbname";

  const locked = props.disabled || saving;

  return (
    <View className="gap-3 p-4">
      <Text className="text-xs leading-relaxed text-foreground-muted">
        {gt(
          "A connection string saved here is used before {envVar}. Access is read-only via {pkg}.",
          {
            envVar: "DATABASE_URL",
            pkg: "@bytebase/dbhub",
          },
        )}
      </Text>
      <SecretTextInput
        accessibilityLabel={gt("Postgres connection string")}
        placeholder={placeholder}
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={(value) => {
          if (!locked && value.trim()) void save(value.trim());
        }}
        editable={!locked}
      />
      <Text className="text-xs text-foreground-muted">{statusNote}</Text>
      {failure ? (
        <Text selectable className="text-xs text-danger-foreground">
          {failure}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        {isSaved ? (
          <Button
            label={gt("Remove", { $context: "verb, removes a saved credential" })}
            tone="secondary"
            size="compact"
            disabled={locked}
            onPress={() => void save("")}
          />
        ) : null}
        <Button
          label={gt("Save")}
          tone="primary"
          size="compact"
          loading={saving}
          disabled={locked || !draft.trim()}
          onPress={() => void save(draft.trim())}
        />
      </View>
    </View>
  );
}
