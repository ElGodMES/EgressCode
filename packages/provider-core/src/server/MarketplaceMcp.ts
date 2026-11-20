import type { MarketplaceStdioServer } from "@egresscode/shared/mcpMarketplace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export interface MarketplaceMcpReadInput {
  readonly cwd: string | null;
  readonly env: NodeJS.ProcessEnv;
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
