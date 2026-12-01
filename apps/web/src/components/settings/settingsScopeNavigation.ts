import type { SearchMiddleware } from "@tanstack/react-router";

import { validateSettingsScopeSearch, type SettingsScopeSearch } from "./settingsScope";

const DERIVED_MACHINE_BY_RAW_SEARCH = new WeakMap<
  Record<string, unknown>,
  { readonly derivedMachine: string; readonly rawEnvironmentId: string }
>();

export function validateSettingsRouteSearch(raw: Record<string, unknown>) {
  const rawEnvironmentId =
    typeof raw.environmentId === "string" && raw.machine === undefined && raw.project === undefined
      ? raw.environmentId
      : undefined;
  const validated = validateSettingsScopeSearch(
    rawEnvironmentId !== undefined ? { ...raw, machine: rawEnvironmentId } : raw,
  );
  if (rawEnvironmentId !== undefined && typeof validated.machine === "string") {
    DERIVED_MACHINE_BY_RAW_SEARCH.set(raw, {
      derivedMachine: validated.machine,
      rawEnvironmentId,
    });
  } else {
    DERIVED_MACHINE_BY_RAW_SEARCH.delete(raw);
  }
  return validated;
}

export function getDerivedSettingsRouteMachine(raw: Record<string, unknown>): string | undefined {
  const entry = DERIVED_MACHINE_BY_RAW_SEARCH.get(raw);
  return entry !== undefined &&
    raw.machine === entry.derivedMachine &&
    raw.environmentId === entry.rawEnvironmentId
    ? entry.derivedMachine
    : undefined;
}

const SCOPE_KEYS = [
  "project",
  "machine",
  "checkout",
] as const satisfies readonly (keyof SettingsScopeSearch)[];
const TARGET_INPUT_KEYS = [...SCOPE_KEYS, "environmentId"];

export const retainSettingsScope: SearchMiddleware<SettingsScopeSearch> = ({ search, next }) => {
  const result = next(search);
  if (TARGET_INPUT_KEYS.some((key) => Object.hasOwn(result, key))) return result;
  const previousScope = Object.fromEntries(
    SCOPE_KEYS.filter((key) => search[key] !== undefined).map((key) => [key, search[key]]),
  );
  return { ...previousScope, ...result };
};
