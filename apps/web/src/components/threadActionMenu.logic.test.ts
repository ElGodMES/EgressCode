import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
  });

  it.each([false, true])("shows export for read-only viewers (exporting: %s)", (isExporting) => {
    const items = buildThreadActionMenuItems({ ...baseState, canOperate: false, isExporting });
    const copyIndex = items.findIndex((item) => item.id === "copy");
    expect(items.slice(copyIndex, copyIndex + 3).map((item) => item.id)).toEqual([
      "copy",
      "export",
      "project-settings",
    ]);
    expect(items[copyIndex + 1]).toMatchObject({
      label: isExporting ? "Exporting…" : "Export conversation",
      icon: "download",
      disabled: isExporting,
      children: [
        { id: "export-markdown", icon: "file-text", disabled: isExporting },
        { id: "export-json", icon: "braces", disabled: isExporting },
        { id: "copy-markdown", icon: "copy", disabled: isExporting, separatorBefore: true },
      ],
    });
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });

  it("exposes open-in-new-window only when supported and keeps it available to read-only viewers", () => {
    const hidden = buildThreadActionMenuItems(baseState);
    expect(hidden.some((item) => item.id === "open-in-new-window")).toBe(false);

    const visible = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      canOpenInNewWindow: true,
    });
    const entry = visible.find((item) => item.id === "open-in-new-window");
    expect(entry).toEqual({
      id: "open-in-new-window",
      label: "Open in new window",
    });
  });
});
