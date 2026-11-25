/** Generic electron-updater feed served by RustWeb on the LAN unless overridden via env. */
export const DEFAULT_EGRESS_CODE_UPDATE_FEED_URL = "https://10.0.5.199:3443/egresscode-updates/";

export function resolveEgressUpdateFeedUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.EGRESS_CODE_UPDATE_FEED_URL?.trim() || DEFAULT_EGRESS_CODE_UPDATE_FEED_URL;
}

export const EGRESS_CODE_UPDATE_FEED_URL = resolveEgressUpdateFeedUrl();
