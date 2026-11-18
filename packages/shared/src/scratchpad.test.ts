import { describe, expect, it } from "vite-plus/test";

import {
  appendScratchpadNote,
  parseScratchpad,
  serializeScratchpad,
  updateChecklistItem,
} from "./scratchpad.ts";

describe("scratchpad", () => {
  it("round-trips checklist items with owners and notes while enforcing a single in-progress item", () => {
    const serialized = serializeScratchpad({
      checklist: [
        { text: "Inspect workspace", status: "completed", owner: "Planner" },
        { text: "Implement endpoints", status: "in_progress", owner: "Coder" },
        { text: "Style details card", status: "in_progress", owner: "Designer" },
        { text: "Verify edge cases", status: "pending", owner: "Reviewer" },
      ],
      notes: "### [Planner] Findings\nRoot is C:\\EgressHS.",
    });

    const parsed = parseScratchpad(serialized);
    expect(parsed.checklist).toEqual([
      { id: "1", text: "Inspect workspace", status: "completed", owner: "Planner" },
      { id: "2", text: "Implement endpoints", status: "pending", owner: "Coder" },
      { id: "3", text: "Style details card", status: "in_progress", owner: "Designer" },
      { id: "4", text: "Verify edge cases", status: "pending", owner: "Reviewer" },
    ]);
    expect(parsed.notes).toBe("### [Planner] Findings\nRoot is C:\\EgressHS.");
  });

  it("appends notes without overwriting existing notes or checklist items", () => {
    const first = appendScratchpadNote("", {
      author: "Planner",
      heading: "Plan",
      note: "1. Update tools\n2. Verify tests",
    });
    const withChecklist = serializeScratchpad({
      checklist: [{ text: "Update tools", status: "in_progress", owner: "Coder" }],
      notes: first.notes,
    });
    const second = appendScratchpadNote(withChecklist, {
      author: "Coder",
      note: "Implemented tool handlers.",
    });

    expect(second.checklist).toEqual([
      { id: "1", text: "Update tools", status: "in_progress", owner: "Coder" },
    ]);
    expect(second.notes).toContain("### [Planner] Plan\n1. Update tools\n2. Verify tests");
    expect(second.notes).toContain("### [Coder]\nImplemented tool handlers.");
  });

  it("updates checklist items by id or text and switches the active in-progress item", () => {
    const initial = parseScratchpad(
      serializeScratchpad({
        checklist: [
          { text: "Step one", status: "in_progress", owner: "Coder" },
          { text: "Step two", status: "pending", owner: "Reviewer" },
        ],
        notes: "",
      }),
    ).checklist;

    const updated = updateChecklistItem(initial, { id: "2", status: "in_progress" });
    expect(updated.matched).toBe(true);
    expect(updated.items).toEqual([
      { id: "1", text: "Step one", status: "pending", owner: "Coder" },
      { id: "2", text: "Step two", status: "in_progress", owner: "Reviewer" },
    ]);
  });
});
