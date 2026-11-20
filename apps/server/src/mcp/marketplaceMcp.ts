import { marketplaceStdioServers } from "@egresscode/shared/mcpMarketplace";
import * as MarketplaceMcp from "@egresscode/provider-core/server/MarketplaceMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";

export const layer = Layer.effect(
  MarketplaceMcp.MarketplaceMcp,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    return MarketplaceMcp.MarketplaceMcp.of({
      servers: Effect.fn("MarketplaceMcp.MarketplaceMcp.servers")(function* (input) {
        const value = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (value === null) return [];
        return marketplaceStdioServers({
          enabledIds: value.enabledMcpMarketplaceIds,
          cwd: input.cwd,
          env: input.env,
        });
      }),
    });
  }),
);
