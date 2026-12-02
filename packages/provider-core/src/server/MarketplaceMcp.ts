import type { ThreadId } from "@egresscode/contracts";
import type { MarketplaceStdioServer } from "@egresscode/shared/mcpMarketplace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { McpProviderSessionConfig } from "./mcpSession.ts";

export interface MarketplaceMcpReadInput {
  readonly cwd: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly threadId?: ThreadId | null | undefined;
  readonly role?: string | undefined;
  readonly subagent?: boolean | undefined;
  readonly allowedMarketplaceIds?: ReadonlyArray<string> | undefined;
  readonly browserToolsAvailable?: boolean | undefined;
  readonly deviceToolsAvailable?: boolean | undefined;
}

export function marketplaceMcpReadInput(input: {
  readonly cwd: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly threadId?: ThreadId | null | undefined;
  readonly mcpSession?: McpProviderSessionConfig | undefined;
  readonly role?: string | undefined;
  readonly subagent?: boolean | undefined;
  readonly allowedMarketplaceIds?: ReadonlyArray<string> | undefined;
  readonly browserToolsAvailable?: boolean | undefined;
  readonly deviceToolsAvailable?: boolean | undefined;
}): MarketplaceMcpReadInput {
  const threadId = input.threadId !== undefined ? input.threadId : input.mcpSession?.threadId;
  const role = input.role ?? input.mcpSession?.delegatedRole;
  const subagent = input.subagent ?? input.mcpSession?.subagent;
  const allowedMarketplaceIds =
    input.allowedMarketplaceIds ?? input.mcpSession?.allowedMarketplaceIds;
  const browserToolsAvailable =
    input.browserToolsAvailable ?? input.mcpSession?.browserToolsAvailable;
  const deviceToolsAvailable =
    input.deviceToolsAvailable ?? input.mcpSession?.capabilities?.has("device");
  return {
    cwd: input.cwd,
    env: input.env,
    ...(threadId !== undefined ? { threadId } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(subagent !== undefined ? { subagent } : {}),
    ...(allowedMarketplaceIds !== undefined ? { allowedMarketplaceIds } : {}),
    ...(browserToolsAvailable !== undefined ? { browserToolsAvailable } : {}),
    ...(deviceToolsAvailable !== undefined ? { deviceToolsAvailable } : {}),
  };
}

export class MarketplaceMcp extends Context.Service<
  MarketplaceMcp,
  {
    readonly servers: (
      input: MarketplaceMcpReadInput,
    ) => Effect.Effect<ReadonlyArray<MarketplaceStdioServer>>;
  }
>()("@egresscode/provider-core/server/MarketplaceMcp") {}

export const readMarketplaceStdioServers = Effect.fn("MarketplaceMcp.read")(function* (
  input: MarketplaceMcpReadInput,
) {
  const marketplace = yield* Effect.serviceOption(MarketplaceMcp);
  if (Option.isNone(marketplace)) return [];
  return yield* marketplace.value.servers(input);
});
