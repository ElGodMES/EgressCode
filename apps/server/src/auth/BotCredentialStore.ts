import {
  BOT_CREDENTIAL_SUBJECT_PREFIX,
  BOT_TOKEN_PREFIX,
  type BotCredentialId,
  type BotCredentialListEntry,
  type BotCredentialRecord,
  type BotCredentialScope,
  BotCredentialRecord as BotCredentialRecordSchema,
} from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const BOT_CREDENTIAL_PEPPER = "bot-credential-pepper";
const TOKEN_ENTROPY_BYTES = 32;
const decodeBotCredentialRecord = Schema.decodeUnknownSync(BotCredentialRecordSchema);

export class BotCredentialUnknownError extends Schema.TaggedError<BotCredentialUnknownError>()(
  "BotCredentialUnknownError",
  {},
) {}

export class BotCredentialRevokedError extends Schema.TaggedError<BotCredentialRevokedError>()(
  "BotCredentialRevokedError",
  {},
) {}

export interface VerifiedBotCredential {
  readonly id: BotCredentialId;
  readonly name: string;
  readonly scope: BotCredentialScope;
  readonly subject: `${typeof BOT_CREDENTIAL_SUBJECT_PREFIX}${string}`;
}

export class BotCredentialStore extends Context.Service<
  BotCredentialStore,
  {
    readonly mint: (input: {
      readonly name: string;
      readonly scope: BotCredentialScope;
    }) => Effect.Effect<
      { record: BotCredentialRecord; token: string },
      PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly revoke: (
      id: BotCredentialId,
    ) => Effect.Effect<boolean, PlatformError.PlatformError | Schema.SchemaError>;
    readonly list: () => Effect.Effect<ReadonlyArray<BotCredentialListEntry>>;
    readonly verify: (
      token: string,
    ) => Effect.Effect<
      VerifiedBotCredential,
      BotCredentialUnknownError | BotCredentialRevokedError
    >;
    readonly reload: () => Effect.Effect<void, PlatformError.PlatformError | Schema.SchemaError>;
  }
>()("ec/auth/BotCredentialStore") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const storePath = path.join(config.stateDir, "bot-credentials.json");
  const recordsRef = yield* Ref.make<ReadonlyArray<BotCredentialRecord>>([]);

  const pepperBytes = yield* secretStore
    .getOrCreateRandom(BOT_CREDENTIAL_PEPPER, 32)
    .pipe(Effect.orDie);

  const BotCredentialStoreJson = Schema.fromJsonString(Schema.Array(BotCredentialRecordSchema));
  const decodeStore = Schema.decodeUnknownEffect(BotCredentialStoreJson);
  const encodeStore = Schema.encodeEffect(BotCredentialStoreJson);

  const digestToken = (token: string) =>
    Effect.sync(() =>
      NodeCrypto.createHmac("sha256", Buffer.from(pepperBytes)).update(token).digest("hex"),
    );

  const load = Effect.fn("BotCredentialStore.load")(function* () {
    const exists = yield* fileSystem.exists(storePath);
    if (!exists) {
      yield* Ref.set(recordsRef, []);
      return;
    }
    const contents = yield* fileSystem.readFileString(storePath);
    const decoded = yield* decodeStore(contents);
    yield* Ref.set(recordsRef, decoded);
  });

  const persist = Effect.fn("BotCredentialStore.persist")(function* () {
    const records = yield* Ref.get(recordsRef);
    const encoded = yield* encodeStore(records);
    yield* fileSystem.writeFileString(storePath, encoded);
  });

  yield* load();

  const mint = Effect.fn("BotCredentialStore.mint")(function* (input: {
    readonly name: string;
    readonly scope: BotCredentialScope;
  }) {
    const createdAt = DateTime.toUtc(yield* DateTime.now);
    const id = `bot-${createdAt.epochMilliseconds.toString(36)}`;
    const tokenBytes = yield* random.randomBytes(TOKEN_ENTROPY_BYTES);
    const token = `${BOT_TOKEN_PREFIX}${Buffer.from(tokenBytes).toString("base64url")}`;
    const digest = yield* digestToken(token);
    const record = decodeBotCredentialRecord({
      id,
      name: input.name,
      scope: input.scope,
      digest,
      createdAt: DateTime.formatIso(createdAt),
      revokedAt: null,
    });
    yield* Ref.update(recordsRef, (records) => [...records, record]);
    yield* persist();
    return { record, token };
  });

  const revoke = Effect.fn("BotCredentialStore.revoke")(function* (id: BotCredentialId) {
    const now = DateTime.toUtc(yield* DateTime.now);
    let changed = false;
    yield* Ref.update(recordsRef, (records) =>
      records.map((record) => {
        if (record.id !== id || record.revokedAt !== null) return record;
        changed = true;
        return { ...record, revokedAt: now };
      }),
    );
    if (changed) yield* persist();
    return changed;
  });

  const list = Effect.fn("BotCredentialStore.list")(function* () {
    const records = yield* Ref.get(recordsRef);
    return records.map(
      ({ id, name, scope, createdAt, revokedAt }) =>
        ({ id, name, scope, createdAt, revokedAt }) satisfies BotCredentialListEntry,
    );
  });

  const verify = Effect.fn("BotCredentialStore.verify")(function* (token: string) {
    if (!token.startsWith(BOT_TOKEN_PREFIX)) {
      return yield* new BotCredentialUnknownError();
    }
    const digest = yield* digestToken(token);
    const records = yield* Ref.get(recordsRef);
    const record = records.find((entry) => entry.digest === digest);
    if (record === undefined) return yield* new BotCredentialUnknownError();
    if (record.revokedAt !== null) return yield* new BotCredentialRevokedError();
    return {
      id: record.id,
      name: record.name,
      scope: record.scope,
      subject: `${BOT_CREDENTIAL_SUBJECT_PREFIX}${record.id}` as const,
    } satisfies VerifiedBotCredential;
  });

  return BotCredentialStore.of({
    mint,
    revoke,
    list,
    verify,
    reload: load,
  });
});

