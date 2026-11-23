import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(ecHome: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(ecHome)) {
    return Option.none();
  }
  const trimmed = ecHome.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly isDevelopment?: boolean;
  readonly joinPath: JoinPath;
  readonly ecHome: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.ecHome), () =>
    input.joinPath(input.homeDirectory, ".ec"),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly ecHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.ecHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
