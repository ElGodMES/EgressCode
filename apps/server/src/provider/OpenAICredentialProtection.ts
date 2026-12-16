// The native keyring adapter also supports an operator-mounted key outside the server state directory.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { SecretStoreSecureError, type ServerSecretStore } from "../auth/ServerSecretStore.ts";

const openAIMagic = Buffer.from("EC-OpenAI\x01");
const geminiMagic = Buffer.from("EC-Gemini\x01");
const nonceBytes = 12;
const tagBytes = 16;
const legacyRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      apiKey: Schema.NonEmptyString,
      verifiedAt: Schema.String,
    }),
  ),
);
const requireExternal = NodeModule.createRequire(import.meta.url);
// Serialize first-use key creation and legacy migration with replacement and logout across host handles.
const openAILock = Semaphore.makeUnsafe(1);
const geminiLock = Semaphore.makeUnsafe(1);

export type OpenAIKeySource = (account: string, create: boolean) => Promise<Uint8Array>;

function makeSystemKeySource(options: {
  readonly envVar: string;
  readonly keyringService: string;
  readonly label: string;
}): OpenAIKeySource {
  return async (account, create) => {
    const path = process.env[options.envVar];
    if (path !== undefined) {
      const hex = (await NodeFSP.readFile(path, "utf8")).trim();
      if (!/^[a-fA-F0-9]{64}$/.test(hex)) {
        throw new Error(`Invalid ${options.label} encryption key file`);
      }
      return Buffer.from(hex, "hex");
    }
    const { AsyncEntry } = requireExternal("@napi-rs/keyring") as typeof import("@napi-rs/keyring");
    const entry = new AsyncEntry(options.keyringService, account);
    // Some native bindings return null for a missing entry and number[] for saved bytes.
    const existing = await entry.getSecret();
    if (existing != null) return Buffer.from(existing);
    if (!create) throw new Error(`Missing ${options.label} encryption key`);
    const key = NodeCrypto.randomBytes(32);
    await entry.setSecret(key);
    const saved = await entry.getSecret();
    if (!saved || !key.equals(Buffer.from(saved))) {
      throw new Error(`Could not persist ${options.label} encryption key`);
    }
    return key;
  };
}

const systemKey = makeSystemKeySource({
  envVar: "ECCODE_OPENAI_KEY_FILE",
  keyringService: "Egress Code OpenAI",
  label: "OpenAI",
});

const geminiSystemKey = makeSystemKeySource({
  envVar: "ECCODE_GEMINI_KEY_FILE",
  keyringService: "Egress Code Gemini",
  label: "Gemini",
});

export const OpenAIKeySource = Context.Reference<OpenAIKeySource>(
  "ec/provider/OpenAICredentialProtection/KeySource",
  { defaultValue: () => systemKey },
);

export const GeminiKeySource = Context.Reference<OpenAIKeySource>(
  "ec/provider/GeminiCredentialProtection/KeySource",
  { defaultValue: () => geminiSystemKey },
);

function makeProtectedCredentials(options: {
  readonly secrets: ServerSecretStore["Service"];
  readonly binding: string;
  readonly source: OpenAIKeySource;
  readonly magic: Buffer;
  readonly resource: string;
  readonly envVar: string;
  readonly allowLegacyJson: boolean;
  readonly lock: Semaphore.Semaphore;
}) {
  const { secrets, binding, source, magic, resource, envVar, allowLegacyJson, lock } = options;
  const account = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([secrets.directory, binding]))
    .digest("hex");
  const aad = Buffer.concat([magic, Buffer.from(binding)]);
  const failure = () =>
    new SecretStoreSecureError({
      resource,
      cause: new Error(`Check the system keyring or ${envVar}.`),
    });
  const encrypt = (value: Uint8Array) =>
    Effect.tryPromise({
      try: async () => {
        const key = await source(account, true);
        const nonce = NodeCrypto.randomBytes(nonceBytes);
        const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(aad);
        return Buffer.concat([
          magic,
          nonce,
          cipher.update(value),
          cipher.final(),
          cipher.getAuthTag(),
        ]);
      },
      catch: failure,
    });
  const save = (value: Uint8Array) =>
    encrypt(value).pipe(Effect.flatMap((bytes) => secrets.set(binding, bytes)));
  return {
    get: lock.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* secrets.get(binding);
        if (Option.isNone(stored)) return stored;
        const bytes = Buffer.from(stored.value);
        if (allowLegacyJson && bytes[0] === 0x7b) {
          // The only previous format was a JSON object. Persist protection before releasing it.
          yield* legacyRecord(bytes.toString("utf8")).pipe(Effect.mapError(failure));
          yield* save(bytes);
          return Option.some<Uint8Array>(bytes);
        }
        return yield* Effect.tryPromise({
          try: async () => {
            if (
              !bytes.subarray(0, magic.length).equals(magic) ||
              bytes.length < magic.length + nonceBytes + tagBytes
            ) {
              throw new Error("Invalid encrypted record");
            }
            const start = magic.length + nonceBytes;
            const key = await source(account, false);
            const decipher = NodeCrypto.createDecipheriv(
              "aes-256-gcm",
              key,
              bytes.subarray(magic.length, start),
              { authTagLength: tagBytes },
            );
            decipher.setAAD(aad);
            decipher.setAuthTag(bytes.subarray(-tagBytes));
            return Option.some<Uint8Array>(
              Buffer.concat([decipher.update(bytes.subarray(start, -tagBytes)), decipher.final()]),
            );
          },
          catch: failure,
        });
      }),
    ),
    set: (value: Uint8Array) => lock.withPermits(1)(save(value)),
    remove: lock.withPermits(1)(secrets.remove(binding)),
  };
}

export function protectedOpenAICredentials(
  secrets: ServerSecretStore["Service"],
  binding: string,
  source: OpenAIKeySource = systemKey,
) {
  return makeProtectedCredentials({
    secrets,
    binding,
    source,
    magic: openAIMagic,
    resource: "OpenAI API credential",
    envVar: "ECCODE_OPENAI_KEY_FILE",
    allowLegacyJson: true,
    lock: openAILock,
  });
}

export function protectedGeminiCredentials(
  secrets: ServerSecretStore["Service"],
  binding: string,
  source: OpenAIKeySource = geminiSystemKey,
) {
  return makeProtectedCredentials({
    secrets,
    binding,
    source,
    magic: geminiMagic,
    resource: "Gemini API credential",
    envVar: "ECCODE_GEMINI_KEY_FILE",
    allowLegacyJson: false,
    lock: geminiLock,
  });
}
