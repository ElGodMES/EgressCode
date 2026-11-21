import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_EGRESS_CODE_UPDATE_FEED_URL,
  resolveEgressUpdateFeedUrl,
} from "./egressUpdateFeed.ts";

describe("resolveEgressUpdateFeedUrl", () => {
  it("falls back to the default LAN feed URL when unset or whitespace-only", () => {
    expect(resolveEgressUpdateFeedUrl({})).toBe(DEFAULT_EGRESS_CODE_UPDATE_FEED_URL);
    expect(resolveEgressUpdateFeedUrl({ EGRESS_CODE_UPDATE_FEED_URL: "" })).toBe(
      DEFAULT_EGRESS_CODE_UPDATE_FEED_URL,
    );
    expect(resolveEgressUpdateFeedUrl({ EGRESS_CODE_UPDATE_FEED_URL: "   \t\n " })).toBe(
      DEFAULT_EGRESS_CODE_UPDATE_FEED_URL,
    );
  });

  it("uses a trimmed custom EGRESS_CODE_UPDATE_FEED_URL when configured", () => {
    expect(
      resolveEgressUpdateFeedUrl({
        EGRESS_CODE_UPDATE_FEED_URL: "  https://updates.example.com/egresscode/  ",
      }),
    ).toBe("https://updates.example.com/egresscode/");
  });
});
