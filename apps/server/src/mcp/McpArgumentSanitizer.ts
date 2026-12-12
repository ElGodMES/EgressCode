// @effect-diagnostics nodeBuiltinImport:off - Uses realpathSync.native for Windows mapped-drive/UNC canonical identity and path.win32/posix synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@egresscode/shared/HostProcess";

import { MAX_BATCH_READ_SLICES, MAX_READ_LINES } from "./toolkits/workspace/limits.ts";

export type McpSanitizerCoercionKind =
  | "cursor_number_to_string"
  | "path_normalized"
  | "read_end_line_clamped"
  | "read_end_line_normalized"
  | "root_alias_canonicalized"
  | "root_casing_canonicalized"
  | "root_inferred_from_abs_path"
  | "root_subpath_split"
  | "search_file_glob_alias";

export interface McpSanitizerRootContext {
  readonly defaultRoot?: string | undefined;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly nativeIdentityByAllowedRoot?: ReadonlyMap<string, string> | undefined;
  readonly resolveNativeIdentity?: ((candidatePath: string) => string | undefined) | undefined;
  readonly hasGitEntry?: ((candidatePath: string) => boolean) | undefined;
  readonly worktreeConfinementRoot?: string | undefined;
  readonly isAllowedSpillReadPath?: ((sanitizedPath: string) => boolean) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export type SanitizedToolArgs<T> =
  T extends ReadonlyArray<unknown>
    ? T
    : T extends Record<string, unknown>
      ? Record<string, unknown>
      : T;

export interface McpSanitizerResult<T = unknown> {
  readonly args: T;
  readonly coercions: ReadonlyArray<McpSanitizerCoercionKind>;
}

interface PathMode {
  readonly platform: NodeJS.Platform;
  readonly hasWindowsAllowedRoot: boolean;
  readonly hasOnlyPosixAllowedRoots: boolean;
}

interface MatchedAllowedRoot {
  readonly canonicalRoot: string;
  readonly relativeSubpath: string;
  readonly matchLength: number;
  readonly viaAlias: boolean;
  readonly isWindowsRoot: boolean;
}

const SINGLE_PATH_TOOLS = new Set([
  "ec_ws_map",
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_ws_replace",
]);

const ROOT_ONLY_TOOLS = new Set(["ec_ws_recent"]);
// Read-only tools that may take their root from an absolute path; ec_ws_replace never does.
const ROOT_INFERRING_READ_TOOLS = new Set(["ec_ws_search", "ec_ws_map", "ec_ws_symbols"]);
const VERIFY_CWD_TOOLS = new Set(["ec_verify", "ec_verify_diff"]);
const STRING_CURSOR_TOOLS = new Set([
  "ec_ws_map",
  "ec_ws_search",
  "ec_diff",
  "ec_verify",
  "pull_request_list",
  "pull_request_read",
]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stripOuterQuotesAndTrim = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1).trim();
      if (inner.length > 0) {
        return inner;
      }
    }
  }
  return trimmed;
};

const isExplicitWindowsShape = (value: string): boolean =>
  (value.includes("\\") && (!value.startsWith("/") || /^[/\\]{2}/.test(value))) ||
  /^[a-zA-Z]:/.test(value) ||
  /^\/[a-zA-Z]:([/\\]|$)/.test(value) ||
  /^\/\/\?\//.test(value) ||
  /^\/{2,}[^/]+\/[^/]+/.test(value);

const shouldUseWinPath = (unquoted: string, mode: PathMode): boolean => {
  if (isExplicitWindowsShape(unquoted)) return true;
  if (
    /^\/[a-zA-Z]([/\\]|$)/.test(unquoted) &&
    !mode.hasOnlyPosixAllowedRoots &&
    (mode.platform === "win32" || mode.hasWindowsAllowedRoot)
  ) {
    return true;
  }
  if (mode.platform === "win32" && !mode.hasOnlyPosixAllowedRoots) {
    return true;
  }
  return false;
};

export const isAbsoluteBuildHintInput = (raw: string): boolean => {
  const unquoted = stripOuterQuotesAndTrim(raw);
  if (unquoted.length === 0 || unquoted.startsWith("~") || unquoted.includes("\0")) {
    return false;
  }
  if (unquoted.startsWith("//")) {
    return /^\/\/\?\//.test(unquoted) || /^\/\/[^/]+\/[^/]+/.test(unquoted);
  }
  if (unquoted.startsWith("\\\\")) {
    return /^\\\\\?\\/.test(unquoted) || /^\\\\[^\\]+\\[^\\]+/.test(unquoted);
  }
  if (/^[a-zA-Z]:/.test(unquoted)) {
    return /^[a-zA-Z]:[/\\]/.test(unquoted);
  }
  if (/^\/[a-zA-Z]:/.test(unquoted)) {
    return /^\/[a-zA-Z]:[/\\]/.test(unquoted);
  }
  return unquoted.startsWith("/");
};

const isAbsoluteLikePath = (unquoted: string, mode: PathMode): boolean => {
  if (unquoted.length === 0) return false;
  if (/^[a-zA-Z]:([/\\]|$)/.test(unquoted)) return true;
  if (/^[/\\]{2}/.test(unquoted)) return true;
  if (unquoted.startsWith("/")) return true;
  if (mode.platform === "win32" && unquoted.startsWith("\\")) return true;
  return false;
};

const preprocessWinPathToSlashes = (raw: string): string => {
  let value = stripOuterQuotesAndTrim(raw);
  if (value.length === 0) return value;

  const canUseMsysPrefix = value.startsWith("/");
  value = value.replaceAll("\\", "/");
  if (/^\/{2,}/.test(value)) {
    value = `//${value.replace(/^\/+/, "").replace(/\/+/g, "/")}`;
  } else {
    value = value.replace(/\/+/g, "/");
  }

  if (/^\/\/\?\/UNC\//i.test(value)) {
    value = `//${value.slice("//?/UNC/".length)}`;
  } else if (/^\/\/\?\/([a-zA-Z]:)(\/|$)/.test(value)) {
    value = value.slice("//?/".length);
  }

  if (/^\/([a-zA-Z]):(\/|$)/.test(value)) {
    value = value.slice(1);
  }

  const msysMatch = canUseMsysPrefix ? /^\/([a-zA-Z])(\/.*)?$/.exec(value) : null;
  if (msysMatch !== null) {
    value = `${msysMatch[1]!.toUpperCase()}:${msysMatch[2] ?? "/"}`;
  }

  const driveMatch = /^([a-zA-Z]):(.*)$/.exec(value);
  if (driveMatch !== null) {
    value = `${driveMatch[1]!.toUpperCase()}:${driveMatch[2]!}`;
  }

  return value;
};

export const sanitizeWinPath = (raw: string): string => {
  const pre = preprocessWinPathToSlashes(raw);
  if (pre.length === 0) return pre;
  // Bare drive (`C:`) would otherwise become `C:.` under path.win32.normalize.
  if (/^[A-Z]:$/.test(pre)) return pre;

  let normalized = NodePath.win32.normalize(pre);
  if (!/^[A-Z]:\\$/.test(normalized)) {
    const stripped = normalized.replace(/\\+$/, "");
    if (stripped.length > 0) {
      normalized = stripped;
    }
  }
  return normalized;
};

const sanitizePosixPath = (raw: string): string => {
  const value = stripOuterQuotesAndTrim(raw);
  if (value.length === 0) return value;
  const collapsed = value.replace(/\/+/g, "/");
  const normalized = NodePath.posix.normalize(collapsed);
  if (normalized !== "/") {
    const stripped = normalized.replace(/\/+$/, "");
    if (stripped.length > 0) return stripped;
  }
  return normalized;
};

