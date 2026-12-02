export function resolveEgressUpdateFeedUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env.EGRESS_CODE_UPDATE_FEED_URL?.trim() || undefined;
}

export const EGRESS_CODE_UPDATE_FEED_URL: string | undefined = resolveEgressUpdateFeedUrl();
