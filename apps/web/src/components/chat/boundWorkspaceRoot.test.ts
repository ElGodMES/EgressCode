import { describe, expect, it } from "vite-plus/test";

import {
  diffWorkspaceCwd,
  launchBoundWorkspaceRoot,
  sameWorkspaceRoot,
} from "./boundWorkspaceRoot";

describe("launchBoundWorkspaceRoot", () => {
  it("uses the earliest launch that named an absolute root", () => {
    expect(
      launchBoundWorkspaceRoot([
        { ordinal: 2, workspacePreparation: { type: "root", root: "Z:/later" } },
        { ordinal: 1, workspacePreparation: { type: "worktree", root: "C:/repo/extra" } },
        { ordinal: 3, workspacePreparation: { type: "existing_worktree" } },
      ]),
    ).toBe("C:/repo/extra");
  });

  it("ignores a relative root and a launch that named none", () => {
    expect(
      launchBoundWorkspaceRoot([
        { ordinal: 1, workspacePreparation: { type: "root", root: "relative/dir" } },
        { ordinal: 2, workspacePreparation: { type: "root" } },
      ]),
    ).toBeNull();
  });
});

describe("diffWorkspaceCwd", () => {
  it("prefers the worktree, then the bound root, then the project", () => {
    expect(
      diffWorkspaceCwd({
        worktreePath: "/wt",
        boundWorkspaceRoot: "/bound",
        projectWorkspaceRoot: "/project",
      }),
    ).toBe("/wt");
    expect(
      diffWorkspaceCwd({
        worktreePath: null,
        boundWorkspaceRoot: "Z:\\Projects\\Web",
        projectWorkspaceRoot: "C:/WorkspaceApp",
      }),
    ).toBe("Z:\\Projects\\Web");
    expect(
      diffWorkspaceCwd({
        worktreePath: null,
        boundWorkspaceRoot: null,
        projectWorkspaceRoot: "/project",
      }),
    ).toBe("/project");
  });
});

describe("sameWorkspaceRoot", () => {
  it("treats Windows slash and case differences as the same folder", () => {
    expect(sameWorkspaceRoot("Z:/Projects/Web", "z:\\projects\\web")).toBe(true);
    expect(sameWorkspaceRoot("Z:/Projects/Web", "C:/WorkspaceApp")).toBe(false);
  });
});
