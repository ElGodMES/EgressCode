import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const McpMarketplaceServerId = Schema.Literals([
  "filesystem",
  "memory",
  "postgres",
  "ponytail",
  "superpowers",
  "playwright",
  "deepwiki",
]);
export type McpMarketplaceServerId = typeof McpMarketplaceServerId.Type;

const McpMarketplaceCredential = Schema.optionalKey(SettingsSecretValue).pipe(
  Schema.annotateKey({ settingsSecret: true, settingsSecretReference: true }),
);

/**
 * Per-server credentials for curated stdio MCP servers. Kept in the secret store and redacted for
 * clients, or stored as a secret provider reference.
 */
export const McpMarketplaceCredentials = Schema.Struct({
  postgresDatabaseUrl: McpMarketplaceCredential,
});
export type McpMarketplaceCredentials = typeof McpMarketplaceCredentials.Type;

export const McpServerConfigStatus = Schema.Literals(["ready", "not_configured", "unavailable"]);
export type McpServerConfigStatus = typeof McpServerConfigStatus.Type;

export const McpServerCredentialSource = Schema.Literals(["settings", "environment", "none"]);
export type McpServerCredentialSource = typeof McpServerCredentialSource.Type;

export const McpServerDiscoveryItem = Schema.Struct({
  id: McpMarketplaceServerId,
  runtimeAvailable: Schema.Boolean,
  configStatus: McpServerConfigStatus,
  credentialSource: McpServerCredentialSource,
  /** Optional non-secret diagnostic detail (never carries a secret value). */
  detail: Schema.optionalKey(TrimmedNonEmptyString),
});
export type McpServerDiscoveryItem = typeof McpServerDiscoveryItem.Type;

export const McpServersDiscoveryResult = Schema.Struct({
  npxAvailable: Schema.Boolean,
  installHint: Schema.String,
  servers: Schema.Array(McpServerDiscoveryItem),
});
export type McpServersDiscoveryResult = typeof McpServersDiscoveryResult.Type;
