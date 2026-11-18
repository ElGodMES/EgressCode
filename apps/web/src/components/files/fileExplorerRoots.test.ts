import { describe, expect, it } from "vite-plus/test";

import { explorerSelectedPathForRoot, resolveFileExplorerRoots } from "./fileExplorerRoots";

describe("resolveFileExplorerRoots", () => {
  it("returns the project root alone when no additional roots are configured", () => {
    expect(
      resolveFileExplorerRoots({ workspaceRoot: "/repo/app", additionalRoots: [] }),
    ).toEqual([{ cwd: "/repo/app", label: "app", host: false }]);
  });

  it("appends each additional root as a sibling host root labeled by basename", () => {
    expect(
      resolveFileExplorerRoots({
        workspaceRoot: "/repo/app",
        additionalRoots: ["/repo/shared", "C:\\libs\\engine"],
      }),
    ).toEqual([
      { cwd: "/repo/app", label: "app", host: false },
      { cwd: "/repo/shared", label: "shared", host: true },
      { cwd: "C:\\libs\\engine", label: "engine", host: true },
    ]);
  });

  it("labels a filesystem root by its full path", () => {
    expect(
      resolveFileExplorerRoots({ workspaceRoot: "/repo/app", additionalRoots: ["/"] }),
    ).toEqual([
      { cwd: "/repo/app", label: "app", host: false },
      { cwd: "/", label: "/", host: true },
    ]);
  });

  it("drops duplicates of the project root and of each other, and non-absolute entries", () => {
    expect(
      resolveFileExplorerRoots({
        workspaceRoot: "/repo/app",
        additionalRoots: [
          "/repo/app/",
          "/repo/shared",
          "relative/dir",
          "~/home-dir",
          "/repo/shared",
          "   ",
        ],
      }),
    ).toEqual([
      { cwd: "/repo/app", label: "app", host: false },
      { cwd: "/repo/shared", label: "shared", host: true },
    ]);
  });
});

describe("explorerSelectedPathForRoot", () => {
  const [primary, extra] = resolveFileExplorerRoots({
    workspaceRoot: "/repo/app",
    additionalRoots: ["/repo/shared"],
  });

  it("passes a workspace-relative selection to the project root only", () => {
    expect(explorerSelectedPathForRoot({ relativePath: "src/index.ts", root: primary! })).toBe(
      "src/index.ts",
    );
    expect(
      explorerSelectedPathForRoot({ relativePath: "src/index.ts", root: extra! }),
    ).toBeNull();
  });

  it("maps an absolute selection into the root containing it", () => {
    expect(
      explorerSelectedPathForRoot({ relativePath: "/repo/shared/lib/x.ts", root: extra! }),
    ).toBe("lib/x.ts");
    expect(
      explorerSelectedPathForRoot({ relativePath: "/repo/shared/lib/x.ts", root: primary! }),
    ).toBeNull();
  });

  it("maps a project file opened by absolute path into the primary root", () => {
    expect(
      explorerSelectedPathForRoot({ relativePath: "/repo/app/src/index.ts", root: primary! }),
    ).toBe("src/index.ts");
  });

  it("returns null for nothing selected and for host paths outside every root", () => {
    expect(explorerSelectedPathForRoot({ relativePath: null, root: primary! })).toBeNull();
    expect(
      explorerSelectedPathForRoot({ relativePath: "/elsewhere/x.ts", root: extra! }),
    ).toBeNull();
  });
});
