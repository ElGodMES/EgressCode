import { describe, expect, it } from "vite-plus/test";

import {
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

const usage = THREAD_DETAILS_ITEMS.find((item) => item.id === "usage")!;
const servers = THREAD_DETAILS_ITEMS.find((item) => item.id === "servers")!;

describe("thread details items", () => {
  it.each([
    { legacy: false, items: {}, usage: false, context: false },
    { legacy: true, items: {}, usage: true, context: true },
    { legacy: true, items: { usage: false }, usage: false, context: true },
    { legacy: false, items: { usage: true, retired: false }, usage: true, context: false },
  ])("resolves Usage and Context from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility.servers).toBe(true);
  });

  it("stores only choices that differ from the default", () => {
    const legacyOn = { threadDetailsItems: {}, threadDetailsUsageEnabled: true };
    expect(setThreadDetailsItem(legacyOn, usage, false)).toEqual({ usage: false });
    expect(setThreadDetailsItem(legacyOn, usage, true)).toEqual({});

    const hidden = { threadDetailsItems: { servers: false }, threadDetailsUsageEnabled: false };
    expect(setThreadDetailsItem(hidden, servers, true)).toEqual({});
  });
});

it("uses the team-thread default without losing an explicit hide", () => {
  const settings = { threadDetailsItems: {}, threadDetailsUsageEnabled: false };
  expect(resolveThreadDetailsVisibility(settings).agentTeam).toBe(false);
  expect(resolveThreadDetailsVisibility(settings, true).agentTeam).toBe(true);
  const item = THREAD_DETAILS_ITEMS.find((candidate) => candidate.id === "agentTeam")!;
  const threadDetailsItems = setThreadDetailsItem(settings, item, false);
  expect(resolveThreadDetailsVisibility({ ...settings, threadDetailsItems }, true).agentTeam).toBe(
    false,
  );
});

it("remembers an explicit hide from Preferences and offers reset", () => {
  const defaults = { threadDetailsItems: {}, threadDetailsUsageEnabled: false };
  const item = THREAD_DETAILS_ITEMS.find((candidate) => candidate.id === "agentTeam")!;
  const enabled = { ...defaults, threadDetailsItems: setThreadDetailsItem(defaults, item, true) };
  const hidden = { ...defaults, threadDetailsItems: setThreadDetailsItem(enabled, item, false) };
  expect(resolveThreadDetailsVisibility(hidden, true).agentTeam).toBe(false);
  expect(isDefaultThreadDetailsVisibility(hidden)).toBe(false);
  expect(isDefaultThreadDetailsVisibility(defaults)).toBe(true);
});
