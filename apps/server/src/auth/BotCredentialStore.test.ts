import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as EffectNodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as BotCredentialStore from "./BotCredentialStore.ts";

it.effect("persists, reloads from disk with ISO timestamps, and verifies bot credentials", () =>
  Effect.gen(function* () {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bot-cred-test-"));
    const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
      stateDir: tmpDir,
    } as unknown as ServerConfig.ServerConfig);

    const secretStoreLayer = Layer.succeed(ServerSecretStore.ServerSecretStore, {
      getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
    } as unknown as ServerSecretStore.ServerSecretStore);

    const storeLayer = BotCredentialStore.layer.pipe(
      Layer.provide(configLayer),
      Layer.provide(secretStoreLayer),
      Layer.provide(NodeFileSystem.layer),
      Layer.provide(EffectNodePath.layer),
      Layer.provide(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const store = yield* BotCredentialStore.BotCredentialStore;
      const { record, token } = yield* store.mint({ name: "Procury", scope: "read" });
      expect(record.name).toBe("Procury");
      expect(record.scope).toBe("read");

      const fileContents = NodeFS.readFileSync(
        NodePath.join(tmpDir, "bot-credentials.json"),
        "utf8",
      );
      const onDisk = JSON.parse(fileContents);
      expect(Array.isArray(onDisk)).toBe(true);
      expect(typeof onDisk[0].createdAt).toBe("string");

      yield* store.reload();
      const verified = yield* store.verify(token);
      expect(verified.name).toBe("Procury");
      expect(verified.scope).toBe("read");
    }).pipe(Effect.provide(storeLayer));

    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }),
);
