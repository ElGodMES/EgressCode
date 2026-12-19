import type { ProviderInstanceEnvironment } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { expandHomeVariable } from "./pathExpansion.ts";

export type SourceControlAgentEnvironment = Readonly<Record<string, Redacted.Redacted<string>>>;

const GITHUB_TOKEN_ENV_NAMES = new Set(["GH_TOKEN", "GITHUB_TOKEN"]);

/**
 * Applies session-scoped source-control CLI variables to a cloned local-process environment.
 * Preserves any GH_TOKEN or GITHUB_TOKEN already set on the host/provider (case-insensitively
 * on Windows) and keeps values Redacted until this final local-process boundary.
 */
export const mergeSourceControlAgentEnvironment = (
  baseEnv: NodeJS.ProcessEnv,
  sourceControlEnvironment: SourceControlAgentEnvironment | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  if (!sourceControlEnvironment) {
    return baseEnv;
  }
  const entries = Object.entries(sourceControlEnvironment);
  if (entries.length === 0) {
    return baseEnv;
  }

  const windows = platform === "win32";
  const hasEntry = (name: string) => {
    const target = windows ? name.toUpperCase() : name;
    return Object.entries(baseEnv).some(([existingKey, existingValue]) => {
      if (existingValue === undefined || existingValue.trim().length === 0) return false;
      return (windows ? existingKey.toUpperCase() : existingKey) === target;
    });
  };
  const hasConfiguredGitHubToken = hasEntry("GH_TOKEN") || hasEntry("GITHUB_TOKEN");

  let next: NodeJS.ProcessEnv | undefined;
  for (const [name, redacted] of entries) {
    const normalizedName = windows ? name.toUpperCase() : name;
    if (GITHUB_TOKEN_ENV_NAMES.has(normalizedName.toUpperCase()) && hasConfiguredGitHubToken) {
      continue;
    }
    if (hasEntry(name)) {
      continue;
    }
    const value = Redacted.value(redacted);
    if (value.trim().length === 0) {
      continue;
    }
    next ??= { ...baseEnv };
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === normalizedName) delete next[inherited];
      }
    }
    next[normalizedName] = value;
  }
  return next ?? baseEnv;
};

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  if (!environment || environment.length === 0) {
    return baseEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const variable of environment) {
    // An unresolved secret reference carries no value; the registry resolves it for the provider.
    if (typeof variable.value !== "string") continue;
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});
