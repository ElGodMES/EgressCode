// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs synchronously during pre-ready startup before Effect FileSystem is available.
import * as NodeFS from "node:fs";
import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(t3Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(t3Home)) {
    return Option.none();
  }
  const trimmed = t3Home.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

function isExistingDirectory(path: string): boolean {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly isDevelopment?: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.t3Home), () => {
    const stateSubdir = input.isDevelopment ? "dev" : "userdata";
    const next = input.joinPath(input.homeDirectory, ".ec");
    const previous = input.joinPath(input.homeDirectory, ".t3");
    if (
      !isExistingDirectory(input.joinPath(next, stateSubdir)) &&
      isExistingDirectory(input.joinPath(previous, stateSubdir))
    ) {
      return previous;
    }
    return next;
  });
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.t3Home));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
