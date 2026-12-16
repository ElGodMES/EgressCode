import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  protectedGeminiCredentials,
  protectedOpenAICredentials,
  type OpenAIKeySource,
} from "./OpenAICredentialProtection.ts";

export const make = Effect.fn("ProviderCredentialStore.make")(function* (
  driver: string,
  bindingId: string,
  keySource?: OpenAIKeySource,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  // Hash the tuple so arbitrary bindings cannot escape or exceed a filename.
  const bindingHash = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(`${driver.length}:${driver}${bindingId}`))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  const key = `provider-auth-${bindingHash}`;
  const binding = { owner: "ec" as const, key };
  if (driver === "openai") {
    return { binding, ...protectedOpenAICredentials(secrets, key, keySource) };
  }
  if (driver === "gemini") {
    return { binding, ...protectedGeminiCredentials(secrets, key, keySource) };
  }
  return {
    binding,
    get: secrets.get(key),
    set: (credentials: Uint8Array) => secrets.set(key, credentials),
    remove: secrets.remove(key),
  };
});
