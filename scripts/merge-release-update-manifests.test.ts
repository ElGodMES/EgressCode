import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { mergeReleaseUpdateManifestFiles } from "./merge-release-update-manifests.ts";

const manifest = (fileName: string) => `version: 1.2.3
files:
  - url: ${fileName}
    sha512: ${fileName}-sha
    size: 123
releaseDate: '2026-10-22T00:00:00.000Z'
`;

it.layer(NodeServices.layer)("merge release update manifests", (it) => {
  it.effect("merges Windows architecture pairs without macOS manifests", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const releaseAssetsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "merge-release-update-manifests-",
      });
      const fixtures = {
        "latest-win-arm64.yml": manifest("EgressCode-1.2.3-arm64.exe"),
        "latest-win-x64.yml": manifest("EgressCode-1.2.3-x64.exe"),
      };
      yield* Effect.forEach(Object.entries(fixtures), ([fileName, contents]) =>
        fs.writeFileString(path.join(releaseAssetsDir, fileName), contents),
      );

      yield* mergeReleaseUpdateManifestFiles(releaseAssetsDir);

      const win = yield* fs.readFileString(path.join(releaseAssetsDir, "latest.yml"));
      assert.include(win, "EgressCode-1.2.3-arm64.exe");
      assert.include(win, "EgressCode-1.2.3-x64.exe");
      assert.isFalse(yield* fs.exists(path.join(releaseAssetsDir, "latest-win-arm64.yml")));
      assert.isFalse(yield* fs.exists(path.join(releaseAssetsDir, "latest-win-x64.yml")));
    }),
  );

  it.effect.each(["arm64", "x64"] as const)(
    "refuses a Windows release containing only %s metadata",
    (arch) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const releaseAssetsDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-incomplete-",
        });
        const fileName = `latest-win-${arch}.yml`;
        yield* fs.writeFileString(path.join(releaseAssetsDir, fileName), manifest(fileName));

        const exit = yield* mergeReleaseUpdateManifestFiles(releaseAssetsDir).pipe(Effect.exit);

        assert.equal(exit._tag, "Failure");
        assert.include(String(exit), "Incomplete Windows updater manifests");
      }),
  );
});
