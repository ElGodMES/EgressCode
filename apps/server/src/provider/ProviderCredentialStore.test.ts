import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";

it.effect(
  "encrypts native OpenAI records, migrates on first read and refuses tampered or inaccessible keys",
  () =>
    Effect.gen(function* () {
      const data = new Map<string, Uint8Array>();
      const store = ServerSecretStore.ServerSecretStore.of({
        get: (name) => Effect.sync(() => Option.fromUndefinedOr(data.get(name))),
        set: (name, value) =>
          Effect.sync(() => {
            data.set(name, value);
          }),
        remove: (name) =>
          Effect.sync(() => {
            data.delete(name);
          }),
        create: () => Effect.die("unused"),
        getOrCreateRandom: () => Effect.die("unused"),
      });
      let locked = false;
      const open = (id: string) =>
        ProviderCredentialStore.make("openai", id, async () => {
          if (locked) throw new Error("locked");
          return Buffer.alloc(32, 7);
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, store));
      const a = yield* open("a");
      const b = yield* open("b");
      const raw = Buffer.from(
        JSON.stringify({ version: 1, apiKey: "test-key", verifiedAt: "now" }),
      );
      data.set(a.binding.key, raw);
      assert.deepStrictEqual(Buffer.from(Option.getOrThrow(yield* a.get)), raw);
      const encrypted = data.get(a.binding.key)!;
      assert.isFalse(Buffer.from(encrypted).includes("test-key"));
      yield* a.set(raw);
      assert.notDeepEqual(data.get(a.binding.key), encrypted);
      assert.deepStrictEqual(Buffer.from(Option.getOrThrow(yield* (yield* open("a")).get)), raw);
      data.set(b.binding.key, encrypted);
      assert.isTrue(yield* Effect.isFailure(b.get));
      const changed = Buffer.from(encrypted);
      changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
      data.set(b.binding.key, changed);
      data.set(a.binding.key, changed);
      assert.isTrue(yield* Effect.isFailure(a.get));
      data.set(a.binding.key, encrypted);
      locked = true;
      assert.isTrue(yield* Effect.isFailure(a.get));
      assert.isTrue(yield* Effect.isFailure(a.set(raw)));
      assert.strictEqual(data.get(a.binding.key), encrypted);
      yield* a.remove;
      assert.isTrue(Option.isNone(yield* a.get));
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("isolates provider bindings and preserves opaque credentials", () =>
  Effect.gen(function* () {
    const data = new Map<string, Uint8Array>();
    const secretStore = ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.sync(() => Option.fromUndefinedOr(data.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          data.set(name, value);
        }),
      remove: (name) =>
        Effect.sync(() => {
          data.delete(name);
        }),
      create: () => Effect.die("unused"),
      getOrCreateRandom: () => Effect.die("unused"),
    });
    const a = yield* ProviderCredentialStore.make("cursor", "../../personal").pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
    );
    const b = yield* ProviderCredentialStore.make("cursor", "work").pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
    );
    const c = yield* ProviderCredentialStore.make("other", "../../personal").pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
    );
    const bytes = Uint8Array.from([0, 255, 128, 1]);
    yield* a.set(bytes);
    assert.deepStrictEqual(Option.getOrThrow(yield* a.get), bytes);
    assert.isTrue(Option.isNone(yield* b.get));
    assert.isTrue(Option.isNone(yield* c.get));
    assert.isFalse(a.binding.key.includes("/"));
    // Stored credentials are found by this name, so it must not change between releases.
    assert.strictEqual(
      a.binding.key,
      "provider-auth-db3cc9436c8272847fe0c152ba8b0d4695af90acd916f555649e17ba6efe6094",
    );
    const long = yield* ProviderCredentialStore.make("a".repeat(64), "b".repeat(64)).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
    );
    assert.isBelow(long.binding.key.length, 255);
    const delimiter = yield* ProviderCredentialStore.make("cur", "sor../../personal").pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
    );
    assert.notStrictEqual(delimiter.binding.key, a.binding.key);
    yield* a.remove;
    assert.isTrue(Option.isNone(yield* a.get));
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "encrypts Gemini records in an isolated namespace, rejects plaintext JSON and cross-driver OpenAI ciphertext, and preserves OpenAI compatibility",
  () =>
    Effect.gen(function* () {
      const data = new Map<string, Uint8Array>();
      const store = ServerSecretStore.ServerSecretStore.of({
        get: (name) => Effect.sync(() => Option.fromUndefinedOr(data.get(name))),
        set: (name, value) =>
          Effect.sync(() => {
            data.set(name, value);
          }),
        remove: (name) =>
          Effect.sync(() => {
            data.delete(name);
          }),
        create: () => Effect.die("unused"),
        getOrCreateRandom: () => Effect.die("unused"),
      });
      let locked = false;
      const sharedTestKey = async () => {
        if (locked) throw new Error("locked");
        return Buffer.alloc(32, 11);
      };
      const openGemini = (id: string) =>
        ProviderCredentialStore.make("gemini", id, sharedTestKey).pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, store),
        );
      const openOpenAI = (id: string) =>
        ProviderCredentialStore.make("openai", id, sharedTestKey).pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, store),
        );

      const geminiA = yield* openGemini("shared-instance");
      const geminiB = yield* openGemini("other-instance");
      const openAI = yield* openOpenAI("shared-instance");

      // Separate storage keys per driver even with identical instance IDs.
      assert.notStrictEqual(geminiA.binding.key, openAI.binding.key);
      assert.notStrictEqual(geminiA.binding.key, geminiB.binding.key);

      const geminiRaw = Buffer.from(
        JSON.stringify({
          version: 1,
          apiKey: "AQ.gemini-secret-key-0001",
          verifiedAt: "2026-12-16T00:00:00.000Z",
          instanceId: "shared-instance",
        }),
      );
      const openAIRaw = Buffer.from(
        JSON.stringify({
          version: 1,
          apiKey: "sk-openai-secret-key-0001",
          verifiedAt: "2026-12-16T00:00:00.000Z",
        }),
      );

      yield* geminiA.set(geminiRaw);
      yield* openAI.set(openAIRaw);

      const geminiEncrypted = data.get(geminiA.binding.key)!;
      const openAIEncrypted = data.get(openAI.binding.key)!;
      assert.isFalse(Buffer.from(geminiEncrypted).includes("AQ.gemini-secret-key-0001"));
      assert.isTrue(
        Buffer.from(geminiEncrypted).subarray(0, 10).equals(Buffer.from("EC-Gemini\x01")),
      );
      assert.isTrue(
        Buffer.from(openAIEncrypted).subarray(0, 10).equals(Buffer.from("EC-OpenAI\x01")),
      );

      assert.deepStrictEqual(Buffer.from(Option.getOrThrow(yield* geminiA.get)), geminiRaw);
      assert.deepStrictEqual(Buffer.from(Option.getOrThrow(yield* openAI.get)), openAIRaw);

      // Re-writing uses a fresh nonce.
      yield* geminiA.set(geminiRaw);
      assert.notDeepEqual(data.get(geminiA.binding.key), geminiEncrypted);

      // Cross-instance and cross-driver ciphertext swaps fail AAD/magic verification.
      data.set(geminiB.binding.key, geminiEncrypted);
      assert.isTrue(yield* Effect.isFailure(geminiB.get));
      data.set(geminiB.binding.key, openAIEncrypted);
      assert.isTrue(yield* Effect.isFailure(geminiB.get));
      data.set(openAI.binding.key, geminiEncrypted);
      assert.isTrue(yield* Effect.isFailure(openAI.get));

      // Gemini refuses unencrypted plaintext JSON (no legacy plaintext migration).
      data.set(geminiB.binding.key, geminiRaw);
      assert.isTrue(yield* Effect.isFailure(geminiB.get));

      // Tampering with Gemini ciphertext fails decryption.
      const tampered = Buffer.from(geminiEncrypted);
      tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
      data.set(geminiA.binding.key, tampered);
      assert.isTrue(yield* Effect.isFailure(geminiA.get));

      // Locked keyring fails get/set without overwriting ciphertext, while remove still recovers.
      data.set(geminiA.binding.key, geminiEncrypted);
      locked = true;
      assert.isTrue(yield* Effect.isFailure(geminiA.get));
      assert.isTrue(yield* Effect.isFailure(geminiA.set(geminiRaw)));
      assert.strictEqual(data.get(geminiA.binding.key), geminiEncrypted);
      yield* geminiA.remove;
      assert.isTrue(Option.isNone(yield* geminiA.get));
    }).pipe(Effect.provide(NodeCrypto.layer)),
);
