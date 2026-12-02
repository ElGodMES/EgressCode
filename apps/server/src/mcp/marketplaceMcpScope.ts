import type { ThreadId } from "@egresscode/contracts";

export interface ThreadMarketplaceScope {
  readonly role?: string | undefined;
  readonly subagent?: boolean | undefined;
  readonly allowedMarketplaceIds?: ReadonlyArray<string> | undefined;
}

const MAX_ENTRIES = 512;
const threadMarketplaceScopes = new Map<ThreadId, ThreadMarketplaceScope>();

export function recordThreadMarketplaceScope(
  threadId: ThreadId,
  scope: ThreadMarketplaceScope,
): void {
  threadMarketplaceScopes.delete(threadId);
  threadMarketplaceScopes.set(threadId, scope);
  while (threadMarketplaceScopes.size > MAX_ENTRIES) {
    const oldest = threadMarketplaceScopes.keys().next().value;
    if (oldest === undefined) break;
    threadMarketplaceScopes.delete(oldest);
  }
}

export function readThreadMarketplaceScope(threadId: ThreadId): ThreadMarketplaceScope | undefined {
  const scope = threadMarketplaceScopes.get(threadId);
  if (scope === undefined) return undefined;
  threadMarketplaceScopes.delete(threadId);
  threadMarketplaceScopes.set(threadId, scope);
  return scope;
}

export function clearThreadMarketplaceScope(threadId: ThreadId): void {
  threadMarketplaceScopes.delete(threadId);
}
