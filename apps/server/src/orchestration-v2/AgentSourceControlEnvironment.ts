// @effect-diagnostics-next-line nodeBuiltinImport:off -- per-process random HMAC key keeps in-memory fingerprints non-invertible.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { SourceControlAgentEnvironment } from "@egresscode/provider-core/server/instanceEnvironment";

import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";

export const EMPTY_AGENT_SOURCE_CONTROL_ENVIRONMENT: SourceControlAgentEnvironment = {};

function hasConfiguredAccountRule(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const hosts = Reflect.get(raw, "hosts");
  if (hosts === null || typeof hosts !== "object") return false;
  for (const entry of Object.values(hosts)) {
    if (entry === null || typeof entry !== "object") continue;
    if (Reflect.get(entry, "enabled") === false) continue;
    const account = Reflect.get(entry, "account");
    if (typeof account === "string" && account.trim().length > 0) return true;
    const owners = Reflect.get(entry, "owners");
    if (owners !== null && typeof owners === "object" && Object.keys(owners).length > 0) {
      return true;
    }
    const repositories = Reflect.get(entry, "repositories");
    if (
      repositories !== null &&
      typeof repositories === "object" &&
      Object.keys(repositories).length > 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes an in-memory, non-invertible HMAC fingerprint for reuse comparisons so raw tokens
 * are never retained outside the local child-process boundary.
 */
export function fingerprintAgentSourceControlEnvironment(
  environment: SourceControlAgentEnvironment,
  hmacKey: Buffer,
): string | null {
  const entries = Object.entries(environment);
  if (entries.length === 0) return null;
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const hmac = NodeCrypto.createHmac("sha256", hmacKey);
  for (const [name, redacted] of entries) {
    const value = Redacted.value(redacted);
    hmac.update(String(Buffer.byteLength(name, "utf8")));
    hmac.update(":");
    hmac.update(name, "utf8");
    hmac.update("=");
    hmac.update(String(Buffer.byteLength(value, "utf8")));
    hmac.update(":");
    hmac.update(value, "utf8");
    hmac.update(";");
  }
  return hmac.digest("hex");
}

export interface AgentSourceControlEnvironmentShape {
  readonly resolve: (cwd: string) => Effect.Effect<SourceControlAgentEnvironment>;
  readonly fingerprint: (environment: SourceControlAgentEnvironment) => string | null;
}

export class AgentSourceControlEnvironment extends Context.Service<
  AgentSourceControlEnvironment,
  AgentSourceControlEnvironmentShape
>()("ec/orchestration-v2/AgentSourceControlEnvironment") {}

export const layer: Layer.Layer<AgentSourceControlEnvironment> = Layer.effect(
  AgentSourceControlEnvironment,
  Effect.gen(function* () {
    const drivers = yield* Effect.serviceOption(SourceControlBuiltInDrivers.SourceControlDrivers);
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const hmacKey = NodeCrypto.randomBytes(32);

    const resolve = Effect.fnUntraced(function* (cwd: string) {
      if (Option.isNone(drivers)) return EMPTY_AGENT_SOURCE_CONTROL_ENVIRONMENT;
      const eligible = drivers.value.filter(
        (entry) => entry.instance.agentEnvironment !== undefined,
      );
      if (eligible.length === 0) return EMPTY_AGENT_SOURCE_CONTROL_ENVIRONMENT;

      let active = eligible;
      if (Option.isSome(serverSettings)) {
        const settings = yield* serverSettings.value.getSettings.pipe(Effect.option);
        if (Option.isNone(settings)) return EMPTY_AGENT_SOURCE_CONTROL_ENVIRONMENT;
        active = eligible.filter((entry) =>
          hasConfiguredAccountRule(settings.value.sourceControlHosts[entry.driver.kind]),
        );
        // Fast path: skip spawning git or gh when no host account rule is configured.
        if (active.length === 0) return EMPTY_AGENT_SOURCE_CONTROL_ENVIRONMENT;
      }

      const merged: Record<string, Redacted.Redacted<string>> = {};
      for (const entry of active) {
        const resolveDriver = entry.instance.agentEnvironment;
        if (resolveDriver === undefined) continue;
        const next = yield* resolveDriver(cwd).pipe(
          Effect.catchCause(() => Effect.succeed(EMPTY_AGENT_SOURCE_CONTROL_ENVIRONMENT)),
        );
        for (const [name, value] of Object.entries(next)) {
          if (!Object.hasOwn(merged, name)) {
            merged[name] = value;
          }
        }
      }
      return Object.keys(merged).length === 0 ? EMPTY_AGENT_SOURCE_CONTROL_ENVIRONMENT : merged;
    });

    return AgentSourceControlEnvironment.of({
      resolve,
      fingerprint: (environment) => fingerprintAgentSourceControlEnvironment(environment, hmacKey),
    });
  }),
);
