import { createFileRoute, useLocation } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@egresscode/contracts";
import { useState } from "react";
import { useGT } from "gt-react";

import { isSecretsFeatureEnabled } from "../env";
import {
  BrowserSettingsPanel,
  DevicesSettingsPanel,
} from "../components/settings/IntegrationsSettings";
import { SimlockHostsRow } from "../components/settings/LabsSettingsPanel";
import { McpServersSettings } from "../components/settings/McpServersSettings";
import { SecretsSettingsPanel } from "../components/settings/SecretsSettings";
import { SettingsScopeNotice } from "../components/settings/SettingsScopeNotice";
import { SettingsDisclosure } from "../components/settings/SettingsDisclosure";
import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  const hash = useLocation({ select: (location) => location.hash });
  const targetsDeviceTesting = (id: string) =>
    /^(devices|device-testing|device-sources|device-hub|agent-device-access|simlock-hosts)$/.test(
      id,
    );
  const deviceTarget = targetsDeviceTesting(hash);
  const [deviceRequested, setDeviceRequested] = useState(deviceTarget);
  if (deviceTarget && !deviceRequested) setDeviceRequested(true);
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to set up its providers.", { label: scope.label })
          : gt("Connect an environment to set up its providers.")}
      </p>
    );
  }
  const settings = environment.serverConfig?.settings;
  return (
    <SettingsPageContainer>
      <ProviderSettingsPanel
        environmentId={environment.environmentId}
        {...(target.instanceId ? { instanceId: target.instanceId } : {})}
        projectIds={
          scope.kind === "project" || scope.kind === "checkout"
            ? scope.members
                .filter((member) => member.environmentId === environment.environmentId)
                .map((member) => member.id)
            : []
        }
        scoped
      />
      {scope.kind === "project" || scope.kind === "checkout" ? (
        <SettingsSection id="mcp-servers" title={gt("MCP servers")}>
          <SettingsScopeNotice inline target="environment">
            {gt("Select an environment to manage its MCP servers.")}
          </SettingsScopeNotice>
        </SettingsSection>
      ) : (
        <McpServersSettings
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      )}
      <BrowserSettingsPanel />
      {isSecretsFeatureEnabled ? (
        <SettingsDisclosure id="secrets" title={gt("Secrets")}>
          <SecretsSettingsPanel />
        </SettingsDisclosure>
      ) : null}
      {settings?.enableDeviceSupport ||
      settings?.enableAgentDeviceAccess ||
      settings?.simlockDeviceHostsEnabled ||
      (settings?.deviceHosts.length ?? 0) > 0 ||
      (settings?.simlockDeviceHosts.length ?? 0) > 0 ||
      deviceRequested ? (
        <SettingsDisclosure
          id="device-testing"
          title={gt("Device testing")}
          matchesTarget={targetsDeviceTesting}
        >
          <DevicesSettingsPanel />
          <SettingsSection title={gt("Device hosts")}>
            <SimlockHostsRow />
          </SettingsSection>
        </SettingsDisclosure>
      ) : null}
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
    ...(typeof raw.instanceId === "string" && raw.instanceId.trim()
      ? { instanceId: ProviderInstanceId.make(raw.instanceId) }
      : {}),
  }),
  component: SettingsProvidersRoute,
});