const toSlashForm = (value: string, isWin: boolean): string => {
  const normalized = isWin ? sanitizeWinPath(value) : sanitizePosixPath(value);
  return isWin ? normalized.replaceAll("\\", "/") : normalized;
};

const preprocessHostPath = (raw: string, mode: PathMode): { pre: string; isWin: boolean } => {
  const unquoted = stripOuterQuotesAndTrim(raw);
  const isWin = shouldUseWinPath(unquoted, mode);
  if (isWin) {
    return { pre: preprocessWinPathToSlashes(raw), isWin: true };
  }
  return { pre: unquoted.replace(/[/\\]+/g, "/"), isWin: false };
};

const hasUnmatchedPathQuote = (path: string): boolean => /^['"]|['"]$/.test(path);

const isAbsoluteHostPath = ({ pre, isWin }: ReturnType<typeof preprocessHostPath>): boolean =>
  !hasUnmatchedPathQuote(pre) &&
  (isWin ? /^(?:[A-Z]:\/|\/\/[^/?]+\/[^/]+)/.test(pre) : pre.startsWith("/"));

const anchorRelativeWorkspacePath = (
  raw: string,
  context: McpSanitizerRootContext | undefined,
  mode: PathMode,
  coercions: Set<McpSanitizerCoercionKind>,
): string => {
  const checkout = context?.worktreeConfinementRoot?.trim() || context?.defaultRoot?.trim();
  if (!checkout) return raw;

  const relative = stripOuterQuotesAndTrim(raw);
  if (
    relative.length === 0 ||
    hasUnmatchedPathQuote(relative) ||
    relative.startsWith("~") ||
    relative.includes("\0") ||
    isAbsoluteLikePath(relative, mode) ||
    /^[a-zA-Z]:|^\\/.test(relative) ||
    hasDotDotSegment(relative.replaceAll("\\", "/"))
  ) {
    return raw;
  }

  const base = preprocessHostPath(checkout, mode);
  if (!isAbsoluteHostPath(base)) return raw;
  const path = base.isWin ? NodePath.win32 : NodePath.posix;
  coercions.add("path_normalized");
  return path.join(base.pre, relative.replaceAll("\\", "/"));
};

const sanitizeHostPath = (raw: string, mode: PathMode): { value: string; isWin: boolean } => {
  const unquoted = stripOuterQuotesAndTrim(raw);
  const isWin = shouldUseWinPath(unquoted, mode);
  return {
    value: isWin ? sanitizeWinPath(raw) : sanitizePosixPath(raw.replaceAll("\\", "/")),
    isWin,
  };
};

const sanitizeRelativePath = (raw: string): string => {
  const unquoted = stripOuterQuotesAndTrim(raw);
  if (unquoted.length === 0) return unquoted;
  const normalized = unquoted.replaceAll("\\", "/").replace(/\/+/g, "/");
  if (normalized.length > 1 && normalized.endsWith("/")) {
    const stripped = normalized.replace(/\/+$/, "");
    return stripped.length > 0 ? stripped : normalized;
  }
  return normalized;
};

const hasDotDotSegment = (slashPath: string): boolean => slashPath.split("/").includes("..");

const trimNonRootTrailingSlash = (slashPath: string): string => {
  if (slashPath === "/" || /^[a-zA-Z]:\/$/.test(slashPath)) return slashPath;
  const stripped = slashPath.replace(/\/+$/, "");
  return stripped.length > 0 ? stripped : slashPath;
};

const matchPrefixOnBoundary = (
  preCandidate: string,
  rootSlash: string,
  caseInsensitive: boolean,
): { matched: boolean; escaped: boolean; relative: string } => {
  const rootTrimmed = trimNonRootTrailingSlash(rootSlash);
  const candidateTrimmed = trimNonRootTrailingSlash(preCandidate);
  const cmpRoot = caseInsensitive ? rootTrimmed.toLowerCase() : rootTrimmed;
  const cmpCandidate = caseInsensitive ? candidateTrimmed.toLowerCase() : candidateTrimmed;

  if (cmpCandidate === cmpRoot) {
    return { matched: true, escaped: false, relative: "" };
  }

  const prefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  if (!cmpCandidate.startsWith(prefix)) {
    return { matched: false, escaped: false, relative: "" };
  }

  const rawRelative = candidateTrimmed.slice(prefix.length);
  const stack: string[] = [];
  for (const segment of rawRelative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) {
        return { matched: false, escaped: true, relative: "" };
      }
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return { matched: true, escaped: false, relative: stack.join("/") };
};

export const resolveNativePathIdentity = (candidatePath: string): string | undefined => {
  try {
    const nativePath = NodeFS.realpathSync.native(candidatePath);
    return isExplicitWindowsShape(nativePath)
      ? sanitizeWinPath(nativePath)
      : sanitizePosixPath(nativePath);
  } catch {
    return undefined;
  }
};

const getEffectiveAllowedRoots = (
  context: McpSanitizerRootContext | undefined,
): ReadonlyArray<string> => {
  if (context === undefined) return [];
  if (
    context.worktreeConfinementRoot !== undefined &&
    context.worktreeConfinementRoot.trim().length > 0
  ) {
    return [context.worktreeConfinementRoot];
  }
  if (context.allowedRoots.length > 0) return context.allowedRoots;
  if (context.defaultRoot !== undefined && context.defaultRoot.trim().length > 0) {
    return [context.defaultRoot];
  }
  return [];
};

const buildPathMode = (
  context: McpSanitizerRootContext | undefined,
  effectiveRoots: ReadonlyArray<string>,
): PathMode => {
  const platform = context?.platform ?? HostProcess.Platform.defaultValue();
  const hasWindowsAllowedRoot = effectiveRoots.some((root) => isExplicitWindowsShape(root));
  const hasOnlyPosixAllowedRoots =
    effectiveRoots.length > 0 && effectiveRoots.every((root) => !isExplicitWindowsShape(root));
  return { platform, hasWindowsAllowedRoot, hasOnlyPosixAllowedRoots };
};

const pickBetterMatch = (
  current: MatchedAllowedRoot | undefined,
  candidate: MatchedAllowedRoot,
): MatchedAllowedRoot => {
  if (current === undefined) return candidate;
  if (candidate.matchLength > current.matchLength) return candidate;
  if (candidate.matchLength === current.matchLength && !candidate.viaAlias && current.viaAlias) {
    return candidate;
  }
  return current;
};

interface RootMatchOutcome {
  readonly match: MatchedAllowedRoot | undefined;
  readonly escaped: boolean;
}

const resolveAllowedRootIdentity = (
  allowedRoot: string,
  context: McpSanitizerRootContext | undefined,
): string | undefined => {
  const fromMap = context?.nativeIdentityByAllowedRoot?.get(allowedRoot);
  if (fromMap !== undefined) return fromMap;
  if (context?.resolveNativeIdentity !== undefined) {
    return context.resolveNativeIdentity(allowedRoot);
  }
  return undefined;
};

const matchCandidateAgainstRoots = (
  rawCandidate: string,
  effectiveRoots: ReadonlyArray<string>,
  context: McpSanitizerRootContext | undefined,
  mode: PathMode,
): RootMatchOutcome => {
  if (effectiveRoots.length === 0) return { match: undefined, escaped: false };

  const candidate = preprocessHostPath(rawCandidate, mode);
  const { pre } = candidate;
  if (!candidate.isWin && rawCandidate.includes("\\") && hasDotDotSegment(pre)) {
    return { match: undefined, escaped: true };
  }
  if (!isAbsoluteHostPath(candidate)) {
    const relative = candidate.isWin ? pre.replace(/^[A-Z]:/, "") : pre;
    return { match: undefined, escaped: hasDotDotSegment(relative) };
  }

  let best: MatchedAllowedRoot | undefined;
  let sawEscape = false;

  const preparedRoots = effectiveRoots.map((canonicalRoot) => {
    const isWindowsRoot = isExplicitWindowsShape(canonicalRoot);
    const directSlash = toSlashForm(canonicalRoot, isWindowsRoot);
    const rawIdentity = resolveAllowedRootIdentity(canonicalRoot, context);
    const identityIsWin = rawIdentity !== undefined && isExplicitWindowsShape(rawIdentity);
    const identitySlash =
      rawIdentity === undefined ? undefined : toSlashForm(rawIdentity, identityIsWin);
    return { canonicalRoot, isWindowsRoot, directSlash, identitySlash, identityIsWin };
  });

  // 1. Direct match and direct native-identity match on pre-normalized path.
  for (const root of preparedRoots) {
    const direct = matchPrefixOnBoundary(pre, root.directSlash, root.isWindowsRoot);
    if (direct.escaped) {
      sawEscape = true;
    } else if (direct.matched) {
      best = pickBetterMatch(best, {
        canonicalRoot: root.canonicalRoot,
        relativeSubpath: direct.relative,
        matchLength: trimNonRootTrailingSlash(root.directSlash).length,
        viaAlias: false,
        isWindowsRoot: root.isWindowsRoot,
      });
    }

    if (root.identitySlash !== undefined) {
      const viaId = matchPrefixOnBoundary(pre, root.identitySlash, root.identityIsWin);
      if (viaId.escaped) {
        sawEscape = true;
      } else if (viaId.matched) {
        best = pickBetterMatch(best, {
          canonicalRoot: root.canonicalRoot,
          relativeSubpath: viaId.relative,
          matchLength: trimNonRootTrailingSlash(root.identitySlash).length,
          viaAlias: true,
          isWindowsRoot: root.isWindowsRoot,
        });
      }
    }
  }

  // 2. Resolve candidate native identity (walking up missing ancestors) when no direct match hit.
  if (
    best === undefined &&
    !sawEscape &&
    !hasDotDotSegment(pre) &&
    context?.resolveNativeIdentity !== undefined
  ) {
    const sanitized = sanitizeHostPath(rawCandidate, mode);
    const pathImpl = sanitized.isWin ? NodePath.win32 : NodePath.posix;
    let current = sanitized.value;
    const popped: string[] = [];

    for (let depth = 0; depth < 64; depth += 1) {
      const resolved = context.resolveNativeIdentity(current);
      if (resolved !== undefined) {
        const resolvedIsWin = isExplicitWindowsShape(resolved);
        const resolvedBase = trimNonRootTrailingSlash(toSlashForm(resolved, resolvedIsWin));
        const suffix = popped.length > 0 ? [...popped].reverse().join("/") : "";
        const fullResolved =
          suffix.length === 0
            ? resolvedBase
            : resolvedBase.endsWith("/")
              ? `${resolvedBase}${suffix}`
              : `${resolvedBase}/${suffix}`;

        for (const root of preparedRoots) {
          const targets: ReadonlyArray<{ slash: string; caseInsensitive: boolean }> =
            root.identitySlash !== undefined
              ? [
                  { slash: root.identitySlash, caseInsensitive: root.identityIsWin },
                  { slash: root.directSlash, caseInsensitive: root.isWindowsRoot },
                ]
              : [{ slash: root.directSlash, caseInsensitive: root.isWindowsRoot }];

          for (const target of targets) {
            const matched = matchPrefixOnBoundary(
              fullResolved,
              target.slash,
              target.caseInsensitive,
            );
            if (matched.escaped) {
              sawEscape = true;
            } else if (matched.matched) {
              best = pickBetterMatch(best, {
                canonicalRoot: root.canonicalRoot,
                relativeSubpath: matched.relative,
                matchLength: trimNonRootTrailingSlash(target.slash).length,
                viaAlias: true,
                isWindowsRoot: root.isWindowsRoot,
              });
            }
          }
        }
        break;
      }

      const parent = pathImpl.dirname(current);
      if (parent === current) break;
      const base = pathImpl.basename(current);
      if (base.length > 0) popped.push(base);
      current = parent;
    }
  }

  if (best === undefined && hasDotDotSegment(pre)) {
    return { match: undefined, escaped: true };
  }

  return { match: best, escaped: sawEscape && best === undefined };
};

const joinSubpathWithRelative = (
  subpath: string,
  rawRelative: string,
  caseInsensitive: boolean,
): { ok: true; value: string } | { ok: false } => {
  const cleaned = sanitizeRelativePath(rawRelative).replace(/^(?:\.\/)+/, "");
  if (cleaned === "" || cleaned === ".") {
    return { ok: true, value: subpath };
  }

  const stack: string[] = [];
  for (const segment of cleaned.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return { ok: false };
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  const normalizedRel = stack.join("/");
  if (normalizedRel === "") return { ok: true, value: subpath };

  const cmpSub = caseInsensitive ? subpath.toLowerCase() : subpath;
  const cmpRel = caseInsensitive ? normalizedRel.toLowerCase() : normalizedRel;
  if (cmpRel === cmpSub || cmpRel.startsWith(`${cmpSub}/`)) {
    return { ok: true, value: normalizedRel };
  }
  return { ok: true, value: `${subpath}/${normalizedRel}` };
};

const combineCanonicalRootAndSubpath = (
  canonicalRoot: string,
  relativeSubpath: string,
  isWindowsRoot: boolean,
): string => {
  if (relativeSubpath.length === 0) return canonicalRoot;
  if (isWindowsRoot) {
    const winRel = relativeSubpath.replaceAll("/", "\\");
    return canonicalRoot.endsWith("\\")
      ? `${canonicalRoot}${winRel}`
      : `${canonicalRoot}\\${winRel}`;
  }
  return canonicalRoot.endsWith("/")
    ? `${canonicalRoot}${relativeSubpath}`
    : `${canonicalRoot}/${relativeSubpath}`;
};

const resolveNestedGitRepoRoot = (
  match: MatchedAllowedRoot,
  context: McpSanitizerRootContext | undefined,
): { readonly effectiveRoot: string; readonly remainingSubpath: string } | undefined => {
  if (match.relativeSubpath.length === 0 || context?.hasGitEntry === undefined) {
    return undefined;
  }
  const segments = match.relativeSubpath.split("/");
  for (let len = segments.length; len >= 1; len -= 1) {
    const candidateRoot = combineCanonicalRootAndSubpath(
      match.canonicalRoot,
      segments.slice(0, len).join("/"),
      match.isWindowsRoot,
    );
    if (context.hasGitEntry(candidateRoot)) {
      return {
        effectiveRoot: candidateRoot,
        remainingSubpath: segments.slice(len).join("/"),
      };
    }
  }
  return undefined;
};

const resolveEffectiveRootMatch = (
  match: MatchedAllowedRoot,
  context: McpSanitizerRootContext | undefined,
): { readonly effectiveRoot: string; readonly effectiveMatch: MatchedAllowedRoot } => {
  const nested = resolveNestedGitRepoRoot(match, context);
  if (nested === undefined) {
    return { effectiveRoot: match.canonicalRoot, effectiveMatch: match };
  }
  return {
    effectiveRoot: nested.effectiveRoot,
    effectiveMatch: { ...match, relativeSubpath: nested.remainingSubpath },
  };
};

export const matchPathAgainstAllowedRoots = (
  rawCandidate: string,
  context: McpSanitizerRootContext,
) => {
  const effectiveRoots = getEffectiveAllowedRoots(context);
  const mode = buildPathMode(context, effectiveRoots);
  const outcome = matchCandidateAgainstRoots(rawCandidate, effectiveRoots, context, mode);
  if (outcome.match === undefined) {
    return { match: undefined, escaped: outcome.escaped };
  }
  const m = outcome.match;
  return {
    match: {
      canonicalRoot: m.canonicalRoot,
      relativeSubpath: m.relativeSubpath,
      canonicalPath: combineCanonicalRootAndSubpath(
        m.canonicalRoot,
        m.relativeSubpath,
        m.isWindowsRoot,
      ),
      viaAlias: m.viaAlias,
      isWindowsRoot: m.isWindowsRoot,
    },
    escaped: false,
  };
};

const sanitizePathArray = (
  rawArray: ReadonlyArray<unknown>,
  subpath: string | undefined,
  caseInsensitive: boolean,
  coercions: Set<McpSanitizerCoercionKind>,
): { value: ReadonlyArray<unknown>; changed: boolean } => {
  let changed = false;
  const next = rawArray.map((item) => {
    if (typeof item !== "string") return item;
    const unquoted = stripOuterQuotesAndTrim(item);
    if (/^[a-zA-Z]:|^[/\\]{2}|^\//.test(unquoted)) {
      return item;
    }
    const cleaned = sanitizeRelativePath(item);
    if (subpath !== undefined && subpath.length > 0) {
      const joined = joinSubpathWithRelative(subpath, cleaned, caseInsensitive);
      if (joined.ok) {
        if (joined.value !== item) {
          changed = true;
          if (cleaned !== item) coercions.add("path_normalized");
        }
        return joined.value;
      }
    }
    if (cleaned !== item) {
      changed = true;
      coercions.add("path_normalized");
    }
    return cleaned;
  });
  return { value: changed ? next : rawArray, changed };
};

const MAX_READ_PATH_CHARS = 1_000;
const MAX_READ_SYMBOL_CHARS = 256;
const MAX_READ_CONTEXT_LINES = 20;

const isPositiveSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

const READ_SINGLE_ONLY_KEYS = [
  "path",
  "symbol",
  "start_line",
  "startLine",
  "StartLine",
  "end_line",
  "endLine",
  "EndLine",
  "max_lines",
  "maxLines",
  "MaxLines",
] as const;

const readAgreedPositiveSafeIntAliases = (
  record: Record<string, unknown>,
  keys: ReadonlyArray<string>,
  maxValue?: number,
): {
  readonly keys: ReadonlyArray<string>;
  readonly valid: boolean;
  readonly value?: number;
} => {
  const suppliedKeys: Array<string> = [];
  let value: number | undefined;
  for (const key of keys) {
    const raw = record[key];
    if (raw === undefined) continue;
    suppliedKeys.push(key);
    if (
      !isPositiveSafeInt(raw) ||
      (maxValue !== undefined && raw > maxValue) ||
      (value !== undefined && value !== raw)
    ) {
      return { keys: suppliedKeys, valid: false };
    }
    value = raw;
  }
  return { keys: suppliedKeys, valid: true, ...(value !== undefined ? { value } : {}) };
};

const hasValidAgreedContextAliases = (record: Record<string, unknown>): boolean => {
  let value: number | undefined;
  for (const key of ["context_lines", "contextLines"] as const) {
    const raw = record[key];
    if (raw === undefined) continue;
    if (
      typeof raw !== "number" ||
      !Number.isSafeInteger(raw) ||
      raw < 0 ||
      raw > MAX_READ_CONTEXT_LINES ||
      (value !== undefined && value !== raw)
    ) {
      return false;
    }
    value = raw;
  }
  return true;
};

const isValidOptionalBoolean = (value: unknown): boolean =>
  value === undefined || typeof value === "boolean";

const isValidReadSliceForRangeNormalization = (
  entry: unknown,
): entry is Record<string, unknown> => {
  if (!isPlainRecord(entry)) return false;
  if (
    typeof entry.path !== "string" ||
    entry.path.trim().length === 0 ||
    entry.path.length > MAX_READ_PATH_CHARS
  ) {
    return false;
  }
  if (
    entry.symbol !== undefined &&
    (typeof entry.symbol !== "string" ||
      entry.symbol.trim().length === 0 ||
      entry.symbol.length > MAX_READ_SYMBOL_CHARS)
  ) {
    return false;
  }
  if (!isValidOptionalBoolean(entry.force) || !hasValidAgreedContextAliases(entry)) {
    return false;
  }
  const startAliases = readAgreedPositiveSafeIntAliases(entry, [
    "start_line",
    "startLine",
    "StartLine",
  ]);
  const endAliases = readAgreedPositiveSafeIntAliases(entry, ["end_line", "endLine", "EndLine"]);
  const maxAliases = readAgreedPositiveSafeIntAliases(
    entry,
    ["max_lines", "maxLines", "MaxLines"],
    MAX_READ_LINES,
  );
  if (!startAliases.valid || !endAliases.valid || !maxAliases.valid) {
    return false;
  }
  if (entry.symbol !== undefined && (startAliases.keys.length > 0 || endAliases.keys.length > 0)) {
    return false;
  }
  return true;
};

const normalizeReadRangeObject = (
  record: Record<string, unknown>,
  coercions: Set<McpSanitizerCoercionKind>,
): { record: Record<string, unknown>; changed: boolean } => {
  if (
    record.max_lines !== undefined ||
    record.maxLines !== undefined ||
    record.MaxLines !== undefined
  ) {
    return { record, changed: false };
  }
  if (record.symbol !== undefined) {
    return { record, changed: false };
  }

  const endAliases = readAgreedPositiveSafeIntAliases(record, ["end_line", "endLine", "EndLine"]);
  if (endAliases.keys.length === 0 || !endAliases.valid || endAliases.value === undefined) {
    return { record, changed: false };
  }

  const startAliases = readAgreedPositiveSafeIntAliases(record, [
    "start_line",
    "startLine",
    "StartLine",
  ]);
  if (!startAliases.valid) {
    return { record, changed: false };
  }

  const effectiveStart = startAliases.value ?? 1;
  const rawSpan = endAliases.value - effectiveStart + 1;
  const clampedMax = Math.min(Math.max(1, rawSpan), MAX_READ_LINES);
  const next: Record<string, unknown> = { ...record, max_lines: clampedMax };

  if (rawSpan > MAX_READ_LINES) {
    const clampedEnd = effectiveStart + MAX_READ_LINES - 1;
    for (const key of endAliases.keys) {
      next[key] = clampedEnd;
    }
    coercions.add("read_end_line_clamped");
  } else if (rawSpan < 1) {
    coercions.add("read_end_line_clamped");
  } else {
    coercions.add("read_end_line_normalized");
  }

  return { record: next, changed: true };
};

const recordRootMatchCoercions = (
  rawRoot: string,
  canonicalRoot: string,
  match: MatchedAllowedRoot,
  coercions: Set<McpSanitizerCoercionKind>,
  mode: PathMode,
) => {
  if (match.viaAlias) {
    coercions.add("root_alias_canonicalized");
  } else if (rawRoot !== canonicalRoot) {
    const sanitized = sanitizeHostPath(rawRoot, mode).value;
    if (sanitized !== rawRoot) {
      coercions.add("path_normalized");
    }
    if (match.relativeSubpath.length === 0 && sanitized !== canonicalRoot) {
      coercions.add("root_casing_canonicalized");
    }
  }
  if (match.relativeSubpath.length > 0) {
    coercions.add("root_subpath_split");
  }
};

const sanitizeHostPathField = (
  raw: string,
  mode: PathMode,
  escaped: boolean,
  coercions: Set<McpSanitizerCoercionKind>,
): string => {
  if (escaped) return raw;
  const sanitized = sanitizeHostPath(raw, mode).value;
  if (sanitized !== raw) {
    coercions.add("path_normalized");
  }
  return sanitized;
};

const sanitizePathAgainstSplitRoot = (
  rawPath: string,
  originalSanitizedRoot: string,
  rootMatch: MatchedAllowedRoot,
  mode: PathMode,
  coercions: Set<McpSanitizerCoercionKind>,
): { ok: true; value: string } | { ok: false; sanitizedPath: string } => {
  const unquoted = stripOuterQuotesAndTrim(rawPath);
  if (isAbsoluteLikePath(unquoted, mode)) {
    const prePath = preprocessHostPath(rawPath, mode);
    const origSlash = toSlashForm(originalSanitizedRoot, rootMatch.isWindowsRoot);
    const insideOrig = matchPrefixOnBoundary(prePath.pre, origSlash, rootMatch.isWindowsRoot);
    if (insideOrig.matched && !insideOrig.escaped) {
      const rel =
        insideOrig.relative.length === 0
          ? rootMatch.relativeSubpath
          : `${rootMatch.relativeSubpath}/${insideOrig.relative}`;
      return { ok: true, value: rel };
    }
    const sanitizedAbs = hasDotDotSegment(prePath.pre)
      ? rawPath
      : sanitizeHostPathField(rawPath, mode, false, coercions);
    return { ok: false, sanitizedPath: sanitizedAbs };
  }

  const cleaned = sanitizeRelativePath(rawPath);
  const joined = joinSubpathWithRelative(
    rootMatch.relativeSubpath,
    cleaned,
    rootMatch.isWindowsRoot,
  );
  if (!joined.ok) {
    return { ok: false, sanitizedPath: cleaned };
  }
  if (cleaned !== rawPath) {
    coercions.add("path_normalized");
  }
  return { ok: true, value: joined.value };
};

const sanitizeChecklistScope = (
  record: Record<string, unknown>,
  effectiveRoots: ReadonlyArray<string>,
  context: McpSanitizerRootContext | undefined,
  mode: PathMode,
  coercions: Set<McpSanitizerCoercionKind>,
): { record: Record<string, unknown>; changed: boolean } => {
  let next = record;
  let changed = false;
  let subpath: string | undefined;
  let caseInsensitive = false;

  if (typeof record.root === "string" && record.root.trim().length > 0) {
    const rawRoot = anchorRelativeWorkspacePath(record.root, context, mode, coercions);
    const outcome = matchCandidateAgainstRoots(rawRoot, effectiveRoots, context, mode);
    if (outcome.match !== undefined) {
      const m = outcome.match;
      recordRootMatchCoercions(rawRoot, m.canonicalRoot, m, coercions, mode);
      if (m.canonicalRoot !== record.root) {
        next = { ...next, root: m.canonicalRoot };
        changed = true;
      }
      if (m.relativeSubpath.length > 0) {
        subpath = m.relativeSubpath;
        caseInsensitive = m.isWindowsRoot;
      }
    } else {
      const sanitized = sanitizeHostPathField(rawRoot, mode, outcome.escaped, coercions);
      if (sanitized !== record.root) {
        next = { ...next, root: sanitized };
        changed = true;
      }
    }
  }

  if (Array.isArray(next.files)) {
    const filesResult = sanitizePathArray(next.files, subpath, caseInsensitive, coercions);
    if (filesResult.changed) {
      next = { ...next, files: filesResult.value };
      changed = true;
    }
  }

  return { record: next, changed };
};

export const sanitizeToolArguments = <T = unknown>(
  toolName: string,
  rawArgs: T,
  context?: McpSanitizerRootContext,
): McpSanitizerResult<SanitizedToolArgs<T>> => {
  if (!isPlainRecord(rawArgs)) {
    return { args: rawArgs as SanitizedToolArgs<T>, coercions: [] };
  }

  const coercions = new Set<McpSanitizerCoercionKind>();
  const effectiveRoots = getEffectiveAllowedRoots(context);
  const mode = buildPathMode(context, effectiveRoots);
  let next: Record<string, unknown> = rawArgs;
  let mutated = false;

  const ensureCopy = () => {
    if (!mutated) {
      next = { ...rawArgs };
      mutated = true;
    }
  };

  // 1. Numeric cursor coercion on string-cursor tools only.
  if (
    STRING_CURSOR_TOOLS.has(toolName) &&
    typeof next.cursor === "number" &&
    Number.isFinite(next.cursor)
  ) {
    ensureCopy();
    next.cursor = String(next.cursor);
    coercions.add("cursor_number_to_string");
  }

  // 2. ec_ws_search file_glob / fileGlob -> glob alias coercion.
  if (toolName === "ec_ws_search") {
    const hasFileGlob = next.file_glob !== undefined;
    const hasFileGlobCamel = next.fileGlob !== undefined;
    if (hasFileGlob || hasFileGlobCamel) {
      if (next.glob === undefined) {
        const value = hasFileGlob ? next.file_glob : next.fileGlob;
        ensureCopy();
        next.glob = value;
        delete next.file_glob;
        delete next.fileGlob;
        coercions.add("search_file_glob_alias");
      } else {
        let deletedAny = false;
        if (hasFileGlob && next.file_glob === next.glob) {
          ensureCopy();
          delete next.file_glob;
          deletedAny = true;
        }
        if (hasFileGlobCamel && next.fileGlob === next.glob) {
          ensureCopy();
          delete next.fileGlob;
          deletedAny = true;
        }
        if (deletedAny) {
          coercions.add("search_file_glob_alias");
        }
      }
    }
  }

  // 3. ec_ws_read end_line / endLine / EndLine -> clamped max_lines on top-level and reads[].
  if (toolName === "ec_ws_read") {
    const validTopEnvelope =
      (next.root === undefined ||
        (typeof next.root === "string" && next.root.length <= MAX_READ_PATH_CHARS)) &&
      isValidOptionalBoolean(next.force) &&
      hasValidAgreedContextAliases(next);
    if (validTopEnvelope) {
      if (next.reads === undefined) {
        if (isValidReadSliceForRangeNormalization(next)) {
          const topRange = normalizeReadRangeObject(next, coercions);
          if (topRange.changed) {
            next = topRange.record;
            mutated = true;
          }
        }
      } else if (
        Array.isArray(next.reads) &&
        next.reads.length >= 1 &&
        next.reads.length <= MAX_BATCH_READ_SLICES &&
        !READ_SINGLE_ONLY_KEYS.some((key) => next[key] !== undefined) &&
        next.reads.every((entry) => isValidReadSliceForRangeNormalization(entry))
      ) {
        let readsChanged = false;
        const updatedReads = next.reads.map((entry) => {
          if (!isPlainRecord(entry)) return entry;
          const sliceRange = normalizeReadRangeObject(entry, coercions);
          if (sliceRange.changed) {
            readsChanged = true;
            return sliceRange.record;
          }
          return entry;
        });
        if (readsChanged) {
          ensureCopy();
          next.reads = updatedReads;
        }
      }
    }
  }

  // Anchor explicit workspace fields before native identity lookup can use the process cwd.
  const workspaceField = VERIFY_CWD_TOOLS.has(toolName)
    ? "cwd"
    : SINGLE_PATH_TOOLS.has(toolName) ||
        ROOT_ONLY_TOOLS.has(toolName) ||
        (toolName === "ec_diff" && next.receiptId === undefined)
      ? "root"
      : undefined;
  if (workspaceField !== undefined && typeof next[workspaceField] === "string") {
    const value = next[workspaceField];
    const anchored = anchorRelativeWorkspacePath(value, context, mode, coercions);
    if (anchored !== value) {
      ensureCopy();
      next[workspaceField] = anchored;
    }
  }

  // 4. Root, cwd, and path sanitization per tool family.
  if (SINGLE_PATH_TOOLS.has(toolName)) {
    const rawRoot = typeof next.root === "string" ? next.root : undefined;
    const hasExplicitRoot = rawRoot !== undefined && rawRoot.trim().length > 0;
    const inferredReadRoot =
      !hasExplicitRoot &&
      ROOT_INFERRING_READ_TOOLS.has(toolName) &&
      typeof next.path === "string" &&
      isAbsoluteLikePath(stripOuterQuotesAndTrim(next.path), mode)
        ? matchCandidateAgainstRoots(next.path, effectiveRoots, context, mode).match
        : undefined;

    if (hasExplicitRoot) {
      const rootOutcome = matchCandidateAgainstRoots(rawRoot, effectiveRoots, context, mode);
      if (rootOutcome.match !== undefined) {
        const rootMatch = rootOutcome.match;
        if (rootMatch.relativeSubpath.length > 0) {
          const origSanitized = sanitizeHostPath(rawRoot, mode).value;
          const hasReads = toolName === "ec_ws_read" && Array.isArray(next.reads);
          const hasPath = typeof next.path === "string" && next.path.trim().length > 0;

          if (hasReads) {
            const rawReads = next.reads as ReadonlyArray<unknown>;
            let conflict = false;
            let readsChanged = false;
            const rewrittenReads = rawReads.map((entry) => {
              if (!isPlainRecord(entry) || typeof entry.path !== "string") return entry;
              const pathRes = sanitizePathAgainstSplitRoot(
                entry.path,
                origSanitized,
                rootMatch,
                mode,
                coercions,
              );
              if (!pathRes.ok) {
                conflict = true;
                if (pathRes.sanitizedPath !== entry.path) {
                  readsChanged = true;
                  return { ...entry, path: pathRes.sanitizedPath };
                }
                return entry;
              }
              if (pathRes.value !== entry.path) {
                readsChanged = true;
                return { ...entry, path: pathRes.value };
              }
              return entry;
            });

            if (!conflict) {
              ensureCopy();
              next.root = rootMatch.canonicalRoot;
              if (readsChanged) next.reads = rewrittenReads;
              recordRootMatchCoercions(
                rawRoot,
                rootMatch.canonicalRoot,
                rootMatch,
                coercions,
                mode,
              );
            } else {
              const sanitizedOrig = sanitizeHostPathField(rawRoot, mode, false, coercions);
              if (sanitizedOrig !== rawRoot) {
                ensureCopy();
                next.root = sanitizedOrig;
              }
              if (readsChanged) {
                ensureCopy();
                next.reads = rewrittenReads;
              }
            }
          } else if (hasPath) {
            const rawPath = next.path as string;
            const pathRes = sanitizePathAgainstSplitRoot(
              rawPath,
              origSanitized,
              rootMatch,
              mode,
              coercions,
            );
            if (pathRes.ok) {
              ensureCopy();
              next.root = rootMatch.canonicalRoot;
              next.path = pathRes.value;
              recordRootMatchCoercions(
                rawRoot,
                rootMatch.canonicalRoot,
                rootMatch,
                coercions,
                mode,
              );
            } else {
              const sanitizedOrig = sanitizeHostPathField(rawRoot, mode, false, coercions);
              if (sanitizedOrig !== rawRoot) {
                ensureCopy();
                next.root = sanitizedOrig;
              }
              if (pathRes.sanitizedPath !== rawPath) {
                ensureCopy();
                next.path = pathRes.sanitizedPath;
              }
            }
          } else {
            ensureCopy();
            next.root = rootMatch.canonicalRoot;
            next.path = rootMatch.relativeSubpath;
            recordRootMatchCoercions(rawRoot, rootMatch.canonicalRoot, rootMatch, coercions, mode);
          }
        } else {
          recordRootMatchCoercions(rawRoot, rootMatch.canonicalRoot, rootMatch, coercions, mode);
          if (rootMatch.canonicalRoot !== rawRoot) {
            ensureCopy();
            next.root = rootMatch.canonicalRoot;
          }
          if (typeof next.path === "string" && next.path.length > 0) {
            const unquotedPath = stripOuterQuotesAndTrim(next.path);
            if (!isAbsoluteLikePath(unquotedPath, mode)) {
              const cleaned = sanitizeRelativePath(next.path);
              if (cleaned !== next.path) {
                ensureCopy();
                next.path = cleaned;
                coercions.add("path_normalized");
              }
            } else {
              const prePath = preprocessHostPath(next.path, mode);
              const sanitizedPath = hasDotDotSegment(prePath.pre)
                ? next.path
                : sanitizeHostPathField(next.path, mode, false, coercions);
              if (sanitizedPath !== next.path) {
                ensureCopy();
                next.path = sanitizedPath;
              }
            }
          }
          if (toolName === "ec_ws_read" && Array.isArray(next.reads)) {
            let readsChanged = false;
            const updatedReads = next.reads.map((entry) => {
              if (!isPlainRecord(entry) || typeof entry.path !== "string") return entry;
              const unquoted = stripOuterQuotesAndTrim(entry.path);
              if (!isAbsoluteLikePath(unquoted, mode)) {
                const cleaned = sanitizeRelativePath(entry.path);
                if (cleaned !== entry.path) {
                  readsChanged = true;
                  coercions.add("path_normalized");
                  return { ...entry, path: cleaned };
                }
              } else {
                const preEntry = preprocessHostPath(entry.path, mode);
                const sanitizedEntry = hasDotDotSegment(preEntry.pre)
                  ? entry.path
                  : sanitizeHostPathField(entry.path, mode, false, coercions);
                if (sanitizedEntry !== entry.path) {
                  readsChanged = true;
                  return { ...entry, path: sanitizedEntry };
                }
              }
              return entry;
            });
            if (readsChanged) {
              ensureCopy();
              next.reads = updatedReads;
            }
          }
        }
      } else {
        const sanitizedRoot = sanitizeHostPathField(rawRoot, mode, rootOutcome.escaped, coercions);
        if (sanitizedRoot !== rawRoot) {
          ensureCopy();
          next.root = sanitizedRoot;
        }
      }
    } else if (toolName === "ec_ws_read") {
      // Requirement 4: ec_ws_read absolute-path root inference & spill-path preservation.
      if (typeof next.path === "string" && next.path.trim().length > 0) {
        const rawPath = next.path;
        const unquoted = stripOuterQuotesAndTrim(rawPath);
        if (isAbsoluteLikePath(unquoted, mode)) {
          const prePath = preprocessHostPath(rawPath, mode);
          const candidateForSpill = hasDotDotSegment(prePath.pre)
            ? rawPath
            : sanitizeHostPath(rawPath, mode).value;
          if (context?.isAllowedSpillReadPath?.(candidateForSpill) === true) {
            if (candidateForSpill !== rawPath) {
              ensureCopy();
              next.path = candidateForSpill;
              coercions.add("path_normalized");
            }
          } else {
            const pathOutcome = matchCandidateAgainstRoots(rawPath, effectiveRoots, context, mode);
            if (pathOutcome.match !== undefined) {
              ensureCopy();
              next.root = pathOutcome.match.canonicalRoot;
              next.path = pathOutcome.match.relativeSubpath || ".";
              coercions.add("root_inferred_from_abs_path");
              if (pathOutcome.match.viaAlias) {
                coercions.add("root_alias_canonicalized");
              }
            } else {
              const sanitizedAbs = sanitizeHostPathField(
                rawPath,
                mode,
                pathOutcome.escaped,
                coercions,
              );
              if (sanitizedAbs !== rawPath) {
                ensureCopy();
                next.path = sanitizedAbs;
              }
            }
          }
        } else {
          const cleaned = sanitizeRelativePath(rawPath);
          if (cleaned !== rawPath) {
            ensureCopy();
            next.path = cleaned;
            coercions.add("path_normalized");
          }
        }
      } else if (Array.isArray(next.reads) && next.reads.length > 0) {
        const entries = next.reads;
        let allValidRecords = true;
        let anySpill = false;
        let inferredRoot: string | undefined;
        let homogeneous = true;
        let anyViaAlias = false;

        const inspected = entries.map((entry) => {
          if (!isPlainRecord(entry) || typeof entry.path !== "string") {
            allValidRecords = false;
            homogeneous = false;
            return {
              entry,
              sanitized: undefined,
              match: undefined as MatchedAllowedRoot | undefined,
            };
          }
          const rawEntryPath = entry.path;
          const unquoted = stripOuterQuotesAndTrim(rawEntryPath);
          if (!isAbsoluteLikePath(unquoted, mode)) {
            homogeneous = false;
            const cleaned = sanitizeRelativePath(rawEntryPath);
            return {
              entry,
              sanitized: cleaned,
              match: undefined as MatchedAllowedRoot | undefined,
            };
          }
          const preEntry = preprocessHostPath(rawEntryPath, mode);
          const candidateSanitized = hasDotDotSegment(preEntry.pre)
            ? rawEntryPath
            : sanitizeHostPath(rawEntryPath, mode).value;
          if (context?.isAllowedSpillReadPath?.(candidateSanitized) === true) {
            anySpill = true;
            homogeneous = false;
            return {
              entry,
              sanitized: candidateSanitized,
              match: undefined as MatchedAllowedRoot | undefined,
            };
          }
          const outcome = matchCandidateAgainstRoots(rawEntryPath, effectiveRoots, context, mode);
          if (outcome.match === undefined) {
            homogeneous = false;
            return {
              entry,
              sanitized: outcome.escaped ? rawEntryPath : candidateSanitized,
              match: undefined as MatchedAllowedRoot | undefined,
            };
          }
          if (inferredRoot === undefined) {
            inferredRoot = outcome.match.canonicalRoot;
          } else if (inferredRoot !== outcome.match.canonicalRoot) {
            homogeneous = false;
          }
          if (outcome.match.viaAlias) anyViaAlias = true;
          return { entry, sanitized: candidateSanitized, match: outcome.match };
        });

        if (allValidRecords && homogeneous && !anySpill && inferredRoot !== undefined) {
          ensureCopy();
          next.root = inferredRoot;
          next.reads = inspected.map((item) => ({
            ...(item.entry as Record<string, unknown>),
            path: item.match!.relativeSubpath || ".",
          }));
          coercions.add("root_inferred_from_abs_path");
          if (anyViaAlias) coercions.add("root_alias_canonicalized");
        } else {
          let readsChanged = false;
          const sanitizedReads = inspected.map((item) => {
            if (
              isPlainRecord(item.entry) &&
              typeof item.entry.path === "string" &&
              item.sanitized !== undefined &&
              item.sanitized !== item.entry.path
            ) {
              readsChanged = true;
              coercions.add("path_normalized");
              return { ...item.entry, path: item.sanitized };
            }
            return item.entry;
          });
          if (readsChanged) {
            ensureCopy();
            next.reads = sanitizedReads;
          }
        }
      }
    } else if (inferredReadRoot !== undefined) {
      ensureCopy();
      next.root = inferredReadRoot.canonicalRoot;
      next.path = inferredReadRoot.relativeSubpath || ".";
      coercions.add("root_inferred_from_abs_path");
      if (inferredReadRoot.viaAlias) coercions.add("root_alias_canonicalized");
    } else if (typeof next.path === "string" && next.path.length > 0) {
      const unquoted = stripOuterQuotesAndTrim(next.path);
      if (!isAbsoluteLikePath(unquoted, mode)) {
        const cleaned = sanitizeRelativePath(next.path);
        if (cleaned !== next.path) {
          ensureCopy();
          next.path = cleaned;
          coercions.add("path_normalized");
        }
      } else {
        const prePath = preprocessHostPath(next.path, mode);
        const sanitized = sanitizeHostPathField(
          next.path,
          mode,
          hasDotDotSegment(prePath.pre),
          coercions,
        );
        if (sanitized !== next.path) {
          ensureCopy();
          next.path = sanitized;
        }
      }
    }
  } else if (ROOT_ONLY_TOOLS.has(toolName)) {
    if (typeof next.root === "string" && next.root.trim().length > 0) {
      const rawRoot = next.root;
      const outcome = matchCandidateAgainstRoots(rawRoot, effectiveRoots, context, mode);
      if (outcome.match !== undefined) {
        const { effectiveRoot, effectiveMatch } = resolveEffectiveRootMatch(outcome.match, context);
        recordRootMatchCoercions(rawRoot, effectiveRoot, effectiveMatch, coercions, mode);
        if (effectiveRoot !== rawRoot) {
          ensureCopy();
          next.root = effectiveRoot;
        }
      } else {
        const sanitized = sanitizeHostPathField(rawRoot, mode, outcome.escaped, coercions);
        if (sanitized !== rawRoot) {
          ensureCopy();
          next.root = sanitized;
        }
      }
    }
  } else if (toolName === "ec_diff" && next.receiptId === undefined) {
    let subpath: string | undefined;
    let caseInsensitive = false;

    if (typeof next.root === "string" && next.root.trim().length > 0) {
      const rawRoot = next.root;
      const outcome = matchCandidateAgainstRoots(rawRoot, effectiveRoots, context, mode);
      if (outcome.match !== undefined) {
        const { effectiveRoot, effectiveMatch } = resolveEffectiveRootMatch(outcome.match, context);
        recordRootMatchCoercions(rawRoot, effectiveRoot, effectiveMatch, coercions, mode);
        if (effectiveRoot !== rawRoot) {
          ensureCopy();
          next.root = effectiveRoot;
        }
        if (effectiveMatch.relativeSubpath.length > 0) {
          subpath = effectiveMatch.relativeSubpath;
          caseInsensitive = effectiveMatch.isWindowsRoot;
        }
      } else {
        const sanitized = sanitizeHostPathField(rawRoot, mode, outcome.escaped, coercions);
        if (sanitized !== rawRoot) {
          ensureCopy();
          next.root = sanitized;
        }
      }
    }

    if (Array.isArray(next.paths) && next.paths.length > 0) {
      const pathsRes = sanitizePathArray(next.paths, subpath, caseInsensitive, coercions);
      if (pathsRes.changed) {
        ensureCopy();
        next.paths = pathsRes.value;
      }
    } else if (subpath !== undefined && subpath.length > 0) {
      ensureCopy();
      next.paths = [subpath];
    }
  } else if (toolName === "ec_checklist") {
    const topRes = sanitizeChecklistScope(next, effectiveRoots, context, mode, coercions);
    if (topRes.changed) {
      next = topRes.record;
      mutated = true;
    }
    if (Array.isArray(next.items)) {
      let itemsChanged = false;
      const updatedItems = next.items.map((item) => {
        if (!isPlainRecord(item)) return item;
        const itemRes = sanitizeChecklistScope(item, effectiveRoots, context, mode, coercions);
        if (itemRes.changed) {
          itemsChanged = true;
          return itemRes.record;
        }
        return item;
      });
      if (itemsChanged) {
        ensureCopy();
        next.items = updatedItems;
      }
    }
  } else if (VERIFY_CWD_TOOLS.has(toolName)) {
    if (typeof next.cwd === "string" && next.cwd.trim().length > 0) {
      const rawCwd = next.cwd;
      const outcome = matchCandidateAgainstRoots(rawCwd, effectiveRoots, context, mode);
      if (outcome.match !== undefined) {
        const m = outcome.match;
        const rewrittenCwd = combineCanonicalRootAndSubpath(
          m.canonicalRoot,
          m.relativeSubpath,
          m.isWindowsRoot,
        );
        if (rewrittenCwd !== rawCwd) {
          ensureCopy();
          next.cwd = rewrittenCwd;
          if (m.viaAlias) {
            coercions.add("root_alias_canonicalized");
          } else {
            const sanitizedRaw = sanitizeHostPath(rawCwd, mode).value;
            if (sanitizedRaw !== rawCwd) coercions.add("path_normalized");
            if (sanitizedRaw !== rewrittenCwd) coercions.add("root_casing_canonicalized");
          }
        }
      } else {
        const sanitized = sanitizeHostPathField(rawCwd, mode, outcome.escaped, coercions);
        if (sanitized !== rawCwd) {
          ensureCopy();
          next.cwd = sanitized;
        }
      }
    }
    if (Array.isArray(next.files)) {
      const filesRes = sanitizePathArray(next.files, undefined, false, coercions);
      if (filesRes.changed) {
        ensureCopy();
        next.files = filesRes.value;
      }
    }
    if (Array.isArray(next.paths)) {
      const pathsRes = sanitizePathArray(next.paths, undefined, false, coercions);
      if (pathsRes.changed) {
        ensureCopy();
        next.paths = pathsRes.value;
      }
    }
  } else if (toolName === "ec_build_hint") {
    const hasExplicitPath = typeof next.path === "string" && next.path.trim().length > 0;
    const isReleaseById =
      next.action === "release" &&
      typeof next.reservationId === "string" &&
      next.reservationId.trim().length > 0;
    let explicitPathMatchedAllowedRoot = false;

    if (hasExplicitPath) {
      const rawPath = next.path as string;
      const outcome = matchCandidateAgainstRoots(rawPath, effectiveRoots, context, mode);
      if (outcome.match !== undefined) {
        explicitPathMatchedAllowedRoot = true;
        const m = outcome.match;
        const rewritten = combineCanonicalRootAndSubpath(
          m.canonicalRoot,
          m.relativeSubpath,
          m.isWindowsRoot,
        );
        if (rewritten !== rawPath) {
          ensureCopy();
          next.path = rewritten;
          if (m.viaAlias) {
            coercions.add("root_alias_canonicalized");
          } else {
            const sanitizedRaw = sanitizeHostPath(rawPath, mode).value;
            if (sanitizedRaw !== rawPath) coercions.add("path_normalized");
            if (sanitizedRaw !== rewritten) coercions.add("root_casing_canonicalized");
          }
        }
      } else {
        const sanitized = sanitizeHostPathField(rawPath, mode, outcome.escaped, coercions);
        if (sanitized !== rawPath) {
          ensureCopy();
          next.path = sanitized;
        }
      }
    }

    if (Array.isArray(next.files)) {
      const rawFiles: ReadonlyArray<unknown> = next.files;
      let inferredFromFiles = false;
      if (!hasExplicitPath && !isReleaseById && rawFiles.length > 0 && effectiveRoots.length > 0) {
        let inferredRoot: string | undefined;
        let allMatchedSameRoot = true;
        let anyAlias = false;
        let anyPathNormalized = false;
        let anyCasingCanonicalized = false;
        const rewrittenFiles: unknown[] = [];

        for (const item of rawFiles) {
          if (typeof item !== "string" || !isAbsoluteBuildHintInput(item)) {
            allMatchedSameRoot = false;
            break;
          }
          const outcome = matchCandidateAgainstRoots(item, effectiveRoots, context, mode);
          if (outcome.match === undefined || outcome.escaped) {
            allMatchedSameRoot = false;
            break;
          }
          const m = outcome.match;
          if (inferredRoot === undefined) {
            inferredRoot = m.canonicalRoot;
          } else if (inferredRoot !== m.canonicalRoot) {
            allMatchedSameRoot = false;
            break;
          }
          const rewritten = combineCanonicalRootAndSubpath(
            m.canonicalRoot,
            m.relativeSubpath,
            m.isWindowsRoot,
          );
          rewrittenFiles.push(rewritten);
          if (m.viaAlias) {
            anyAlias = true;
          } else if (rewritten !== item) {
            const sanitizedRaw = sanitizeHostPath(item, mode).value;
            if (sanitizedRaw !== item) anyPathNormalized = true;
            if (sanitizedRaw !== rewritten) anyCasingCanonicalized = true;
          }
        }

        if (allMatchedSameRoot && inferredRoot !== undefined) {
          inferredFromFiles = true;
          ensureCopy();
          next.path = inferredRoot;
          next.files = rewrittenFiles;
          coercions.add("root_inferred_from_abs_path");
          if (anyAlias) coercions.add("root_alias_canonicalized");
          if (anyPathNormalized) coercions.add("path_normalized");
          if (anyCasingCanonicalized) coercions.add("root_casing_canonicalized");
        }
      }

      if (!inferredFromFiles) {
        if (explicitPathMatchedAllowedRoot) {
          let filesChanged = false;
          const rewrittenFiles = rawFiles.map((item) => {
            if (typeof item !== "string") return item;
            const unquoted = stripOuterQuotesAndTrim(item);
            if (isAbsoluteBuildHintInput(unquoted)) {
              const outcome = matchCandidateAgainstRoots(item, effectiveRoots, context, mode);
              if (outcome.match !== undefined && !outcome.escaped) {
                const m = outcome.match;
                const rewritten = combineCanonicalRootAndSubpath(
                  m.canonicalRoot,
                  m.relativeSubpath,
                  m.isWindowsRoot,
                );
                if (rewritten !== item) {
                  filesChanged = true;
                  if (m.viaAlias) {
                    coercions.add("root_alias_canonicalized");
                  } else {
                    const sanitizedRaw = sanitizeHostPath(item, mode).value;
                    if (sanitizedRaw !== item) coercions.add("path_normalized");
                    if (sanitizedRaw !== rewritten) coercions.add("root_casing_canonicalized");
                  }
                }
                return rewritten;
              }
              if (!outcome.escaped && isExplicitWindowsShape(unquoted)) {
                const sanitized = sanitizeWinPath(item);
                if (sanitized !== item) {
                  filesChanged = true;
                  coercions.add("path_normalized");
                }
                return sanitized;
              }
              return item;
            }
            const cleaned = sanitizeRelativePath(item);
            if (cleaned !== item) {
              filesChanged = true;
              coercions.add("path_normalized");
            }
            return cleaned;
          });
          if (filesChanged) {
            ensureCopy();
            next.files = rewrittenFiles;
          }
        } else {
          const filesRes = sanitizePathArray(rawFiles, undefined, false, coercions);
          if (filesRes.changed) {
            ensureCopy();
            next.files = filesRes.value;
          }
        }
      }
    }
  }

  return {
    args: next as SanitizedToolArgs<T>,
    coercions: [...coercions].sort(),
  };
};
