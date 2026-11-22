import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";

const cases: ReadonlyArray<{
  readonly name: string;
  readonly directories: readonly string[];
  readonly files?: readonly string[];
  readonly expectedBase: string;
  readonly expectedStateSubdir?: string;
  readonly isDevelopment?: boolean;
  readonly configuredHome?: string;
}> = [
  {
    name: "uses legacy production state when .ec is missing",
    directories: [".t3/userdata"],
    expectedBase: ".t3",
  },
  {
    name: "uses legacy production state when .ec contains only dev and tools",
    directories: [".ec/dev", ".ec/tools", ".t3/userdata"],
    expectedBase: ".t3",
  },
  {
    name: "prefers .ec when both homes contain production state",
    directories: [".ec/userdata", ".t3/userdata"],
    expectedBase: ".ec",
  },
  {
    name: "uses legacy production state when .ec/userdata is a file",
    directories: [".ec", ".t3/userdata"],
    files: [".ec/userdata"],
    expectedBase: ".t3",
  },
  {
    name: "defaults to .ec when .t3/userdata is a file",
    directories: [".t3"],
    files: [".t3/userdata"],
    expectedBase: ".ec",
  },
  {
    name: "defaults to .ec on a fresh install",
    directories: [],
    expectedBase: ".ec",
  },
  {
    name: "defaults to .ec when .t3 has no production state",
    directories: [".t3"],
    expectedBase: ".ec",
  },
  {
    name: "uses the trimmed configured home for production state",
    directories: [".t3/userdata"],
    configuredHome: "  /custom/home  ",
    expectedBase: "/custom/home",
  },
  {
    name: "uses userdata in the trimmed configured home in development",
    directories: [".t3/dev"],
    isDevelopment: true,
    configuredHome: "  /custom/home  ",
    expectedBase: "/custom/home",
  },
  {
    name: "falls back to legacy production state for a whitespace-only configured home",
    directories: [".ec/dev", ".t3/userdata"],
    configuredHome: "   ",
    expectedBase: ".t3",
  },
  {
    name: "uses .ec development state alongside legacy production state",
    directories: [".ec/dev", ".t3/userdata"],
    isDevelopment: true,
    expectedBase: ".ec",
    expectedStateSubdir: "dev",
  },
  {
    name: "uses legacy development state when .ec has only production state",
    directories: [".ec/userdata", ".t3/dev"],
    isDevelopment: true,
    expectedBase: ".t3",
    expectedStateSubdir: "dev",
  },
];

it.layer(NodeServices.layer)("DesktopStatePaths", (it) => {
  it.effect.each(cases)(
    "$name",
    ({
      directories,
      files = [],
      expectedBase,
      expectedStateSubdir = "userdata",
      isDevelopment = false,
      configuredHome,
    }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDirectory = yield* fs.makeTempDirectoryScoped();
        for (const directory of directories) {
          yield* fs.makeDirectory(path.join(homeDirectory, directory), { recursive: true });
        }
        for (const file of files) {
          yield* fs.writeFileString(path.join(homeDirectory, file), "");
        }

        const input = {
          homeDirectory,
          isDevelopment,
          joinPath: path.join,
          t3Home: Option.fromUndefinedOr(configuredHome),
        };
        const baseDir = resolveDesktopBaseDir(input);
        const stateDir = resolveDesktopStateDir({ ...input, baseDir });
        const expectedBaseDir = path.isAbsolute(expectedBase)
          ? expectedBase
          : path.join(homeDirectory, expectedBase);

        assert.equal(baseDir, expectedBaseDir);
        assert.equal(stateDir, path.join(expectedBaseDir, expectedStateSubdir));
      }),
  );
});
