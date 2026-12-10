import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { collectSources } from "./mobile-native-static-check.ts";

it.layer(NodeServices.layer)("Swift source discovery", (it) => {
  it.effect("includes module Swift and excludes generated projects and non-Swift files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const module = path.join(root, "modules", "example", "ios");
      const generated = path.join(root, "ios");
      yield* fs.makeDirectory(module, { recursive: true });
      yield* fs.makeDirectory(generated);
      const swift = path.join(module, "Module.swift");
      yield* fs.writeFileString(swift, "");
      yield* fs.writeFileString(path.join(module, "Old.kt"), "");
      yield* fs.writeFileString(path.join(generated, "Generated.swift"), "");
      assert.deepStrictEqual(yield* collectSources(root, root), [swift]);
    }),
  );
});
