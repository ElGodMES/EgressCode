import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as EffectNodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as BotCredentialStore from "./BotCredentialStore.ts";

it.effect("persists, reloads from disk with ISO timestamps, and verifies bot credentials", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-cred-test-" });
    const configLayer = ServerConfig.layerTest(process.cwd(), tmpDir);

    const secretStoreLayer = Layer.mock(ServerSecretStore.ServerSecretStore)({
      getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
    });

    const storeLayer = BotCredentialStore.layer.pipe(
      Layer.provideMerge(configLayer),
      Layer.provide(secretStoreLayer),
      Layer.provide(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const store = yield* BotCredentialStore.BotCredentialStore;
      const { record, token } = yield* store.mint({ name: "Test Bot", scope: "read" });
      expect(record.name).toBe("Test Bot");
      expect(record.scope).toBe("read");

      const fileContents = yield* fs.readFileString(
        path.join(config.stateDir, "bot-credentials.json"),
      );
      const onDisk = JSON.parse(fileContents);
      expect(Array.isArray(onDisk)).toBe(true);
      expect(typeof onDisk[0].createdAt).toBe("string");

      yield* store.reload();
      const verified = yield* store.verify(token);
      expect(verified.name).toBe("Test Bot");
      expect(verified.scope).toBe("read");
    }).pipe(Effect.provide(storeLayer));
  }).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, EffectNodePath.layer))),
);
