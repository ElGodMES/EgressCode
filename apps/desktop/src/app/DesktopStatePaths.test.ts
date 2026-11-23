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
    name: "defaults to .ec on a fresh install",
    directories: [],
    expectedBase: ".ec",
  },
  {
    name: "uses .ec when production state exists",
    directories: [".ec/userdata"],
    expectedBase: ".ec",
  },
  {
    name: "uses .ec even when .ec contains only dev and tools",
    directories: [".ec/dev", ".ec/tools"],
    expectedBase: ".ec",
  },
  {
    name: "uses the trimmed configured home for production state",
    directories: [],
    configuredHome: "  /custom/home  ",
    expectedBase: "/custom/home",
  },
  {
    name: "uses userdata in the trimmed configured home in development",
    directories: [],
    isDevelopment: true,
    configuredHome: "  /custom/home  ",
    expectedBase: "/custom/home",
  },
  {
    name: "defaults to .ec for a whitespace-only configured home",
    directories: [".ec/dev"],
    configuredHome: "   ",
    expectedBase: ".ec",
  },
  {
    name: "uses .ec development state in development mode",
    directories: [".ec/dev"],
    isDevelopment: true,
    expectedBase: ".ec",
    expectedStateSubdir: "dev",
  },
  {
    name: "uses .ec development state when only production state exists",
    directories: [".ec/userdata"],
    isDevelopment: true,
    expectedBase: ".ec",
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
          ecHome: Option.fromUndefinedOr(configuredHome),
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