export const layer = Layer.effect(BotCredentialStore, make);

export const layerMemory = Layer.effect(
  BotCredentialStore,
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const recordsRef = yield* Ref.make<ReadonlyArray<BotCredentialRecord>>([]);
    const testPepper = Buffer.from("test-bot-pepper-32-bytes-long!!!!");

    const digestToken = (token: string) =>
      Effect.sync(() => NodeCrypto.createHmac("sha256", testPepper).update(token).digest("hex"));

    const mint = Effect.fn("BotCredentialStore.mint")(function* (input: {
      readonly name: string;
      readonly scope: BotCredentialScope;
    }) {
      const createdAt = DateTime.toUtc(yield* DateTime.now);
      const id = `bot-${createdAt.epochMilliseconds.toString(36)}`;
      const tokenBytes = yield* random.randomBytes(TOKEN_ENTROPY_BYTES);
      const token = `${BOT_TOKEN_PREFIX}${Buffer.from(tokenBytes).toString("base64url")}`;
      const digest = yield* digestToken(token);
      const record = decodeBotCredentialRecord({
        id,
        name: input.name,
        scope: input.scope,
        digest,
        createdAt: DateTime.formatIso(createdAt),
        revokedAt: null,
      });
      yield* Ref.update(recordsRef, (records) => [...records, record]);
      return { record, token };
    });

    const revoke = Effect.fn("BotCredentialStore.revoke")(function* (id: BotCredentialId) {
      const now = DateTime.toUtc(yield* DateTime.now);
      let changed = false;
      yield* Ref.update(recordsRef, (records) =>
        records.map((record) => {
          if (record.id !== id || record.revokedAt !== null) return record;
          changed = true;
          return { ...record, revokedAt: now };
        }),
      );
      return changed;
    });

    const list = Effect.fn("BotCredentialStore.list")(function* () {
      const records = yield* Ref.get(recordsRef);
      return records.map(
        ({ id, name, scope, createdAt, revokedAt }) =>
          ({ id, name, scope, createdAt, revokedAt }) satisfies BotCredentialListEntry,
      );
    });

    const verify = Effect.fn("BotCredentialStore.verify")(function* (token: string) {
      if (!token.startsWith(BOT_TOKEN_PREFIX)) {
        return yield* new BotCredentialUnknownError();
      }
      const digest = yield* digestToken(token);
      const records = yield* Ref.get(recordsRef);
      const record = records.find((entry) => entry.digest === digest);
      if (record === undefined) return yield* new BotCredentialUnknownError();
      if (record.revokedAt !== null) return yield* new BotCredentialRevokedError();
      return {
        id: record.id,
        name: record.name,
        scope: record.scope,
        subject: `${BOT_CREDENTIAL_SUBJECT_PREFIX}${record.id}` as const,
      } satisfies VerifiedBotCredential;
    });

    const reload = Effect.fn("BotCredentialStore.reload")(function* () {});

    return BotCredentialStore.of({
      mint,
      revoke,
      list,
      verify,
      reload,
    });
  }),
);
