import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationV2ThreadScratchpadItem } from "@egresscode/contracts";

import {
  computePrivateRelativePrefixes,
  formatSelectiveAdaptiveTeamState,
  resolveBoundSoloWorkspaceRoot,
  sanitizeBoundWorkspaceRoot,
  sanitizeWorkspaceRelativePath,
  selectUniqueActiveChecklistItem,
} from "./soloOrientationBrief.ts";

describe("soloOrientationBrief", () => {
  it.each([
    ["src/retry.ts", "src/retry.ts"],
    ["./src/retry.ts", "src/retry.ts"],
    ["src\\retry.ts", "src/retry.ts"],
    [".\\src\\retry.ts", "src/retry.ts"],
    [".github/workflows/ci.yml", ".github/workflows/ci.yml"],
  ])("accepts valid workspace-relative path %s -> %s", (input, expected) => {
    expect(sanitizeWorkspaceRelativePath(input)).toBe(expected);
  });

  it.each([
    "/etc/passwd",
    "\\etc\\passwd",
    "\\/attacker/share/x.ts",
    "/\\attacker\\share\\x.ts",
    "//attacker/share/x.ts",
    "\\\\attacker\\share\\x.ts",
    "\\\\?\\C:\\repo\\x.ts",
    "C:dir/secret.ts",
    "C:\\repo\\secret.ts",
    "C:/repo/secret.ts",
    "file:///etc/passwd",
    "https://example.com/a.ts",
    "~/private.ts",
    "~\\private.ts",
    "../outside.ts",
    "..\\outside.ts",
    "src/../../outside.ts",
    "src/./retry.ts",
    "src/foo\\bar.ts",
    "src\\foo/bar.ts",
    ".\\src/retry.ts",
    "src//retry.ts",
    "src/",
    ".ec/userdata/statev2.sqlite",
    "apps/worktree/.ec/dev/statev2.sqlite",
    ".git/config",
    ".env",
    ".env.local",
    "nul.ts",
    "src/con.txt",
    "src/retry.ts?raw=1",
    "src/retry.ts#frag",
    "src/*.ts",
  ])("rejects unsafe or unsupported path %s", (input) => {
    expect(sanitizeWorkspaceRelativePath(input)).toBeNull();
  });

  it("rejects custom stateDir/secretsDir prefixes inside workspace root without FS I/O", () => {
    const prefixes = computePrivateRelativePrefixes(" /repo ", [
      " /repo/.custom-state ",
      "/repo/nested/secrets",
      "/repo",
      "/outside/state",
    ]);
    expect(prefixes).toEqual([".custom-state", "nested/secrets"]);
    expect(sanitizeWorkspaceRelativePath(".custom-state/db.sqlite", prefixes)).toBeNull();
    expect(sanitizeWorkspaceRelativePath("nested/secrets/key.pem", prefixes)).toBeNull();
    expect(sanitizeWorkspaceRelativePath("src/state.ts", prefixes)).toBe("src/state.ts");
  });

  it("resolves bound workspace root from structured bindings only and rejects unsafe or private roots", () => {
    expect(
      resolveBoundSoloWorkspaceRoot({
        worktreePath: "/home/dev/.ec/worktrees/app-feat",
        boundRunRoot: "/repo-run",
        projectWorkspaceRoot: "/repo-project",
        worktreesDir: "/home/dev/.ec/worktrees",
        privateRoots: ["/home/dev/.ec/userdata", "/home/dev/.ec/userdata/secrets"],
      }),
    ).toBe("/home/dev/.ec/worktrees/app-feat");

    expect(
      resolveBoundSoloWorkspaceRoot({
        worktreePath: "/tmp/state/worktrees/feat",
        projectWorkspaceRoot: "/tmp/repo",
        worktreesDir: "/tmp/state/worktrees",
        privateRoots: ["/tmp/state", "/tmp/state/secrets"],
      }),
    ).toBe("/tmp/state/worktrees/feat");

    // Unusable worktreePath or boundRunRoot:null stops fallback
    expect(
      resolveBoundSoloWorkspaceRoot({
        worktreePath: "//attacker/share/wt",
        projectWorkspaceRoot: "/repo",
      }),
    ).toBeUndefined();
    expect(
      resolveBoundSoloWorkspaceRoot({
        worktreePath: null,
        boundRunRoot: null,
        projectWorkspaceRoot: "/repo",
      }),
    ).toBeUndefined();
    expect(
      resolveBoundSoloWorkspaceRoot({
        worktreePath: null,
        boundRunRoot: undefined,
        projectWorkspaceRoot: undefined,
      }),
    ).toBeUndefined();

    expect(
      sanitizeBoundWorkspaceRoot("/repo/.ec/userdata", {
        privateRoots: ["/repo/.ec/userdata"],
      }),
    ).toBeUndefined();
    expect(sanitizeBoundWorkspaceRoot("relative/repo")).toBeUndefined();
    expect(sanitizeBoundWorkspaceRoot("\\\\attacker\\share\\repo")).toBeUndefined();
    expect(sanitizeBoundWorkspaceRoot("C:\\repo\\app")).toBe("C:\\repo\\app");
  });

  it("selects a single unambiguous active in-scope item and withholds details on equivalent active items", () => {
    const baseItems: Array<OrchestrationV2ThreadScratchpadItem> = [
      {
        id: "chk_000000000001",
        text: "Done item",
        status: "completed",
        root: "/repo",
        files: ["src/done.ts"],
      },
      {
        id: "chk_000000000002",
        text: "Other workspace item",
        status: "in_progress",
        root: "/other",
        files: ["src/other.ts"],
      },
      {
        id: "chk_000000000003",
        text: "Blank root item",
        status: "in_progress",
        root: "",
        files: ["src/blank-root.ts"],
      },
      {
        id: "chk_000000000004",
        text: "Primary active item",
        status: "in_progress",
        root: "/repo",
        files: ["src/primary.ts"],
        verifyCmd: "vp test run src/primary.test.ts",
      },
      {
        id: "chk_000000000005",
        text: "Queued follow-up",
        status: "pending",
        root: "/repo",
        files: ["src/queued.ts"],
      },
    ];

    expect(selectUniqueActiveChecklistItem(baseItems, "/repo")?.id).toBe("chk_000000000004");
    // Without a bound root, rooted items are excluded; the single rootless pending item would qualify if present
    expect(selectUniqueActiveChecklistItem(baseItems, undefined)).toBeUndefined();

    // Equivalent active items suppress single-item assignment
    expect(
      selectUniqueActiveChecklistItem(
        [
          ...baseItems,
          {
            id: "chk_000000000006",
            text: "Sibling active item",
            status: "in_progress",
            root: "/repo",
            files: ["src/sibling.ts"],
          },
        ],
        "/repo",
      ),
    ).toBeUndefined();
    expect(
      selectUniqueActiveChecklistItem(
        [
          ...baseItems,
          {
            id: "chk_000000000007",
            text: "Blocked sibling item",
            status: "blocked",
            blockedReason: "Waiting on schema",
          },
        ],
        "/repo",
      ),
    ).toBeUndefined();

    // Multiple pending items with no engaged item are ambiguous
    expect(
      selectUniqueActiveChecklistItem(
        [
          { id: "chk_p1", text: "First pending", status: "pending", root: "/repo" },
          { id: "chk_p2", text: "Second pending", status: "pending", root: "/repo" },
        ],
        "/repo",
      ),
    ).toBeUndefined();
    // Single pending item in scope qualifies
    expect(
      selectUniqueActiveChecklistItem(
        [{ id: "chk_p1", text: "Only pending", status: "pending", root: "/repo" }],
        "/repo",
      )?.id,
    ).toBe("chk_p1");
  });

  it("formats standalone workspace orientation, distinguishes expected checks from evidence, and preserves checklist on ambiguity", () => {
    const coldBoundOnly = formatSelectiveAdaptiveTeamState({
      mode: "augmented",
      activatedCapabilities: ["scratchpad"],
      workspaceRoot: "/repo",
      maxBytes: 1024,
    });
    expect(coldBoundOnly).toBe(
      '<preinjected_team_state mode="augmented" capabilities="scratchpad">\nCurrent thread context:\n- Bound workspace: /repo\n</preinjected_team_state>',
    );

    expect(
      formatSelectiveAdaptiveTeamState({
        mode: "augmented",
        activatedCapabilities: ["scratchpad"],
        maxBytes: 1024,
      }),
    ).toBeUndefined();

    const detailFreeItem = formatSelectiveAdaptiveTeamState({
      mode: "augmented",
      activatedCapabilities: ["checklist"],
      workspaceRoot: "/repo",
      checklistItems: [
        {
          id: "chk_plain",
          text: "Do plain task",
          status: "in_progress",
          root: "/repo",
          files: ["../escape.ts"],
        },
      ],
      maxBytes: 2048,
    });
    expect(detailFreeItem).toContain("- Bound workspace: /repo");
    expect(detailFreeItem).not.toContain("Active checklist context");
    expect(detailFreeItem).toContain("- [in_progress] chk_plain Do plain task");

    const blockedWithEvidence = formatSelectiveAdaptiveTeamState({
      mode: "hybrid",
      activatedCapabilities: ["checklist", "scratchpad"],
      workspaceRoot: "/repo",
      checklistItems: [
        {
          id: "chk_failed",
          text: "Fix stream close",
          status: "failed",
          files: ["src/stream.ts", "../secret.ts"],
          acceptanceCriteria: "Close cleanly on EOF",
          verifyCmd: "vp test run src/stream.test.ts",
          verificationEvidence: [
            {
              kind: "test",
              passed: false,
              summary: "EOF assertion failed",
              recordedAt: "2026-04-01T12:00:00.000Z",
            },
          ],
          failureReason: "Stream stayed open after EOF",
        },
      ],
      maxBytes: 4096,
    });
    expect(blockedWithEvidence).toContain(
      "Active checklist context (not an inferred turn assignment): chk_failed [failed]",
    );
    expect(blockedWithEvidence).toContain("Owned files: src/stream.ts");
    expect(blockedWithEvidence).not.toContain("secret.ts");
    expect(blockedWithEvidence).toContain(
      "Expected check (not evidence): vp test run src/stream.test.ts",
    );
    expect(blockedWithEvidence).toContain("Recorded evidence: test=failed (EOF assertion failed)");
    expect(blockedWithEvidence).toContain("Blocker: Stream stayed open after EOF");

    const ambiguousItems = formatSelectiveAdaptiveTeamState({
      mode: "augmented",
      activatedCapabilities: ["checklist"],
      workspaceRoot: "/repo",
      checklistItems: [
        {
          id: "chk_a",
          text: "Task A",
          status: "in_progress",
          root: "/repo",
          files: ["src/a.ts"],
          verifyCmd: "vp test run src/a.test.ts",
        },
        {
          id: "chk_b",
          text: "Task B",
          status: "in_progress",
          root: "/repo",
          files: ["src/b.ts"],
          verifyCmd: "vp test run src/b.test.ts",
        },
      ],
      maxBytes: 4096,
    });
    expect(ambiguousItems).toContain("- Bound workspace: /repo");
    expect(ambiguousItems).not.toContain("Active checklist context");
    expect(ambiguousItems).not.toContain("Owned files:");
    expect(ambiguousItems).not.toContain("Expected check");
    expect(ambiguousItems).toContain("- [in_progress] chk_a Task A");
    expect(ambiguousItems).toContain("- [in_progress] chk_b Task B");
  });
});
