import { describe, expect, it } from "vite-plus/test";

import {
  addChecklistItem,
  appendScratchpadNote,
  DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
  MAX_LINEAGE_DEPTH,
  MAX_TEAM_SCRATCHPAD_FILE_BYTES,
  parseScratchpad,
  patchChecklistItem,
  readScratchpadNotes,
  removeChecklistItem,
  serializeScratchpad,
  updateChecklistItem,
  utf8ByteLength,
  verifyChecklistRoundTrip,
} from "./scratchpad.ts";

describe("scratchpad", () => {
  it("round-trips checklist items with stable ids, owners, multiple in_progress items, and notes", () => {
    const serialized = serializeScratchpad({
      checklist: [
        { id: "chk_a", text: "Inspect workspace", status: "completed", owner: "Planner" },
        { id: "chk_b", text: "Implement endpoints", status: "in_progress", owner: "Coder" },
        { id: "chk_c", text: "Style details card", status: "in_progress", owner: "Designer" },
        { id: "chk_d", text: "[Brackets] task without owner", status: "pending" },
      ],
      notes: "### [Planner] Findings\nRoot is C:\\EgressHS.",
    });

    const parsed = parseScratchpad(serialized);
    expect(parsed.checklist).toEqual([
      { id: "chk_a", text: "Inspect workspace", status: "completed", owner: "Planner" },
      { id: "chk_b", text: "Implement endpoints", status: "in_progress", owner: "Coder" },
      { id: "chk_c", text: "Style details card", status: "in_progress", owner: "Designer" },
      { id: "chk_d", text: "[Brackets] task without owner", status: "pending" },
    ]);
    expect(verifyChecklistRoundTrip(serialized, parsed.checklist)).toBe(true);
    expect(parsed.notes).toBe("### [Planner] Findings\nRoot is C:\\EgressHS.");
  });

  it("preserves legacy positional ids and avoids renumbering survivors on atomic item ops", () => {
    const legacy = [
      "# Scratchpad",
      "",
      "## Checklist",
      "",
      "- [ ] [Planner] First legacy row",
      "- [/] [Coder] Second legacy row",
      "- [x] Third legacy row",
      "",
    ].join("\n");

    const parsed = parseScratchpad(legacy);
    expect(parsed.checklist).toEqual([
      { id: "1", text: "First legacy row", status: "pending", owner: "Planner" },
      { id: "2", text: "Second legacy row", status: "in_progress", owner: "Coder" },
      { id: "3", text: "Third legacy row", status: "completed" },
    ]);

    const removed = removeChecklistItem(parsed.checklist, "2");
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.items.map((item) => item.id)).toEqual(["1", "3"]);

    const added = addChecklistItem(removed.items, {
      text: "Fourth generated row",
      status: "in_progress",
      owner: "Reviewer",
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.item.id).toMatch(/^chk_[0-9a-f]{12}$/);
    expect(added.item.id).not.toBe("2");

    const patched = patchChecklistItem(added.items, {
      id: "1",
      owner: "",
      status: "in_progress",
    });
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    expect(patched.items).toEqual([
      { id: "1", text: "First legacy row", status: "in_progress" },
      { id: "3", text: "Third legacy row", status: "completed" },
      { id: added.item.id, text: "Fourth generated row", status: "in_progress", owner: "Reviewer" },
    ]);
  });

  it("round-trips checklist metadata without changing legacy checkbox bytes", () => {
    const legacy = { id: "p1-1", text: "[Tag] Legacy row", status: "completed" } as const;
    const typed = {
      id: "p2-1",
      text: "Typed row",
      status: "pending",
      owner: "Coder",
      root: "C:\\Github\\EgressCode",
      files: ["src/file-name.ts"],
      dependsOn: ["p1-1"],
      verifyCmd: "echo '-->'",
      acceptanceCriteria: "Keep --> inside the comment.\nKeep this on the same checkbox line.",
      baseSha: "refs/heads/typed-dag",
    } as const;
    const markdown = serializeScratchpad({
      checklist: [
        {
          ...legacy,
          root: " ",
          files: [],
          dependsOn: [],
          verifyCmd: "",
          acceptanceCriteria: "",
          baseSha: "",
        },
        {
          ...typed,
          root: " C:\\Github\\EgressCode ",
          files: [" src/file-name.ts ", "src/file-name.ts"],
          dependsOn: [" p1-1 ", "p1-1"],
        },
      ],
      notes: "",
    });
    expect(markdown).toContain("- [x] <!-- ec-item:v1 id=p1-1 owner=0 --> [Tag] Legacy row\n");
    expect(markdown.match(/-->/g)).toHaveLength(2);
    expect(markdown.split("\n").filter((line) => line.startsWith("- ["))).toHaveLength(2);
    expect(parseScratchpad(markdown).checklist).toEqual([legacy, typed]);
    expect(verifyChecklistRoundTrip(markdown, [legacy, typed])).toBe(true);
    expect(verifyChecklistRoundTrip(markdown, [legacy, { ...typed, files: ["other"] }])).toBe(
      false,
    );
  });

  it("rejects invalid metadata and cycles completed by adding or patching a row", () => {
    const first = addChecklistItem([], { id: "first", text: "First", dependsOn: [" second "] });
    if (!first.ok) throw new Error(first.error);
    expect(first.item.dependsOn).toEqual(["second"]);
    expect(
      addChecklistItem(first.items, { id: "second", text: "Second", dependsOn: ["first"] }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/cycle/i) });
    expect(patchChecklistItem(first.items, { id: "first", dependsOn: [" first "] })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/itself/i),
    });
    expect(addChecklistItem([], { text: "Invalid command", verifyCmd: "one\ntwo" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/verifyCmd/),
    });
    const criteria3000 = "c".repeat(3_000);
    const criteria4000 = "d".repeat(4_000);
    const verify2000 = "v".repeat(2_000);
    const longAdded = addChecklistItem([], {
      text: "Long metadata",
      verifyCmd: verify2000,
      acceptanceCriteria: criteria3000,
    });
    expect(longAdded).toMatchObject({
      ok: true,
      item: {
        verifyCmd: verify2000,
        acceptanceCriteria: criteria3000,
      },
    });
    if (!longAdded.ok) throw new Error(longAdded.error);
    const longPatched = patchChecklistItem(longAdded.items, {
      id: longAdded.item.id,
      acceptanceCriteria: criteria4000,
    });
    expect(longPatched).toMatchObject({
      ok: true,
      item: {
        verifyCmd: verify2000,
        acceptanceCriteria: criteria4000,
      },
    });
    if (!longPatched.ok) throw new Error(longPatched.error);
    const serialized = serializeScratchpad({ checklist: longPatched.items, notes: "" });
    expect(parseScratchpad(serialized).checklist).toEqual(longPatched.items);
    expect(
      addChecklistItem([], { text: "Too long verify", verifyCmd: "v".repeat(2_001) }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/verifyCmd/) });
    expect(
      addChecklistItem([], { text: "Too long criteria", acceptanceCriteria: "a".repeat(4_001) }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/acceptanceCriteria/) });
    expect(
      addChecklistItem([], {
        text: "Too many files",
        files: Array.from({ length: 101 }, (_, i) => String(i)),
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/files/) });
  });

  it("appends structured timestamped notes without splitting nested headings or fake markers", () => {
    const t1 = "2026-11-20T15:00:00.000Z";
    const t2 = "2026-11-20T15:01:00.000Z";
    const first = appendScratchpadNote("", {
      author: "Planner",
      heading: "Plan",
      note: "1. Update tools\n2. Verify tests",
      timestamp: t1,
    });
    const withChecklist = serializeScratchpad({
      checklist: [{ id: "1", text: "Update tools", status: "in_progress", owner: "Coder" }],
      notes: first.rawNotes,
    });
    const nestedBody = [
      "Implemented tool handlers.",
      "## Checklist",
      "- [ ] Not a real checklist row",
      "### [Impostor] Fake heading",
      '<!-- ec-note:v1 ts=2020-01-01T00:00:00.000Z author="Fake" len=4 -->',
      "fake",
    ].join("\n");
    const second = appendScratchpadNote(withChecklist, {
      author: "Coder",
      note: nestedBody,
      timestamp: t2,
    });

    expect(second.checklist).toEqual([
      { id: "1", text: "Update tools", status: "in_progress", owner: "Coder" },
    ]);
    expect(second.entries).toHaveLength(2);
    expect(second.entries[0]?.timestamp).toBe(t1);
    expect(second.entries[1]?.timestamp).toBe(t2);
    expect(second.entries[1]?.author).toBe("Coder");
    expect(second.notes).toBe(
      `### [Planner] Plan\n1. Update tools\n2. Verify tests\n\n### [Coder]\n${nestedBody}`,
    );
  });

  it("updates checklist items by id or unique text, rejects ambiguity, and preserves concurrent in_progress", () => {
    const initial = parseScratchpad(
      serializeScratchpad({
        checklist: [
          { id: "1", text: "Step one", status: "in_progress", owner: "Coder" },
          { id: "2", text: "Step two", status: "pending", owner: "Reviewer" },
        ],
        notes: "",
      }),
    ).checklist;

    const ambiguous = updateChecklistItem(initial, { text: "Step", status: "completed" });
    expect(ambiguous.matched).toBe(false);
    expect(ambiguous.reason).toBe("ambiguous");

    const updated = updateChecklistItem(initial, { id: "2", status: "in_progress", owner: "" });
    expect(updated.matched).toBe(true);
    expect(updated.items).toEqual([
      { id: "1", text: "Step one", status: "in_progress", owner: "Coder" },
      { id: "2", text: "Step two", status: "in_progress" },
    ]);
  });

  it("filters mixed legacy and structured notes and preserves newest tail within UTF-8 byte caps", () => {
    const legacy = [
      "# Scratchpad",
      "",
      "## Notes",
      "",
      "### [Planner] Legacy",
      "Old untimestamped finding.",
      "",
    ].join("\n");
    const t1 = "2026-11-20T15:00:00.000Z";
    const t2 = "2026-11-20T15:00:00.000Z";
    const ts3 = "2026-11-20T15:05:00.000Z";

    const s1 = appendScratchpadNote(legacy, {
      author: "Coder",
      note: "Same-timestamp A",
      timestamp: t1,
    });
    const s2 = appendScratchpadNote(s1.content, {
      author: "Coder",
      note: "Same-timestamp B",
      timestamp: t2,
    });
    const s3 = appendScratchpadNote(s2.content, {
      author: "Reviewer",
      note: "Newest emoji 🚀日本語 tail",
      timestamp: ts3,
    });

    const coderAll = readScratchpadNotes(s3.content, { author: "CODER" });
    expect(coderAll.truncated).toBe(false);
    expect(coderAll.notes).toBe("### [Coder]\nSame-timestamp A\n\n### [Coder]\nSame-timestamp B");

    const sinceT1 = readScratchpadNotes(s3.content, { since: t1 });
    expect(sinceT1.truncated).toBe(false);
    expect(sinceT1.notes).toBe("### [Reviewer]\nNewest emoji 🚀日本語 tail");

    const byteCapped = readScratchpadNotes(s3.content, { maxBytes: 18 });
    expect(byteCapped.truncated).toBe(true);
    expect(utf8ByteLength(byteCapped.notes)).toBeLessThanOrEqual(18);
    expect(byteCapped.notes.endsWith("日本語 tail")).toBe(true);
    expect(byteCapped.notes).not.toContain("\uFFFD");

    const huge = appendScratchpadNote("", {
      author: "Coder",
      note: "x".repeat(DEFAULT_SCRATCHPAD_READ_MAX_BYTES + 200),
      timestamp: ts3,
    });
    const defaultBounded = readScratchpadNotes(huge.content);
    expect(defaultBounded.truncated).toBe(true);
    expect(utf8ByteLength(defaultBounded.notes)).toBe(327_680);
    expect(DEFAULT_SCRATCHPAD_READ_MAX_BYTES).toBe(327_680);
    expect(MAX_LINEAGE_DEPTH).toBe(16);
  });

  it("round-trips delegation claim tokens and preserves claim only while in_progress", () => {
    const added = addChecklistItem([], {
      id: "chk_claim",
      text: "Implement endpoint",
      status: "in_progress",
      owner: "Coder",
      claim: "command:mcp:ns:delegate-task:req-->1",
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const serialized = serializeScratchpad({ checklist: added.items, notes: "" });
    expect(verifyChecklistRoundTrip(serialized, added.items)).toBe(true);

    const parsed = parseScratchpad(serialized);
    expect(parsed.checklist[0]?.claim).toBe("command:mcp:ns:delegate-task:req-->1");

    const redundantInProgress = patchChecklistItem(parsed.checklist, {
      id: "chk_claim",
      status: "in_progress",
    });
    expect(redundantInProgress.ok).toBe(true);
    if (!redundantInProgress.ok) return;
    expect(redundantInProgress.item.claim).toBe("command:mcp:ns:delegate-task:req-->1");

    const resetPending = patchChecklistItem(redundantInProgress.items, {
      id: "chk_claim",
      status: "pending",
    });
    expect(resetPending.ok).toBe(true);
    if (!resetPending.ok) return;
    expect(resetPending.item.claim).toBeUndefined();
  });

  it("round-trips structured note idempotency keys and preserves verbatim outer whitespace", () => {
    const verbatimBody = "  indented first line\nsecond line with trailing spaces   \n";
    const appended = appendScratchpadNote("", {
      author: "Coder",
      heading: "Verbatim report",
      note: verbatimBody,
      timestamp: "2026-11-22T12:00:00.000Z",
      idempotencyKey: "node:task-1:run:1:completed",
      preserveVerbatim: true,
    });

    expect(appended.entries).toHaveLength(1);
    expect(appended.entries[0]?.idempotencyKey).toBe("node:task-1:run:1:completed");
    expect(appended.entries[0]?.text).toBe(`### [Coder] Verbatim report\n${verbatimBody}`);

    const second = appendScratchpadNote(appended.content, {
      author: "Reviewer",
      heading: "Follow-up",
      note: "Verified.",
      timestamp: "2026-11-22T12:01:00.000Z",
      idempotencyKey: "node:task-2:run:1:completed",
    });
    expect(second.entries).toHaveLength(2);
    expect(second.entries[0]?.text).toBe(`### [Coder] Verbatim report\n${verbatimBody}`);
    expect(second.entries[1]?.idempotencyKey).toBe("node:task-2:run:1:completed");
  });

  it("parses and tails a 150,000-entry legacy Markdown block under 10 MiB without overflowing call arguments", () => {
    const trailingEntries = [
      "### [A]\nx-149996",
      "### [A]\nx-149997",
      "### [A]\nx-149998",
      "### [A]\nx-149999",
      "### [A]\nx-150000",
    ];
    const raw = `${"### [A]\nx\n".repeat(149_995)}${trailingEntries.join("\n")}\n`;

    expect(utf8ByteLength(raw)).toBeLessThan(MAX_TEAM_SCRATCHPAD_FILE_BYTES);

    const parsed = parseScratchpad(raw);
    expect(parsed.entries).toHaveLength(150_000);
    expect(parsed.entries.slice(-5).map((entry) => entry.text)).toEqual(trailingEntries);

    const read = readScratchpadNotes(raw, { limit: 5 });
    expect(read.truncated).toBe(true);
    expect(read.entries.map((entry) => entry.text)).toEqual(trailingEntries);
    expect(read.notes).toBe(trailingEntries.join("\n\n"));
  });
});
