import { describe, expect, it } from "vite-plus/test";

import { resolveEgressUpdateFeedUrl } from "./egressUpdateFeed.ts";

describe("resolveEgressUpdateFeedUrl", () => {
  it("returns undefined when unset or whitespace-only", () => {
    expect(resolveEgressUpdateFeedUrl({})).toBeUndefined();
    expect(resolveEgressUpdateFeedUrl({ EGRESS_CODE_UPDATE_FEED_URL: "" })).toBeUndefined();
    expect(resolveEgressUpdateFeedUrl({ EGRESS_CODE_UPDATE_FEED_URL: "   \t\n " })).toBeUndefined();
  });

  it("uses a trimmed custom EGRESS_CODE_UPDATE_FEED_URL when configured", () => {
    expect(
      resolveEgressUpdateFeedUrl({
        EGRESS_CODE_UPDATE_FEED_URL: "  https://updates.example.com/egresscode/  ",
      }),
    ).toBe("https://updates.example.com/egresscode/");
  });
});
