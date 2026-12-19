// @effect-diagnostics nodeBuiltinImport:off - readdir with file types avoids an lstat per child
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2Run,
} from "@egresscode/contracts";
import { isAbsolutePath, normalizeProjectPathForComparison } from "@egresscode/shared/path";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { MAX_LINEAGE_DEPTH } from "@egresscode/shared/scratchpad";
import type { ThreadId } from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { Tool } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  findOverlappingTeamReservations,
  findTeamDelegatedTaskContextByChildThread,
  readTeamChecklist,
  readTeamCompletionReceiptPatch,
  resolveTeamThreadId,
  type TeamReservationOverlap,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "../../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../../workspace/WorkspaceFileSystem.ts";
import {
  openWorkspaceAuthority,
  type WorkspacePublisherError,
} from "../../../workspace/WorkspacePublisher.ts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { acpCallerInlineCapBytes, callerInlineCapBytes } from "../../acpCallers.ts";
import {
  delegatedReceiptPatchFile,
  includeDelegatedReceiptPatchFiles,
} from "../../delegatedTaskReceiptGitState.ts";
import { exactLessonRootPath } from "../../projectLessonStorage.ts";
import { isLiveCallerShell, unavailable } from "../../threadAccess.ts";
import {
  resolveCallerDelegatedRole,
  resolveDelegatedLineageAccess,
} from "../../delegatedRoleLineage.ts";
import { isAntigravitySpillOutputRelativePath } from "../../LeafInspectorGuardrails.ts";
import {
  type McpSanitizerRootContext,
  resolveNativePathIdentity,
  sanitizeWinPath,
} from "../../McpArgumentSanitizer.ts";
import { type IgnoreFile, parseIgnoreFile } from "../../../workspace/IgnorePatterns.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  type ClippedReadEvidence,
  computeClippedReadFingerprint,
  computeWorkspaceFileSignature,
  type InspectorReadUsageRecorder,
  type ReadSliceClassification,
  resolveWorkspaceCallerIdentity,
  resolveWorkspaceRunState,
  withInspectorReadBudget,
  type WorkspaceCallerIdentity,
  type WorkspaceRunStateShape,
} from "../../WorkspaceRunState.ts";
import {
  countReadBlockContentLines,
  serializedStringBytes,
  countSearchResultLines,
  fitReadBlockToByteCap,
  formatCappedDiffResult,
  formatCappedReadBlocks,
  formatCappedSearchResult,
  formatSearchFiles,
  formatMapPage,
  formatMapResult,
  formatRecentResult,
  formatReplaceResult,
  formatSymbolsResult,
  splitSourceLines,
  stripTrailingCr,
  type FormatMapNode,
  type FormatReadBlockInput,
  type FormatRecentEntry,
  type FormatSearchHit,
  type FormatSearchInput,
  type SearchFileResult,
  type FormatSymbolHit,
  type SymbolRelationKind,
} from "./format.ts";
import {
  detectSymbolLanguage,
  findEnclosingSymbolSpan,
  resolveSymbolTarget,
  scanSymbolSpans,
  type SymbolSpan,
} from "./symbolSpans.ts";
import {
  collectWorkspaceDiagnostics,
  makeWorkspaceSymbolGraph,
  readWorkspaceSymbolSource,
  scanRustBindings,
  scanTypeScriptBindings,
} from "./symbolsAndDiagnostics.ts";
import {
  deliverDiffPage,
  diffCacheKey,
  diffFingerprint,
  parseDiffCursor,
  runWorkspaceDiff,
  sliceDiffPageLines,
  type DiffReadCache,
} from "./diff.ts";
import {
  DEFAULT_DIFF_MAX_LINES,
  DEFAULT_READ_LINES,
  MAX_BATCH_READ_LINES,
  MAX_BATCH_READ_SLICES,
  MAX_READ_LINES,
} from "./limits.ts";
import { WorkspaceToolkit } from "./tools.ts";

const MAX_WALK_ENTRIES = 20_000;
const MAX_MAP_CACHE_ROOTS = 8;
const DEFAULT_SEARCH_HITS = 20;
const MAX_SEARCH_HITS = 50;
const DEFAULT_SEARCH_CONTEXT_LINES = 1;
const DEFAULT_SEARCH_CAP_BYTES = 9_000;
const SAVED_RECEIPT_DIFF_PAGE_BYTES = 64 * 1024;
const MAX_MATCHES_PER_FILE = 1_000;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_READ_SOURCE_BYTES = MAX_READ_FILE_BYTES;
const UNIVERSAL_INLINE_CAP_BYTES = callerInlineCapBytes({ providerInstanceId: undefined });
const INSPECTOR_WARNING_RESERVE_BYTES = 160;
const MAX_CONTEXT_LINE_CHARS = 400;
const MAX_SYMBOL_HITS = 50;
const MAX_RECENT_FILES = 200;
const GIT_TIMEOUT_MS = 15_000;

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const ioFailure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const replaceIoFailure = (error: WorkspaceFileSystem.WorkspaceFileSystemOperationError) => {
  const cause = error.cause;
  const code: unknown =
    cause !== null && typeof cause === "object"
      ? Object.getOwnPropertyDescriptor(cause, "code")?.value
      : undefined;
  const syscall: unknown =
    cause !== null && typeof cause === "object"
      ? Object.getOwnPropertyDescriptor(cause, "syscall")?.value
      : undefined;
  const diagnostics = [];
  let hint = "Re-read the target and check the file before retrying.";
  switch (code) {
    case "EBUSY":
    case "ETXTBSY":
      hint = "Release the file lock and re-read the target before retrying.";
      diagnostics.push(code);
      break;
    case "EACCES":
    case "EPERM":
    case "EROFS":
      hint = "Check file permissions and re-read the target before retrying.";
      diagnostics.push(code);
      break;
    case "ENOSPC":
    case "EDQUOT":
      hint = "Free disk space and re-read the target before retrying.";
      diagnostics.push(code);
      break;
    case "EIO":
    case "EFBIG":
      diagnostics.push(code);
      break;
  }
  if (syscall === "write" || syscall === "ftruncate") diagnostics.push(syscall);
  const detail = diagnostics.length === 0 ? "" : ` (${diagnostics.join(", ")})`;
  if (error.recoveryFailure !== undefined) {
    hint = "File contents may be incomplete. Inspect the file before retrying.";
  }
  return ioFailure(`Workspace file operation '${error.operation}' failed${detail}. ${hint}`);
};

const publishFailure = (error: WorkspacePublisherError) =>
  error.reason === "denied"
    ? new OrchestratorMcpFailure({ code: "capability_denied", message: error.message })
    : error.reason === "io"
      ? ioFailure(error.message)
      : invalidRequest(error.message);

const isFullAccessDefault = (modes: McpInvocationContext.ClientModes) =>
  modes.runtimeMode === "full-access" && modes.interactionMode === "default";

// Diagnostics can run Cargo build scripts and workspace binaries. Like ec_verify, only live
// full-access/default threads and live Independent Reviewers qualify, under any client ceiling.
const isModeRestrictedCaller = Effect.fn("WorkspaceHandlers.isModeRestrictedCaller")(function* (
  invocation: McpInvocationContext.McpInvocationScope,
  threads: ThreadManagementService.ThreadManagementService["Service"],
) {
  if (
    invocation.client !== undefined &&
    !isFullAccessDefault(McpInvocationContext.clientModeCeiling(invocation.client))
  ) {
    return true;
  }
  if (invocation.thread === undefined) return true;
  const caller = yield* threads
    .getThreadShell(invocation.thread.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (caller === null || caller.deletedAt !== null) return true;
  if (!isLiveCallerShell(caller, invocation.thread.providerInstanceId)) return true;
  if (isFullAccessDefault(caller)) return false;
  // A display title imposes reviewer isolation; only persisted launch facts grant authority.
  const access = yield* resolveDelegatedLineageAccess(invocation, threads, caller).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  return access?.canVerifyAsReviewer !== true;
});

const resolveCreateTarget = Effect.fn("WorkspaceHandlers.resolveCreateTarget")(function* (
  root: string,
  requestedPath: string,
) {
  const resolved = WorkspaceFileSystem.resolveMissingFileRelativePath(
    yield* HostProcess.Platform,
    root,
    requestedPath,
  );
  if ("relativePath" in resolved) return { root, relative: resolved.relativePath };
  return yield* invalidRequest(
    resolved.rejected === "outside"
      ? `Path '${requestedPath}' is outside the workspace root.`
      : `Path '${requestedPath}' is not a plain workspace-relative path.`,
  );
});

const resolveCallerInlineCapBytes = Effect.fn("WorkspaceHandlers.resolveCallerInlineCapBytes")(
  function* () {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const providerInstanceId = invocation.thread?.providerInstanceId;
    if (providerInstanceId === undefined) return undefined;
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providers = Option.isSome(registry) ? yield* registry.value.getProviders : undefined;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    return acpCallerInlineCapBytes({
      providerInstanceId,
      providers,
      providerInstances: settings?.providerInstances,
    });
  },
);

const fnv = (content: string): string => {
  const bytes = new TextEncoder().encode(content);
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ byte, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
};

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  rs: "rust",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  py: "python",
  go: "go",
  json: "json",
  jsonc: "jsonc",
  md: "markdown",
  html: "html",
  css: "css",
  scss: "scss",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
  xml: "xml",
  sql: "sql",
  sh: "shell",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  java: "java",
  kt: "kotlin",
  rb: "ruby",
  php: "php",
  swift: "swift",
  txt: "text",
  log: "text",
};

const languageOf = (relativePath: string): string => {
  const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "text";
  const extension = name.slice(dot + 1).toLowerCase();
  return LANGUAGE_BY_EXTENSION[extension] ?? extension;
};

const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

const SYMBOL_LANGUAGES = new Set(["rust", "typescript", "tsx"]);
const SKIP_DIRECTORIES = new Set([".git", ".hg", ".svn"]);
const DEFERRED_VENDOR_ROOTS = new Set([".repos", "third-party", "node_modules"]);
const INDEXED_CONTENT_SEARCH_LIMIT = 500;

const walkDefersVendorTrees = (scopeRelative: string): boolean => {
  if (scopeRelative.length === 0) return true;
  const head = scopeRelative.split("/")[0]!;
  return !DEFERRED_VENDOR_ROOTS.has(head);
};

const isDeferredVendorDir = (name: string, parentRelative: string, deferVendor: boolean) =>
  deferVendor && parentRelative === "" && DEFERRED_VENDOR_ROOTS.has(name);

interface WalkedEntry {
  /** Workspace-relative POSIX path. */
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly size?: number;
}

interface IgnoreLayer {
  readonly directory: string;
  readonly ignore: IgnoreFile | undefined;
  readonly gitignore: IgnoreFile | undefined;
}

const decidePath = (layers: ReadonlyArray<IgnoreLayer>, entryPath: string, isFolder: boolean) => {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index]!;
    if (layer.directory !== "" && !entryPath.startsWith(`${layer.directory}/`)) {
      continue;
    }
    const relative = layer.directory ? entryPath.slice(layer.directory.length + 1) : entryPath;
    const decision =
      layer.ignore?.decide(relative, isFolder) ?? layer.gitignore?.decide(relative, isFolder);
    if (decision !== undefined) return decision;
  }
  return undefined;
};

const readIgnoreLayers = Effect.fn("WorkspaceHandlers.readIgnoreLayers")(function* (
  directory: string,
  present?: { readonly hasIgnore: boolean; readonly hasGitignore: boolean },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (name: string, needed: boolean) =>
    !needed
      ? Effect.succeed(null)
      : fileSystem
          .readFileString(path.join(directory, name))
          .pipe(Effect.orElseSucceed(() => null));
  const ignore = yield* read(".ignore", present?.hasIgnore ?? true);
  const gitignore = yield* read(".gitignore", present?.hasGitignore ?? true);
  return {
    ignore: ignore === null ? undefined : parseIgnoreFile(ignore),
    gitignore: gitignore === null ? undefined : parseIgnoreFile(gitignore),
  };
});

/** Enforces the walk's ignore and VCS-directory rules for a single candidate file without walking. */
const isSingleFileEligibleForSearch = Effect.fn("WorkspaceHandlers.isSingleFileEligibleForSearch")(
  function* (rootAbsolute: string, relativePath: string) {
    const path = yield* Path.Path;
    const segments = relativePath.split("/");
    const layers: IgnoreLayer[] = [{ directory: "", ...(yield* readIgnoreLayers(rootAbsolute)) }];
    let dirRelative = "";
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index]!;
      if (SKIP_DIRECTORIES.has(segment)) return false;
      dirRelative = dirRelative.length === 0 ? segment : `${dirRelative}/${segment}`;
      if (decidePath(layers, dirRelative, true) === "ignored") return false;
      layers.push({
        directory: dirRelative,
        ...(yield* readIgnoreLayers(path.join(rootAbsolute, dirRelative))),
      });
    }
    return decidePath(layers, relativePath, false) !== "ignored";
  },
);

const loadAncestorIgnoreLayers = Effect.fn("WorkspaceHandlers.loadAncestorIgnoreLayers")(function* (
  rootAbsolute: string,
  scopeRelative: string,
  includeScopeDirectory = false,
) {
  const path = yield* Path.Path;
  const layers: IgnoreLayer[] = [{ directory: "", ...(yield* readIgnoreLayers(rootAbsolute)) }];
  if (scopeRelative === "") return layers;
  const segments = scopeRelative.split("/");
  const limit = includeScopeDirectory ? segments.length : segments.length - 1;
  let prefix = "";
  for (let index = 0; index < limit; index += 1) {
    const segment = segments[index]!;
    prefix = prefix.length === 0 ? segment : `${prefix}/${segment}`;
    layers.push({
      directory: prefix,
      ...(yield* readIgnoreLayers(path.join(rootAbsolute, prefix))),
    });
  }
  return layers;
});

interface PendingDirectory {
  readonly absolute: string;
  readonly relative: string;
  readonly layers: ReadonlyArray<IgnoreLayer>;
}

/**
 * Breadth-first (files then dirs, alphabetical per dir) so shallow levels emit before deeper ones.
 * Ignored and symlinked directories are never descended into.
 */
const walkWorkspace = Effect.fn("WorkspaceHandlers.walkWorkspace")(function* (
  rootAbsolute: string,
  scopeRelative: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: WalkedEntry[] = [];
  let truncated = false;

  // Hot-path per-directory scanner inside traced walkWorkspace.
  const scan = Effect.fnUntraced(function* (
    absoluteDirectory: string,
    relativeDirectory: string,
    layers: ReadonlyArray<IgnoreLayer>,
  ) {
    const pending: PendingDirectory[] = [];
    const children = yield* Effect.promise(() =>
      NodeFS.promises.readdir(absoluteDirectory, { withFileTypes: true }).catch(() => null),
    );
    if (children === null) return pending;
    let hasIgnore = false;
    let hasGitignore = false;
    if (relativeDirectory !== "") {
      for (const child of children) {
        const lower = child.name.toLowerCase();
        if (lower === ".ignore") hasIgnore = true;
        else if (lower === ".gitignore") hasGitignore = true;
      }
    }
    const layer =
      relativeDirectory === ""
        ? layers[0]!
        : {
            directory: relativeDirectory,
            ...(yield* readIgnoreLayers(absoluteDirectory, { hasIgnore, hasGitignore })),
          };
    const nextLayers = relativeDirectory === "" ? layers : [...layers, layer];
    const dirs: Array<{ name: string; relative: string; descend: boolean }> = [];
    const fileCandidates: Array<{ name: string; relative: string; size?: number }> = [];
    const unknownChildren: Array<{ name: string; relative: string; isSymlink: boolean }> = [];
    for (const child of children) {
      const relative = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name;
      if (child.isDirectory()) {
        if (SKIP_DIRECTORIES.has(child.name)) continue;
        if (decidePath(nextLayers, relative, true) === "ignored") continue;
        dirs.push({ name: child.name, relative, descend: true });
        continue;
      }
      if (!child.isSymbolicLink() && (typeof child.isFile !== "function" || child.isFile())) {
        if (decidePath(nextLayers, relative, false) === "ignored") continue;
        fileCandidates.push({ name: child.name, relative });
        continue;
      }
      unknownChildren.push({ name: child.name, relative, isSymlink: child.isSymbolicLink() });
    }
    if (unknownChildren.length > 0) {
      const unknownTargets = yield* Effect.forEach(
        unknownChildren,
        (child) =>
          Effect.gen(function* () {
            const full = path.join(absoluteDirectory, child.name);
            const info = yield* fileSystem.stat(full).pipe(Effect.orElseSucceed(() => undefined));
            if (info === undefined) {
              return { isDir: false, descend: false, size: undefined };
            }
            if (info.type === "Directory") {
              const isSymlink =
                child.isSymlink ||
                (yield* Effect.promise(() =>
                  NodeFS.promises.lstat(full).then(
                    (stats) => stats.isSymbolicLink(),
                    () => true,
                  ),
                ));
              return { isDir: true, descend: !isSymlink, size: undefined };
            }
            return {
              isDir: false,
              descend: false,
              size: info.type === "File" ? Number(info.size) : undefined,
            };
          }),
        { concurrency: 16 },
      );
      for (let index = 0; index < unknownChildren.length; index += 1) {
        const child = unknownChildren[index]!;
        const target = unknownTargets[index]!;
        if (target.isDir) {
          if (target.descend && SKIP_DIRECTORIES.has(child.name)) continue;
          if (decidePath(nextLayers, child.relative, true) === "ignored") continue;
          dirs.push({ name: child.name, relative: child.relative, descend: target.descend });
        } else {
          if (decidePath(nextLayers, child.relative, false) === "ignored") continue;
          fileCandidates.push({
            name: child.name,
            relative: child.relative,
            ...(target.size === undefined ? {} : { size: target.size }),
          });
        }
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    fileCandidates.sort((a, b) => a.relative.localeCompare(b.relative));
    const remainingSlots = Math.max(0, MAX_WALK_ENTRIES - entries.length);
    const filesToEmit = fileCandidates.slice(0, remainingSlots);
    const missingSizeIndices: number[] = [];
    for (let index = 0; index < filesToEmit.length; index += 1) {
      if (filesToEmit[index]!.size === undefined) missingSizeIndices.push(index);
    }
    if (missingSizeIndices.length > 0) {
      const sizes = yield* Effect.forEach(
        missingSizeIndices,
        (fileIndex) =>
          fileSystem.stat(path.join(absoluteDirectory, filesToEmit[fileIndex]!.name)).pipe(
            Effect.map((info) => (info.type === "File" ? Number(info.size) : undefined)),
            Effect.orElseSucceed(() => undefined),
          ),
        { concurrency: 16 },
      );
      for (let i = 0; i < missingSizeIndices.length; i += 1) {
        const size = sizes[i];
        if (size !== undefined) {
          filesToEmit[missingSizeIndices[i]!]!.size = size;
        }
      }
    }
    for (const file of filesToEmit) {
      entries.push({
        path: file.relative,
        kind: "file",
        ...(file.size === undefined ? {} : { size: file.size }),
      });
    }
    if (fileCandidates.length > remainingSlots) {
      truncated = true;
      return pending;
    }
    for (const directory of dirs) {
      if (entries.length >= MAX_WALK_ENTRIES) {
        truncated = true;
        return pending;
      }
      entries.push({ path: directory.relative, kind: "directory" });
      if (!directory.descend) continue;
      pending.push({
        absolute: path.join(absoluteDirectory, directory.name),
        relative: directory.relative,
        layers: nextLayers,
      });
    }
    return pending;
  });

  const scopeAbsolute = path.join(rootAbsolute, scopeRelative);
  // Stack intermediate ancestor ignore files so scoped views match root walks.
  const startLayers = yield* loadAncestorIgnoreLayers(rootAbsolute, scopeRelative);
  const queue: PendingDirectory[] = [
    { absolute: scopeAbsolute, relative: scopeRelative, layers: startLayers },
  ];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    if (truncated) break;
    const current = queue[cursor]!;
    const pending = yield* scan(current.absolute, current.relative, current.layers);
    queue.push(...pending);
  }
  return { entries, truncated };
});

/**
 * The directory the calling thread works in. Walks the lineage toward the root
 * thread the way ec_scratchpad does, but stops at the first shell that binds a
 * workspace: a delegate in its own worktree is confined to it, while one sharing
 * the parent's checkout resolves the same root its parent does.
 */
/** Injectable test seam for resolving native OS path identity (e.g. UNC behind mapped drive). */
export const WorkspaceNativePathIdentity = Context.Reference<
  (candidatePath: string) => string | undefined
>("ec/mcp/WorkspaceNativePathIdentity", {
  defaultValue: () => resolveNativePathIdentity,
});

const isExplicitWindowsPath = (value: string): boolean =>
  value.includes("\\") ||
  /^[a-zA-Z]:/.test(value) ||
  /^\/[a-zA-Z]:(\/|$)/.test(value) ||
  /^\/\/\?\//.test(value) ||
  /^\/{2,}[^/]+\/[^/]+/.test(value);

const isMsysDrivePath = (value: string): boolean => /^\/[a-zA-Z](\/|$)/.test(value);

const isWindowsShapedRoot = (value: string): boolean =>
  isExplicitWindowsPath(value) || /^[a-zA-Z]:/.test(value);

const stripOuterQuotes = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1);
      if (inner.trim().length > 0) return inner;
    }
  }
  return trimmed;
};

const hasRawDotDotSegment = (raw: string): boolean =>
  stripOuterQuotes(raw)
    .split(/[/\\]+/)
    .some((segment) => segment === "..");

const sanitizePosixPathInput = (raw: string): string => {
  const unquoted = stripOuterQuotes(raw);
  if (unquoted.length === 0) return unquoted;
  const collapsed = unquoted.replace(/\/+/g, "/");
  if (collapsed.length > 1 && collapsed.endsWith("/")) {
    const stripped = collapsed.replace(/\/+$/, "");
    return stripped.length > 0 ? stripped : "/";
  }
  return collapsed;
};

const sanitizePathInput = (
  raw: string,
  options?: { readonly allowMsysDrive?: boolean | undefined },
): string => {
  const unquoted = stripOuterQuotes(raw);
  if (unquoted.length === 0) return unquoted;
  if (
    isExplicitWindowsPath(unquoted) ||
    (options?.allowMsysDrive === true && isMsysDrivePath(unquoted))
  ) {
    return sanitizeWinPath(unquoted);
  }
  return sanitizePosixPathInput(unquoted);
};

const preprocessToSlashWithoutDotDot = (raw: string, allowMsysDrive: boolean): string => {
  let value = stripOuterQuotes(raw).replaceAll("\\", "/");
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
  if (allowMsysDrive) {
    const msysMatch = /^\/([a-zA-Z])(\/.*)?$/.exec(value);
    if (msysMatch !== null) {
      value = `${msysMatch[1]!.toUpperCase()}:${msysMatch[2] ?? "/"}`;
    }
  }
  const driveMatch = /^([a-zA-Z]):(.*)$/.exec(value);
  if (driveMatch !== null) {
    value = `${driveMatch[1]!.toUpperCase()}:${driveMatch[2]!}`;
  }
  return value;
};

const segmentsEscapeBelowBase = (rawSegments: ReadonlyArray<string>): boolean => {
  let depth = 0;
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) return true;
    } else {
      depth += 1;
    }
  }
  return false;
};

const hasEscapingDotDotSegment = (
  rootAbsolute: string,
  rawInput: string,
  allowMsysDrive: boolean,
): boolean => {
  const pre = preprocessToSlashWithoutDotDot(rawInput, allowMsysDrive);
  if (!pre.split("/").includes("..")) return false;
  const isAbs = isAbsolutePath(pre) || /^[a-zA-Z]:(\/|$)/.test(pre) || pre.startsWith("//");
  if (!isAbs) {
    return segmentsEscapeBelowBase(pre.split("/"));
  }
  const preRoot = preprocessToSlashWithoutDotDot(rootAbsolute, allowMsysDrive).replace(/\/+$/, "");
  const winMode = isWindowsShapedRoot(preRoot) || isWindowsShapedRoot(pre);
  const cmpRoot = winMode ? preRoot.toLowerCase() : preRoot;
  const cmpPre = winMode ? pre.toLowerCase() : pre;
  const prefix = cmpRoot === "" || cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  if (cmpPre === cmpRoot) return false;
  if (!cmpPre.startsWith(prefix)) return true;
  return segmentsEscapeBelowBase(pre.slice(prefix.length).split("/"));
};

const normalizeRootForComparison = (value: string): string => {
  const sanitized = sanitizePathInput(value);
  if (isWindowsShapedRoot(sanitized)) {
    return sanitized.replaceAll("/", "\\").toLowerCase();
  }
  return sanitized;
};

const relativeWithinRoot = (root: string, candidate: string): string | undefined => {
  const winMode = isWindowsShapedRoot(root) || isWindowsShapedRoot(candidate);
  const normRoot = sanitizePathInput(root);
  const normCandidate = sanitizePathInput(candidate);
  const sep = winMode ? "\\" : "/";
  const rootSepNorm = winMode ? normRoot.replaceAll("/", "\\") : normRoot;
  const candSepNorm = winMode ? normCandidate.replaceAll("/", "\\") : normCandidate;
  const cmpRoot = winMode ? rootSepNorm.toLowerCase() : rootSepNorm;
  const cmpCand = winMode ? candSepNorm.toLowerCase() : candSepNorm;

  if (cmpCand === cmpRoot) return "";
  const rootPrefix = cmpRoot.endsWith(sep) ? cmpRoot : `${cmpRoot}${sep}`;
  if (!cmpCand.startsWith(rootPrefix)) return undefined;

  const posixRelative = candSepNorm.slice(rootPrefix.length).replaceAll("\\", "/");
  if (
    posixRelative === ".." ||
    posixRelative.startsWith("../") ||
    posixRelative.split("/").includes("..") ||
    isAbsolutePath(posixRelative)
  ) {
    return undefined;
  }
  return posixRelative;
};

const joinCanonicalRootAndRelative = (canonicalRoot: string, relativePosix: string): string => {
  if (relativePosix.length === 0) return canonicalRoot;
  if (isWindowsShapedRoot(canonicalRoot)) {
    const base = /^[a-zA-Z]:\\$/.test(canonicalRoot)
      ? canonicalRoot
      : canonicalRoot.replace(/\\+$/, "");
    const suffix = relativePosix.replaceAll("/", "\\");
    return base.endsWith("\\") ? `${base}${suffix}` : `${base}\\${suffix}`;
  }
  const base = canonicalRoot === "/" ? "/" : canonicalRoot.replace(/\/+$/, "");
  return base.endsWith("/") ? `${base}${relativePosix}` : `${base}/${relativePosix}`;
};

const isBlockingReadLinkError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const reason = "reason" in error ? (error as { readonly reason?: unknown }).reason : undefined;
  if (reason === "PermissionDenied") return true;
  const cause = "cause" in error ? (error as { readonly cause?: unknown }).cause : undefined;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? (cause as { readonly code?: unknown }).code
      : undefined;
  return code === "ELOOP" || code === "EACCES" || code === "EPERM";
};

/**
 * Fail-closed deepest-existing-ancestor canonicalization: walks up only past
 * genuinely missing entries (`readLink` fails and `exists` returns `false`),
 * rejecting dangling symlinks, symlink loops, and unreadable links.
 */
const canonicalizeFilesystemPath = Effect.fn("WorkspaceHandlers.canonicalizeFilesystemPath")(
  function* (rawPath: string, literalPosix = false) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (rawPath.includes("\0")) {
      return yield* invalidRequest(`Path '${rawPath}' contains a NUL byte.`);
    }
    const resolved =
      !literalPosix && isExplicitWindowsPath(rawPath)
        ? sanitizeWinPath(rawPath)
        : path.resolve(rawPath);
    let candidate = resolved;
    const missingSuffix: Array<string> = [];
    while (true) {
      const canonical = yield* fileSystem.realPath(candidate).pipe(Effect.option);
      if (Option.isSome(canonical)) {
        return missingSuffix.length === 0
          ? canonical.value
          : path.join(canonical.value, ...missingSuffix);
      }
      const entryBlocksWalk = yield* fileSystem.readLink(candidate).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          isBlockingReadLinkError(error)
            ? Effect.succeed(true)
            : fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => true)),
        ),
      );
      const parent = path.dirname(candidate);
      if (entryBlocksWalk || parent === candidate) {
        return yield* invalidRequest(`Path '${rawPath}' cannot be canonicalized.`);
      }
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
  },
);

interface CallerWorkspaceBinding {
  readonly root: string;
  readonly literalRoot?: string;
  readonly defaultLessonRootBinding?: NonNullable<OrchestrationV2Run["lessonRootBinding"]>;
  readonly boundViaWorktree: boolean;
  readonly boundViaExplicitRoot: boolean;
}

type LineageThreadRecord = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "deletedAt" | "worktreePath" | "lineage" | "delegatedFrom"
>;

const readLightThread = (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
): Effect.Effect<LineageThreadRecord | null, OrchestratorMcpFailure> => {
  if (typeof threads.getThreadRecords === "function") {
    return threads.getThreadRecords(threadId, []).pipe(
      Effect.map((records) => records.thread as LineageThreadRecord | null),
      Effect.mapError(unavailable),
    );
  }
  return threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
};

/** Caller first, then each live ancestor up to the team root in a single pass. */
const loadLineageThreads = Effect.fn("WorkspaceHandlers.loadLineageThreads")(function* (
  startThreadId: ThreadId,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const initialThread = yield* readLightThread(threads, startThreadId);
  if (initialThread === null || initialThread.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  const lineage: LineageThreadRecord[] = [initialThread];
  const visited = new Set<ThreadId>([initialThread.id]);
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    const current = lineage[lineage.length - 1]!;
    const parentId: ThreadId | null =
      current.lineage.relationshipToParent === "subagent"
        ? current.lineage.parentThreadId
        : (current.delegatedFrom?.threadId ?? null);
    if (parentId === null || visited.has(parentId)) break;
    visited.add(parentId);
    const parent = yield* readLightThread(threads, parentId).pipe(Effect.orElseSucceed(() => null));
    if (parent === null || parent.deletedAt !== null) break;
    lineage.push(parent);
  }
  return lineage;
});

const resolveCallerWorkspaceBindingFromLineage = Effect.fn(
  "WorkspaceHandlers.resolveCallerWorkspaceBindingFromLineage",
)(function* (
  lineageThreads: ReadonlyArray<LineageThreadRecord>,
): Effect.fn.Return<
  CallerWorkspaceBinding,
  OrchestratorMcpFailure,
  ThreadManagementService.ThreadManagementService | ProjectService.ProjectService
> {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;

  let defaultProof: OrchestrationV2Run["lessonRootBinding"];
  for (const shell of lineageThreads) {
    if (shell.worktreePath !== null) {
      return {
        root: shell.worktreePath,
        boundViaWorktree: true,
        boundViaExplicitRoot: false,
      };
    }
    const records = yield* threads
      .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["runs"])
      .pipe(Effect.orElseSucceed(() => null));
    if (records !== null) {
      let bound: (typeof records.runs)[number] | undefined;
      for (const run of records.runs) {
        const prep = run.workspacePreparation;
        if (prep === undefined || prep.type !== "root") continue;
        if (bound === undefined || run.ordinal < bound.ordinal) bound = run;
      }
      if (bound?.workspacePreparation?.type === "root") {
        const literalRoot = bound.workspacePreparation.root;
        const root = literalRoot?.trim();
        const proof =
          shell.id === lineageThreads[0]?.id &&
          bound.lessonRootBinding?.projectId === shell.projectId
            ? bound.lessonRootBinding
            : undefined;
        if (root && isAbsolutePath(root) && literalRoot !== undefined) {
          return {
            root,
            literalRoot,
            ...(proof?.root === literalRoot && { defaultLessonRootBinding: proof }),
            boundViaWorktree: false,
            boundViaExplicitRoot: true,
          };
        }
        if (literalRoot === undefined) defaultProof = proof;
        break;
      }
    }
  }

  const fallbackShell = lineageThreads[lineageThreads.length - 1]!;
  const project = yield* projects
    .getById(fallbackShell.projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(project) || project.value.workspaceRoot.trim().length === 0) {
    return yield* invalidRequest("The calling thread does not have a resolved workspace root.");
  }
  return {
    root: project.value.workspaceRoot,
    ...(defaultProof?.projectId === fallbackShell.projectId &&
      defaultProof.root === project.value.workspaceRoot && {
        defaultLessonRootBinding: defaultProof,
      }),
    boundViaWorktree: false,
    boundViaExplicitRoot: false,
  };
});

const rootBasename = (absolutePath: string) => {
  const segments = absolutePath.split(/[/\\]/).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? absolutePath;
};

const rootLabelFor = (absolutePath: string, allowedRoots: ReadonlyArray<string>) => {
  const base = rootBasename(absolutePath);
  const matching = allowedRoots.filter((root) => rootBasename(root) === base);
  if (matching.length <= 1) return base;
  const segments = absolutePath.split(/[/\\]/).filter((segment) => segment.length > 0);
  const parent = segments.at(-2);
  return parent === undefined ? base : `${parent}/${base}`;
};

export interface WorkspaceRootsContext {
  readonly defaultRoot: string;
  readonly defaultRootSpelling: string;
  readonly projectRoot: string;
  readonly configuredPublisherRoots: ReadonlyArray<string>;
  readonly defaultLessonRootBinding?: NonNullable<OrchestrationV2Run["lessonRootBinding"]>;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly writableRoots: ReadonlyArray<string>;
  readonly isWorktreeIsolated: boolean;
  readonly realPathByAllowedRoot: ReadonlyMap<string, string>;
  readonly nativeIdentityByAllowedRoot: ReadonlyMap<string, string>;
  readonly configuredRootByExactKey: ReadonlyMap<string, string>;
  readonly canonicalRootByAliasKey: ReadonlyMap<string, string>;
}

export const resolveWorkspaceRootsContext = Effect.fn(
  "WorkspaceHandlers.resolveWorkspaceRootsContext",
)(function* (lesson?: { requested: string | undefined }) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "Workspace tools");
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const path = yield* Path.Path;
  const resolveNativeIdentity = yield* WorkspaceNativePathIdentity;

  const lineageShells = yield* loadLineageThreads(threadScope.thread.threadId);
  const binding = yield* resolveCallerWorkspaceBindingFromLineage(lineageShells);
  if (lesson && lesson.requested === undefined && binding.defaultLessonRootBinding === undefined) {
    return yield* invalidRequest("Select a configured workspace root for lessons.");
  }
  const bindingRoot = lesson ? (binding.literalRoot ?? binding.root) : binding.root;
  const settingsShell = lineageShells[lineageShells.length - 1]!;
  const project = yield* projects
    .getById(settingsShell.projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(project) || project.value.workspaceRoot.trim().length === 0) {
    return yield* invalidRequest("The calling thread does not have a resolved workspace root.");
  }

  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  const additionalWorkspaceRoots = resolveProjectSettings(
    settings,
    settingsShell.projectId,
    project.value,
  ).settings.additionalWorkspaceRoots;

  const allowMsysDrive = path.sep === "\\";
  const allowedRoots: string[] = [];
  const realPathByAllowedRoot = new Map<string, string>();
  const nativeIdentityByAllowedRoot = new Map<string, string>();
  const configuredRootByExactKey = new Map<string, string>();
  const canonicalRootByAliasKey = new Map<string, string>();

  const registerRoot = Effect.fn("WorkspaceHandlers.registerRoot")(function* (
    rawCandidate: string,
    required: boolean,
  ) {
    const literalPosix = lesson !== undefined && path.sep === "/" && rawCandidate.startsWith("/");
    if (
      rawCandidate.includes("\0") ||
      (literalPosix ? rawCandidate.split("/").includes("..") : hasRawDotDotSegment(rawCandidate))
    ) {
      if (required) {
        return yield* invalidRequest(`Workspace root '${rawCandidate}' is not valid.`);
      }
      return undefined;
    }
    if (literalPosix) {
      configuredRootByExactKey.set(rawCandidate, rawCandidate);
      allowedRoots.push(rawCandidate);
      return rawCandidate;
    }
    const configured = sanitizePathInput(rawCandidate, { allowMsysDrive });
    if (configured.length === 0 || !isAbsolutePath(configured)) {
      if (required) {
        return yield* invalidRequest("The calling thread does not have a resolved workspace root.");
      }
      return undefined;
    }
    const realExit = yield* Effect.exit(canonicalizeFilesystemPath(configured));
    if (Exit.isFailure(realExit)) {
      if (required) {
        return yield* invalidRequest(
          `Workspace root '${rawCandidate}' could not be canonicalized.`,
        );
      }
      return undefined;
    }
    const realRoot = realExit.value;
    const rawNativeId = resolveNativeIdentity(configured) ?? resolveNativeIdentity(realRoot);
    const nativeId =
      rawNativeId !== undefined && rawNativeId.trim().length > 0
        ? sanitizePathInput(rawNativeId, { allowMsysDrive })
        : undefined;

    const configuredKey = normalizeRootForComparison(configured);
    const realKey = normalizeRootForComparison(realRoot);
    const nativeKey = nativeId !== undefined ? normalizeRootForComparison(nativeId) : undefined;

    const existing =
      canonicalRootByAliasKey.get(configuredKey) ??
      canonicalRootByAliasKey.get(realKey) ??
      (nativeKey !== undefined ? canonicalRootByAliasKey.get(nativeKey) : undefined);

    configuredRootByExactKey.set(
      exactLessonRootPath(rawCandidate, path.sep),
      existing ?? configured,
    );
    if (existing !== undefined) {
      canonicalRootByAliasKey.set(configuredKey, existing);
      canonicalRootByAliasKey.set(realKey, existing);
      if (nativeKey !== undefined) {
        canonicalRootByAliasKey.set(nativeKey, existing);
        if (!nativeIdentityByAllowedRoot.has(existing) && nativeId !== undefined) {
          nativeIdentityByAllowedRoot.set(existing, nativeId);
        }
      }
      return existing;
    }

    allowedRoots.push(configured);
    realPathByAllowedRoot.set(configured, realRoot);
    canonicalRootByAliasKey.set(configuredKey, configured);
    canonicalRootByAliasKey.set(realKey, configured);
    if (nativeId !== undefined && nativeKey !== undefined) {
      nativeIdentityByAllowedRoot.set(configured, nativeId);
      canonicalRootByAliasKey.set(nativeKey, configured);
    }
    return configured;
  });

  const defaultRoot = (yield* registerRoot(bindingRoot, true))!;
  const canonicalProjectRoot = yield* registerRoot(project.value.workspaceRoot, false);
  for (const root of additionalWorkspaceRoots) {
    yield* registerRoot(root, false);
  }

  // Delegated tasks bind their own worktrees; admitting the non-deleted worktree
  // of every parent, child, and sibling thread keeps the team able to inspect
  // each other's checkouts without allowing arbitrary paths.
  for (const lineageShell of lineageShells) {
    if (lineageShell.worktreePath !== null) {
      yield* registerRoot(lineageShell.worktreePath, false);
    }
    const records = yield* threads
      .getProjectThreadRecords({ projectId: lineageShell.projectId, threadId: lineageShell.id }, [
        "subagents",
      ])
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) continue;
    for (const task of records.subagents) {
      if (task.childThreadId === null) continue;
      const childShell = yield* readLightThread(threads, task.childThreadId).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (childShell === null || childShell.deletedAt !== null) continue;
      if (childShell.worktreePath !== null) {
        yield* registerRoot(childShell.worktreePath, false);
      }
    }
  }

  const isWorktreeIsolated =
    binding.boundViaWorktree ||
    (binding.boundViaExplicitRoot &&
      canonicalProjectRoot !== undefined &&
      canonicalProjectRoot !== defaultRoot);
  const writableRoots: ReadonlyArray<string> = isWorktreeIsolated ? [defaultRoot] : allowedRoots;

  return {
    defaultRoot,
    defaultRootSpelling: bindingRoot,
    projectRoot: project.value.workspaceRoot,
    configuredPublisherRoots: [project.value.workspaceRoot, ...additionalWorkspaceRoots],
    ...(binding.defaultLessonRootBinding && {
      defaultLessonRootBinding: binding.defaultLessonRootBinding,
    }),
    configuredRootByExactKey,
    allowedRoots,
    writableRoots,
    isWorktreeIsolated,
    realPathByAllowedRoot,
    nativeIdentityByAllowedRoot,
    canonicalRootByAliasKey,
  } satisfies WorkspaceRootsContext;
});

const hasGitEntrySync = (candidatePath: string): boolean => {
  try {
    const stat = NodeFS.lstatSync(NodePath.join(candidatePath, ".git"));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
};

const validateWorkspaceRootInput = Effect.fn("WorkspaceHandlers.validateWorkspaceRootInput")(
  function* (context: WorkspaceRootsContext, root: string) {
    if (root.includes("\0")) {
      return yield* invalidRequest(`Workspace root '${root}' contains a NUL byte.`);
    }
    if (hasRawDotDotSegment(root)) {
      return yield* invalidRequest(
        `Workspace root '${root}' must not contain '..' segments. Allowed roots: ${context.allowedRoots.join(", ")}.`,
      );
    }
    const path = yield* Path.Path;
    const allowMsysDrive =
      path.sep === "\\" || context.allowedRoots.some((candidate) => isWindowsShapedRoot(candidate));
    const sanitized = sanitizePathInput(root, { allowMsysDrive });
    if (sanitized.length === 0) {
      return { empty: true as const, sanitized: context.defaultRoot, allowMsysDrive };
    }
    if (!isAbsolutePath(sanitized)) {
      return yield* invalidRequest(
        `Workspace root '${root}' must be an absolute path. Allowed roots: ${context.allowedRoots.join(", ")}.`,
      );
    }
    return { empty: false as const, sanitized, allowMsysDrive };
  },
);

const matchAllowedRootFromContext = Effect.fn("WorkspaceHandlers.matchAllowedRootFromContext")(
  function* (
    context: WorkspaceRootsContext,
    root: string,
    prevalidated?: {
      readonly empty: boolean;
      readonly sanitized: string;
      readonly allowMsysDrive: boolean;
    },
  ) {
    const validated = prevalidated ?? (yield* validateWorkspaceRootInput(context, root));
    if (validated.empty) return context.defaultRoot;
    const { sanitized, allowMsysDrive } = validated;
    const canonicalReal = yield* canonicalizeFilesystemPath(sanitized).pipe(
      Effect.mapError(() =>
        invalidRequest(
          `Workspace root '${root}' is not allowed. Allowed roots: ${context.allowedRoots.join(", ")}.`,
        ),
      ),
    );
    const resolveNativeIdentity = yield* WorkspaceNativePathIdentity;
    const rawNativeId = resolveNativeIdentity(sanitized) ?? resolveNativeIdentity(canonicalReal);
    const nativeId =
      rawNativeId !== undefined && rawNativeId.trim().length > 0
        ? sanitizePathInput(rawNativeId, { allowMsysDrive })
        : undefined;

    const selected =
      context.canonicalRootByAliasKey.get(normalizeRootForComparison(canonicalReal)) ??
      (nativeId !== undefined
        ? context.canonicalRootByAliasKey.get(normalizeRootForComparison(nativeId))
        : undefined) ??
      context.canonicalRootByAliasKey.get(normalizeRootForComparison(sanitized));
    if (selected === undefined) {
      return yield* invalidRequest(
        `Workspace root '${root}' is not allowed. Allowed roots: ${context.allowedRoots.join(", ")}.`,
      );
    }
    return selected;
  },
);

const resolveGitWorkspaceRoot = Effect.fn("WorkspaceHandlers.resolveGitWorkspaceRoot")(function* (
  root: string | undefined,
) {
  const context = yield* resolveWorkspaceRootsContext();
  if (root === undefined || root.trim().length === 0) return context.defaultRoot;
  const validated = yield* validateWorkspaceRootInput(context, root);
  if (validated.empty) return context.defaultRoot;

  const matchExit = yield* Effect.exit(matchAllowedRootFromContext(context, root, validated));
  if (Exit.isSuccess(matchExit)) return matchExit.value;

  const resolved = yield* resolvePathWithinAllowedRoots(context, root);
  if (resolved === undefined) {
    return yield* invalidRequest(
      `Workspace root '${root}' is not allowed. Allowed roots: ${context.allowedRoots.join(", ")}.`,
    );
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const stat = yield* fileSystem.stat(resolved).pipe(Effect.option);
  if (Option.isNone(stat) || stat.value.type !== "Directory" || !hasGitEntrySync(resolved)) {
    return yield* invalidRequest(
      `Workspace root '${root}' is not allowed. Allowed roots: ${context.allowedRoots.join(", ")}.`,
    );
  }
  return resolved;
});

export const resolveSelectedWorkspaceRoot = Effect.fn(
  "WorkspaceHandlers.resolveSelectedWorkspaceRoot",
)(function* (root: string | undefined) {
  const context = yield* resolveWorkspaceRootsContext();
  if (root === undefined || root.trim().length === 0) return context.defaultRoot;
  return yield* matchAllowedRootFromContext(context, root);
});

const isRegisteredPublisherWorktree = Effect.fn("WorkspaceHandlers.isRegisteredPublisherWorktree")(
  function* (projectRoot: string, selected: string) {
    // Verify a thread worktree using its owning project's registry, never the selected root's gitfile.
    const path = yield* Path.Path;
    const gitDirectory = yield* Effect.promise(() =>
      NodeFS.promises.lstat(path.join(projectRoot, ".git")).then(
        (metadata) => (metadata.isDirectory() ? ".git" : undefined),
        (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "." : undefined),
      ),
    );
    if (gitDirectory === undefined) {
      return false;
    }
    const vcs = yield* VcsProcess.VcsProcess;
    const listing = yield* vcs
      .run({
        operation: "WorkspaceHandlers.authorizePublisherWorktree",
        command: "git",
        args: ["--git-dir=.", "worktree", "list", "--porcelain", "-z"],
        cwd: path.join(projectRoot, gitDirectory),
      })
      .pipe(Effect.option);
    return (
      Option.isSome(listing) &&
      listing.value.exitCode === 0 &&
      !listing.value.stdoutTruncated &&
      !listing.value.stdoutInvalidUtf8 &&
      listing.value.stdout
        .split("\0\0")
        .slice(1)
        .some((record) => {
          const [first, ...fields] = record.split("\0");
          return (
            first?.startsWith("worktree ") &&
            first.slice("worktree ".length).replaceAll("\\", "/") ===
              selected.replaceAll("\\", "/") &&
            !fields.some((field) => field === "bare" || field.startsWith("prunable"))
          );
        })
    );
  },
);

const resolveSelectedWritableWorkspaceRoot = Effect.fn(
  "WorkspaceHandlers.resolveSelectedWritableWorkspaceRoot",
)(function* (root: string | undefined, creating: boolean) {
  const context = yield* resolveWorkspaceRootsContext();
  const selected =
    root === undefined || root.trim().length === 0
      ? context.defaultRoot
      : creating
        ? context.allowedRoots.find(
            (candidate) => candidate.replaceAll("\\", "/") === root.replaceAll("\\", "/"),
          )
        : yield* matchAllowedRootFromContext(context, root);
  if (selected === undefined)
    return yield* invalidRequest("Select an exact configured workspace root for creation.");
  if (!context.writableRoots.includes(selected)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Workspace root '${selected}' is read-only for this worktree-isolated thread. Writes are confined to '${context.defaultRoot}'.`,
    });
  }
  if (!creating) return { root: selected, registeredWorktree: false, context };
  const configured = context.configuredPublisherRoots.find(
    (candidate) => candidate.replaceAll("\\", "/") === selected.replaceAll("\\", "/"),
  );
  const selectedRoot = configured ?? selected;
  const registeredWorktree =
    selectedRoot !== context.projectRoot &&
    (yield* isRegisteredPublisherWorktree(context.projectRoot, selectedRoot));
  if (configured === undefined && !registeredWorktree) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Missing-file creation requires an exact configured workspace or registered worktree.",
    });
  }
  return { root: selectedRoot, registeredWorktree, context };
});

const acquireSelectedWorkspaceAuthority = Effect.fn(
  "WorkspaceHandlers.acquireSelectedWorkspaceAuthority",
)(function* (requestedRoot: string | undefined, selected: string) {
  if ((yield* HostProcess.Platform) !== "win32") {
    return yield* invalidRequest(
      "Missing-file creation requires a Windows server on fixed local NTFS.",
    );
  }
  const authority = yield* openWorkspaceAuthority(selected).pipe(Effect.mapError(publishFailure));
  // The first selection limits what we can open. Authorize again while holding that object,
  // including the owning Git registry for a linked worktree, before the helper verifies its ID.
  const verified = yield* resolveSelectedWritableWorkspaceRoot(requestedRoot, true);
  if (verified.root !== selected) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "The selected writable workspace changed during authorization.",
    });
  }
  return { authority, registeredWorktree: verified.registeredWorktree };
});

/**
 * Resolves a relative or absolute path strictly inside one of `context.allowedRoots`
 * using fail-closed canonicalization and returns the path re-rooted under the
 * matching allowed root's configured canonical casing/form.
 */
export const resolvePathWithinAllowedRoots = Effect.fn(
  "WorkspaceHandlers.resolvePathWithinAllowedRoots",
)(function* (
  context: WorkspaceRootsContext,
  requestedPath: string,
  options?: { readonly writableOnly?: boolean },
) {
  if (requestedPath.includes("\0")) return undefined;
  const candidateRoots =
    options?.writableOnly === true ? context.writableRoots : context.allowedRoots;
  const path = yield* Path.Path;
  const resolveNativeIdentity = yield* WorkspaceNativePathIdentity;
  const allowMsysDrive =
    path.sep === "\\" || candidateRoots.some((candidate) => isWindowsShapedRoot(candidate));
  const sanitized = sanitizePathInput(requestedPath, { allowMsysDrive });
  if (sanitized.length === 0) return context.defaultRoot;

  const isAbs = isAbsolutePath(sanitized);
  if (!isAbs && hasEscapingDotDotSegment(context.defaultRoot, requestedPath, allowMsysDrive)) {
    return undefined;
  }
  const candidatePath = isAbs ? sanitized : path.resolve(context.defaultRoot, sanitized);
  const canonicalExit = yield* Effect.exit(canonicalizeFilesystemPath(candidatePath));
  if (Exit.isFailure(canonicalExit)) return undefined;
  const canonicalCandidate = canonicalExit.value;

  const rawNativeCandidate =
    resolveNativeIdentity(candidatePath) ?? resolveNativeIdentity(canonicalCandidate);
  const nativeCandidate =
    rawNativeCandidate !== undefined && rawNativeCandidate.trim().length > 0
      ? sanitizePathInput(rawNativeCandidate, { allowMsysDrive })
      : undefined;

  let bestMatch: { readonly configuredRoot: string; readonly relative: string } | undefined;
  for (const allowedRoot of candidateRoots) {
    const realRoot = context.realPathByAllowedRoot.get(allowedRoot);
    let relative =
      realRoot !== undefined ? relativeWithinRoot(realRoot, canonicalCandidate) : undefined;
    if (relative === undefined && nativeCandidate !== undefined) {
      const nativeRoot = context.nativeIdentityByAllowedRoot.get(allowedRoot);
      if (nativeRoot !== undefined) {
        relative = relativeWithinRoot(nativeRoot, nativeCandidate);
      }
    }
    if (relative === undefined) continue;
    if (isAbs && hasEscapingDotDotSegment(allowedRoot, requestedPath, allowMsysDrive)) {
      const nativeRoot = context.nativeIdentityByAllowedRoot.get(allowedRoot);
      if (
        nativeRoot === undefined ||
        hasEscapingDotDotSegment(nativeRoot, requestedPath, allowMsysDrive)
      ) {
        continue;
      }
    }
    if (bestMatch === undefined || allowedRoot.length > bestMatch.configuredRoot.length) {
      bestMatch = { configuredRoot: allowedRoot, relative };
    }
  }
  if (bestMatch === undefined) return undefined;
  return joinCanonicalRootAndRelative(bestMatch.configuredRoot, bestMatch.relative);
});

const resolveCanonicalAntigravityProvidersDir = Effect.fn(
  "WorkspaceHandlers.resolveCanonicalAntigravityProvidersDir",
)(function* () {
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isNone(serverConfig)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(serverConfig.value.stateDir, "providers", "antigravity");
  const canonical = yield* fileSystem.realPath(dir).pipe(Effect.option);
  return Option.isSome(canonical) ? canonical.value : undefined;
});

const extractAntigravityBrainRelativeSpillPath = (
  canonicalAntigravityDir: string,
  candidatePath: string,
): string | undefined => {
  const relFromProviders = relativeWithinRoot(canonicalAntigravityDir, candidatePath);
  if (relFromProviders === undefined || relFromProviders.length === 0) return undefined;
  const segments = relFromProviders.split("/");
  if (segments.length < 4) return undefined;
  const accountId = segments[0];
  if (
    accountId === undefined ||
    accountId.length === 0 ||
    accountId === "." ||
    accountId === ".."
  ) {
    return undefined;
  }
  if (segments[1] !== "antigravity-acp" || segments[2] !== "brain") return undefined;
  const brainRelative = segments.slice(3).join("/");
  return isAntigravitySpillOutputRelativePath(brainRelative) ? brainRelative : undefined;
};

const resolveAntigravitySpillReadScope = Effect.fn(
  "WorkspaceHandlers.resolveAntigravitySpillReadScope",
)(function* (rawRoot: string | undefined, rawPath: string) {
  if (rawPath.includes("\0") || (rawRoot !== undefined && rawRoot.includes("\0"))) {
    return undefined;
  }
  if (hasRawDotDotSegment(rawPath) || (rawRoot !== undefined && hasRawDotDotSegment(rawRoot))) {
    return undefined;
  }
  const canonicalAntigravityDir = yield* resolveCanonicalAntigravityProvidersDir();
  if (canonicalAntigravityDir === undefined) return undefined;

  const path = yield* Path.Path;
  const allowMsysDrive = path.sep === "\\" || isWindowsShapedRoot(canonicalAntigravityDir);
  const sanitizedPath = sanitizePathInput(rawPath, { allowMsysDrive });
  if (sanitizedPath.length === 0) return undefined;

  let candidateTarget: string;
  let canonicalRoot: string | undefined;
  if (rawRoot !== undefined && rawRoot.trim().length > 0) {
    const sanitizedRoot = sanitizePathInput(rawRoot, { allowMsysDrive });
    if (!isAbsolutePath(sanitizedRoot)) return undefined;
    const rootExit = yield* Effect.exit(canonicalizeFilesystemPath(sanitizedRoot));
    if (Exit.isFailure(rootExit)) return undefined;
    canonicalRoot = rootExit.value;
    candidateTarget = isAbsolutePath(sanitizedPath)
      ? sanitizedPath
      : path.resolve(canonicalRoot, sanitizedPath);
  } else {
    if (!isAbsolutePath(sanitizedPath)) return undefined;
    candidateTarget = sanitizedPath;
  }

  const targetExit = yield* Effect.exit(canonicalizeFilesystemPath(candidateTarget));
  if (Exit.isFailure(targetExit)) return undefined;
  const realTarget = targetExit.value;

  const brainRelative = extractAntigravityBrainRelativeSpillPath(
    canonicalAntigravityDir,
    realTarget,
  );
  if (brainRelative === undefined) return undefined;

  const relative =
    canonicalRoot !== undefined && !isAbsolutePath(sanitizedPath)
      ? (relativeWithinRoot(canonicalRoot, realTarget) ?? brainRelative)
      : brainRelative;

  return {
    root: canonicalRoot ?? canonicalAntigravityDir,
    target: realTarget,
    relative,
  };
});

/** Builds an `McpSanitizerRootContext` for pre-validation tool sanitization. */
export const resolveWorkspaceSanitizerContext = Effect.fn(
  "WorkspaceHandlers.resolveWorkspaceSanitizerContext",
)(function* (options?: { readonly confineToWritable?: boolean | undefined }) {
  const roots = yield* resolveWorkspaceRootsContext();
  const resolveNativeIdentity = yield* WorkspaceNativePathIdentity;
  const spillRoot = yield* resolveCanonicalAntigravityProvidersDir();
  return {
    defaultRoot: roots.defaultRoot,
    allowedRoots: roots.allowedRoots,
    nativeIdentityByAllowedRoot: roots.nativeIdentityByAllowedRoot,
    resolveNativeIdentity,
    hasGitEntry: hasGitEntrySync,
    worktreeConfinementRoot:
      options?.confineToWritable === true && roots.isWorktreeIsolated
        ? roots.defaultRoot
        : undefined,
    isAllowedSpillReadPath:
      spillRoot === undefined
        ? undefined
        : (sanitizedPath: string) =>
            !sanitizedPath.includes("\0") &&
            !hasRawDotDotSegment(sanitizedPath) &&
            extractAntigravityBrainRelativeSpillPath(spillRoot, sanitizedPath) !== undefined,
  } satisfies McpSanitizerRootContext;
});

export const resolveLessonFile = Effect.fn("WorkspaceHandlers.resolveLessonFile")(function* (
  root: string,
  file: ".agents/lessons.md" | "AGENTS.md",
) {
  const path = yield* Path.Path;
  if (path.sep !== "/" || !root.startsWith("/")) return yield* resolveInsideWorkspace(root, file);
  const realRoot = yield* canonicalizeFilesystemPath(root, true);
  const target = yield* canonicalizeFilesystemPath(path.join(realRoot, file), true);
  const relative = path.relative(realRoot, target);
  if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
    return yield* invalidRequest(`Path '${file}' escapes the workspace.`);
  }
  return { root: realRoot, target, relative };
});

/** Every path a tool touches must resolve inside the real workspace root. */
export const resolveInsideWorkspace = Effect.fn("WorkspaceHandlers.resolveInsideWorkspace")(
  function* (rootAbsolute: string, inputPath: string | undefined) {
    if (rootAbsolute.includes("\0")) {
      return yield* invalidRequest(`Workspace root '${rootAbsolute}' contains a NUL byte.`);
    }
    if (inputPath !== undefined && inputPath.includes("\0")) {
      return yield* invalidRequest(`Path '${inputPath}' contains a NUL byte.`);
    }
    const path = yield* Path.Path;
    const resolveNativeIdentity = yield* WorkspaceNativePathIdentity;
    const allowMsysDrive = path.sep === "\\" || isWindowsShapedRoot(rootAbsolute);
    const sanitizedRoot = sanitizePathInput(rootAbsolute, { allowMsysDrive });
    const realRoot = yield* canonicalizeFilesystemPath(sanitizedRoot);

    if (inputPath === undefined || inputPath === "" || inputPath === ".") {
      return { root: realRoot, target: realRoot, relative: "" };
    }
    if (
      hasEscapingDotDotSegment(sanitizedRoot, inputPath, allowMsysDrive) &&
      hasEscapingDotDotSegment(realRoot, inputPath, allowMsysDrive)
    ) {
      return yield* invalidRequest(`Path '${inputPath}' escapes the workspace.`);
    }
    const sanitizedInput = sanitizePathInput(inputPath, { allowMsysDrive });
    if (sanitizedInput === "" || sanitizedInput === ".") {
      return { root: realRoot, target: realRoot, relative: "" };
    }
    const resolved = isAbsolutePath(sanitizedInput)
      ? sanitizedInput
      : path.resolve(realRoot, sanitizedInput);
    const realTarget = yield* canonicalizeFilesystemPath(resolved);

    let relative = relativeWithinRoot(realRoot, realTarget);
    if (relative === undefined) {
      const nativeRoot = resolveNativeIdentity(sanitizedRoot) ?? resolveNativeIdentity(realRoot);
      const nativeTarget = resolveNativeIdentity(resolved) ?? resolveNativeIdentity(realTarget);
      if (nativeRoot !== undefined && nativeTarget !== undefined) {
        relative = relativeWithinRoot(nativeRoot, nativeTarget);
      }
    }
    if (relative === undefined) {
      return yield* invalidRequest(`Path '${inputPath}' escapes the workspace.`);
    }
    return { root: realRoot, target: realTarget, relative };
  },
);

const normalizeAssignedChecklistFilePath = (
  rawPath: string,
  options: {
    readonly caseInsensitive: boolean;
    readonly boundRoot?: string | undefined;
    readonly realBoundRoot?: string | undefined;
  },
): string | undefined => {
  if (rawPath.includes("\0")) return undefined;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return undefined;
  let candidate = trimmed;
  if (isAbsolutePath(trimmed)) {
    const relative =
      (options.boundRoot !== undefined
        ? relativeWithinRoot(options.boundRoot, trimmed)
        : undefined) ??
      (options.realBoundRoot !== undefined
        ? relativeWithinRoot(options.realBoundRoot, trimmed)
        : undefined);
    if (relative === undefined || relative.length === 0) return undefined;
    candidate = relative;
  }
  const parts: Array<string> = [];
  for (const segment of candidate.replaceAll("\\", "/").split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (parts.length === 0) return undefined;
  const normalized = parts.join("/");
  return options.caseInsensitive ? normalized.toLowerCase() : normalized;
};

interface AssignedChecklistScope {
  readonly checklistItemId: string;
  readonly boundRoot: string;
  readonly hasExplicitFiles: boolean;
  readonly allowedFiles: ReadonlySet<string> | undefined;
  readonly caseInsensitive: boolean;
}

const isSameAllowedRoot = (
  rootsContext: WorkspaceRootsContext,
  rootA: string,
  rootB: string,
): boolean => {
  if (normalizeRootForComparison(rootA) === normalizeRootForComparison(rootB)) return true;
  const realA = rootsContext.realPathByAllowedRoot.get(rootA);
  const realB = rootsContext.realPathByAllowedRoot.get(rootB);
  return (
    realA !== undefined &&
    realB !== undefined &&
    normalizeRootForComparison(realA) === normalizeRootForComparison(realB)
  );
};

export const resolveAssignedChecklistScope = Effect.fn(
  "WorkspaceHandlers.resolveAssignedChecklistScope",
)(function* (
  rootsContext: WorkspaceRootsContext,
  checklistItem: {
    readonly id: string;
    readonly root?: string | undefined;
    readonly files?: ReadonlyArray<string> | undefined;
  },
  delegatedRoot?: string | undefined,
) {
  let boundRoot: string;
  if (rootsContext.isWorktreeIsolated) {
    boundRoot = rootsContext.defaultRoot;
  } else {
    const rawBoundRoot = delegatedRoot?.trim() || checklistItem.root?.trim() || undefined;
    if (rawBoundRoot !== undefined) {
      const resolved = yield* resolvePathWithinAllowedRoots(rootsContext, rawBoundRoot);
      if (resolved === undefined || !rootsContext.allowedRoots.includes(resolved)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Assigned root '${rawBoundRoot}' for checklist item '${checklistItem.id}' is outside the calling thread's allowed workspace roots.`,
        });
      }
      boundRoot = resolved;
    } else {
      boundRoot = rootsContext.defaultRoot;
    }
  }
  const caseInsensitive =
    isWindowsShapedRoot(boundRoot) || (yield* HostProcess.Platform) === "win32";
  const realBoundRoot = rootsContext.realPathByAllowedRoot.get(boundRoot);
  if (checklistItem.files === undefined || checklistItem.files.length === 0) {
    return {
      checklistItemId: checklistItem.id,
      boundRoot,
      hasExplicitFiles: false,
      allowedFiles: undefined,
      caseInsensitive,
    } satisfies AssignedChecklistScope;
  }
  const allowedFiles = new Set<string>();
  for (const file of checklistItem.files) {
    const normalized = normalizeAssignedChecklistFilePath(file, {
      caseInsensitive,
      boundRoot,
      realBoundRoot,
    });
    if (normalized !== undefined) allowedFiles.add(normalized);
  }
  return {
    checklistItemId: checklistItem.id,
    boundRoot,
    hasExplicitFiles: true,
    allowedFiles,
    caseInsensitive,
  } satisfies AssignedChecklistScope;
});

export const assertPathsWithinAssignedChecklistScope = Effect.fn(
  "WorkspaceHandlers.assertPathsWithinAssignedChecklistScope",
)(function* (
  rootsContext: WorkspaceRootsContext,
  assignedScope: AssignedChecklistScope,
  targetCwd: string,
  options:
    | { readonly mode: "write"; readonly relativePath: string }
    | { readonly mode: "verify_root_only" }
    | { readonly mode: "verify"; readonly paths: ReadonlyArray<string> },
) {
  let cwdRelativeToBoundRoot = "";
  if (options.mode === "write") {
    if (!isSameAllowedRoot(rootsContext, targetCwd, assignedScope.boundRoot)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Workspace root '${targetCwd}' is outside the bound root '${assignedScope.boundRoot}' for checklist item '${assignedScope.checklistItemId}'.`,
      });
    }
  } else if (!isSameAllowedRoot(rootsContext, targetCwd, assignedScope.boundRoot)) {
    const realBoundRoot = rootsContext.realPathByAllowedRoot.get(assignedScope.boundRoot);
    const relativeCwd =
      relativeWithinRoot(assignedScope.boundRoot, targetCwd) ??
      (realBoundRoot !== undefined ? relativeWithinRoot(realBoundRoot, targetCwd) : undefined);
    if (relativeCwd === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Requested cwd '${targetCwd}' is outside the bound root '${assignedScope.boundRoot}' for checklist item '${assignedScope.checklistItemId}'.`,
      });
    }
    cwdRelativeToBoundRoot = relativeCwd;
  }

  if (!assignedScope.hasExplicitFiles || options.mode === "verify_root_only") {
    return;
  }
  const allowedFiles = assignedScope.allowedFiles!;
  if (options.mode === "write") {
    const normalized = normalizeAssignedChecklistFilePath(options.relativePath, {
      caseInsensitive: assignedScope.caseInsensitive,
    });
    if (normalized === undefined || !allowedFiles.has(normalized)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Path '${options.relativePath}' is outside the assigned file scope for checklist item '${assignedScope.checklistItemId}'.`,
      });
    }
    return;
  }

  const path = yield* Path.Path;
  const allowMsysDrive = path.sep === "\\" || isWindowsShapedRoot(assignedScope.boundRoot);
  for (const rawPath of options.paths) {
    if (rawPath.includes("\0") || rawPath.trim().length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Verification target '${rawPath}' is outside the assigned file scope for checklist item '${assignedScope.checklistItemId}'.`,
      });
    }
    const sanitized = sanitizePathInput(rawPath, { allowMsysDrive });
    const candidateForBoundRoot =
      !isAbsolutePath(sanitized) && cwdRelativeToBoundRoot.length > 0
        ? `${cwdRelativeToBoundRoot}/${sanitized}`
        : sanitized;
    const resolved = yield* resolveInsideWorkspace(
      assignedScope.boundRoot,
      candidateForBoundRoot,
    ).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Verification target '${rawPath}' is outside the assigned file scope for checklist item '${assignedScope.checklistItemId}'.`,
          }),
      ),
    );
    const normalized = normalizeAssignedChecklistFilePath(resolved.relative, {
      caseInsensitive: assignedScope.caseInsensitive,
    });
    if (normalized === undefined || !allowedFiles.has(normalized)) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Verification target '${rawPath}' is outside the assigned file scope for checklist item '${assignedScope.checklistItemId}'.`,
      });
    }
  }
});

const directoryFingerprint = Effect.fn("WorkspaceHandlers.directoryFingerprint")(function* (
  rootAbsolute: string,
) {
  const parts: string[] = [];
  const walk = (directory: string, relative: string): Promise<void> =>
    NodeFS.promises
      .readdir(directory, { withFileTypes: true })
      .then(async (children) => {
        parts.push(`${relative}:${children.length}`);
        for (const child of children) {
          if (parts.length > MAX_WALK_ENTRIES) return;
          if (!child.isDirectory() || SKIP_DIRECTORIES.has(child.name)) continue;
          const childAbsolute = `${directory}/${child.name}`;
          const stats = await NodeFS.promises.stat(childAbsolute).catch(() => null);
          if (stats === null || !stats.isDirectory()) continue;
          const childRelative = relative ? `${relative}/${child.name}` : child.name;
          parts.push(`${childRelative}:${Math.floor(stats.mtimeMs)}`);
          await walk(childAbsolute, childRelative);
        }
      })
      .catch(() => undefined);
  yield* Effect.promise(() => walk(rootAbsolute, ""));
  return `dirs:${fnv(parts.join("\n"))}`;
});

/**
 * For a repository the fingerprint is the status porcelain stream: every tracked
 * content change, rename, and untracked file shows up in it. Outside git, the
 * directory scan's mtimes and entry counts catch structural changes.
 */
const workspaceFingerprint = Effect.fn("WorkspaceHandlers.workspaceFingerprint")(function* (
  rootAbsolute: string,
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const status = yield* vcs
    .run({
      operation: "WorkspaceHandlers.fingerprint",
      command: "git",
      args: ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
      cwd: rootAbsolute,
      allowNonZeroExit: true,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: 16 * 1024 * 1024,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (status !== undefined && status.exitCode === 0) {
    return `git:${fnv(status.stdout)}`;
  }
  return yield* directoryFingerprint(rootAbsolute);
});

interface MapCacheEntry {
  readonly fingerprint: string;
  readonly entries: ReadonlyArray<WalkedEntry>;
  readonly truncated: boolean;
}

const mapCache = new Map<string, MapCacheEntry>();

const cachedWalk = Effect.fn("WorkspaceHandlers.cachedWalk")(function* (
  rootAbsolute: string,
  refresh: boolean | undefined,
) {
  const fingerprint = yield* workspaceFingerprint(rootAbsolute);
  const cached = mapCache.get(rootAbsolute);
  if (refresh !== true && cached !== undefined && cached.fingerprint === fingerprint) {
    mapCache.delete(rootAbsolute);
    mapCache.set(rootAbsolute, cached);
    return cached;
  }
  const walked = yield* walkWorkspace(rootAbsolute, "");
  const entry: MapCacheEntry = {
    fingerprint,
    entries: walked.entries,
    truncated: walked.truncated,
  };
  mapCache.delete(rootAbsolute);
  mapCache.set(rootAbsolute, entry);
  while (mapCache.size > MAX_MAP_CACHE_ROOTS) {
    const oldest = mapCache.keys().next();
    if (oldest.done) break;
    mapCache.delete(oldest.value);
  }
  return entry;
});

interface TreeNode extends FormatMapNode {
  readonly path: string;
  children?: TreeNode[];
}

const sortTree = (nodes: TreeNode[]) => {
  nodes.sort((a, b) =>
    a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1,
  );
  for (const node of nodes) {
    if (node.children !== undefined) sortTree(node.children);
  }
};

const buildTree = (
  entries: ReadonlyArray<WalkedEntry>,
  scopeRelative: string,
  depth: number,
): { tree: TreeNode[]; fileCount: number; dirCount: number } => {
  const scoped = entries.filter(
    (entry) =>
      entry.path !== scopeRelative &&
      (scopeRelative === "" || entry.path.startsWith(`${scopeRelative}/`)),
  );
  let fileCount = 0;
  let dirCount = 0;
  const roots: TreeNode[] = [];
  const directories = new Map<string, TreeNode>();
  for (const entry of scoped) {
    if (entry.kind === "file") fileCount += 1;
    else dirCount += 1;
    const rest = entry.path.slice(scopeRelative ? scopeRelative.length + 1 : 0);
    const segments = rest.split("/");
    if (segments.length > depth) continue;
    let siblings = roots;
    let prefix = scopeRelative;
    for (let index = 0; index < segments.length - 1; index += 1) {
      prefix = prefix ? `${prefix}/${segments[index]}` : segments[index]!;
      let parent = directories.get(prefix);
      if (parent === undefined) {
        parent = { name: segments[index]!, path: prefix, kind: "directory", children: [] };
        directories.set(prefix, parent);
        siblings.push(parent);
      }
      siblings = parent.children!;
    }
    const name = segments[segments.length - 1]!;
    if (entry.kind === "directory") {
      const existing = directories.get(entry.path);
      if (existing === undefined) {
        const node: TreeNode = { name, path: entry.path, kind: "directory", children: [] };
        directories.set(entry.path, node);
        siblings.push(node);
      }
      continue;
    }
    siblings.push({
      name,
      path: entry.path,
      kind: "file",
      ...(entry.size === undefined ? {} : { size: entry.size }),
    });
  }
  sortTree(roots);
  return { tree: roots, fileCount, dirCount };
};

const cutLine = (line: string): string => {
  if (line.length <= MAX_CONTEXT_LINE_CHARS) return line;
  const last = line.charCodeAt(MAX_CONTEXT_LINE_CHARS - 1);
  const end =
    last >= 0xd800 && last <= 0xdbff ? MAX_CONTEXT_LINE_CHARS - 1 : MAX_CONTEXT_LINE_CHARS;
  return line.slice(0, end);
};

const isBinaryBytes = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.byteLength, 1024);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
};

const workspaceReadUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const binaryReadUnsupportedFailure = (input: {
  readonly path: string;
  readonly reason: string;
  readonly sliceLabel?: string | undefined;
}): OrchestratorMcpFailure =>
  invalidRequest(
    JSON.stringify({
      status: "unsupported",
      operation: "ec_ws_read",
      ...(input.sliceLabel === undefined ? {} : { slice: input.sliceLabel }),
      path: input.path,
      reason: input.reason,
      needed:
        "UTF-8 text file without NUL bytes; inspect binary files with a binary-aware tool instead of ec_ws_read.",
    }),
  );

const decodeWorkspaceReadText = (input: {
  readonly bytes: Uint8Array;
  readonly path: string;
  readonly sliceLabel?: string | undefined;
}): Effect.Effect<string, OrchestratorMcpFailure> => {
  if (isBinaryBytes(input.bytes) || input.bytes.includes(0)) {
    return Effect.fail(
      binaryReadUnsupportedFailure({
        path: input.path,
        sliceLabel: input.sliceLabel,
        reason: "Binary file detected (contains NUL bytes) before UTF-8 decoding.",
      }),
    );
  }
  return Effect.try({
    try: () => workspaceReadUtf8Decoder.decode(input.bytes),
    catch: () =>
      binaryReadUnsupportedFailure({
        path: input.path,
        sliceLabel: input.sliceLabel,
        reason: "Binary or non-UTF-8 file detected (invalid UTF-8 byte sequence).",
      }),
  });
};

const isBinaryText = (text: string) => text.slice(0, 1024).includes("\u0000");

interface LineHit {
  readonly line: number;
  readonly column: number;
  readonly context: string;
  before?: string[];
  after?: string[];
}

/** Counts every match; keeps line details only for the first MAX_MATCHES_PER_FILE. */
const searchFileLines = (
  lines: ReadonlyArray<string>,
  matcher: RegExp,
  contextLines: number,
): { total: number; hits: LineHit[] } => {
  const hits: LineHit[] = [];
  let total = 0;
  for (let index = 0; index < lines.length; index += 1) {
    matcher.lastIndex = 0;
    const match = matcher.exec(lines[index]!);
    if (match === null) continue;
    total += 1;
    if (hits.length >= MAX_MATCHES_PER_FILE) continue;
    hits.push({
      line: index + 1,
      column: match.index + 1,
      context: cutLine(lines[index]!),
      ...(contextLines > 0
        ? {
            before: lines.slice(Math.max(0, index - contextLines), index).map(cutLine),
            after: lines.slice(index + 1, index + 1 + contextLines).map(cutLine),
          }
        : {}),
    });
  }
  return { total, hits };
};

const searchFileLinesWindowed = (
  lines: ReadonlyArray<string>,
  matcher: RegExp,
  contextLines: number,
  windowStart: number,
  windowEnd: number,
  startingMatchIndex: number,
): { readonly fileMatches: number; readonly hits: LineHit[] } => {
  const hits: LineHit[] = [];
  let fileMatches = 0;
  for (let index = 0; index < lines.length; index += 1) {
    matcher.lastIndex = 0;
    const match = matcher.exec(lines[index]!);
    if (match === null) continue;
    const globalMatchIndex = startingMatchIndex + fileMatches;
    fileMatches += 1;
    if (globalMatchIndex < windowStart || globalMatchIndex >= windowEnd) continue;
    hits.push({
      line: index + 1,
      column: match.index + 1,
      context: cutLine(lines[index]!),
      ...(contextLines > 0
        ? {
            before: lines.slice(Math.max(0, index - contextLines), index).map(cutLine),
            after: lines.slice(index + 1, index + 1 + contextLines).map(cutLine),
          }
        : {}),
    });
  }
  return { fileMatches, hits };
};

const smartCaseSensitive = (input: {
  readonly query: string;
  readonly case_sensitive?: boolean | undefined;
  readonly caseSensitive?: boolean | undefined;
}): boolean =>
  input.case_sensitive ?? input.caseSensitive ?? input.query !== input.query.toLowerCase();

/**
 * Ripgrep's smart case: an all-lowercase query matches case-insensitively unless
 * case_sensitive forces it. literal queries are escaped before compiling.
 */
const compileQuery = (input: {
  readonly query: string;
  readonly literal?: boolean | undefined;
  readonly case_sensitive?: boolean | undefined;
  readonly caseSensitive?: boolean | undefined;
}): RegExp | null => {
  const source = input.literal === true ? escapeRegExp(input.query) : input.query;
  const caseSensitive = smartCaseSensitive(input);
  try {
    return new RegExp(source, caseSensitive ? "g" : "gi");
  } catch {
    return null;
  }
};

const fileInSearchScope = (filePath: string, scopeRelative: string): boolean =>
  scopeRelative === "" || filePath === scopeRelative || filePath.startsWith(`${scopeRelative}/`);

const expandGlobBraces = (pattern: string): ReadonlyArray<string> => {
  const match = /\{([^{}]+)\}/.exec(pattern);
  if (match === null || match[1] === undefined) return [pattern];
  const options = match[1].split(",");
  return options.flatMap((option) =>
    expandGlobBraces(
      pattern.slice(0, match.index) + option + pattern.slice(match.index + match[0].length),
    ),
  );
};

const globToRegExp = (glob: string): RegExp => {
  const normalizedGlob = glob.replaceAll("\\", "/");
  const source = expandGlobBraces(normalizedGlob)
    .map((rawAlternative) => {
      const hasPathSeparator = rawAlternative.includes("/");
      const pattern = rawAlternative.replace(/^(?:\.\/|\/)+/, "");
      let out = "";
      for (let index = 0; index < pattern.length; index += 1) {
        const char = pattern[index]!;
        if (pattern.startsWith("**/", index)) {
          out += "(?:.*/)?";
          index += 2;
          continue;
        }
        if (char === "*" && pattern[index + 1] === "*") {
          out += ".*";
          index += 1;
          continue;
        }
        if (char === "*") {
          out += "[^/]*";
          continue;
        }
        if (char === "?") {
          out += "[^/]";
          continue;
        }
        out += /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
      }
      return hasPathSeparator ? out : `(?:.*/)?${out}`;
    })
    .join("|");
  return new RegExp(`^(?:${source})$`);
};

const fileMatchesGlob = (filePath: string, glob: string | undefined): boolean => {
  if (glob === undefined) return true;
  return globToRegExp(glob).test(filePath.replaceAll("\\", "/"));
};

const workspaceRelativeIndexedPath = (matchPath: string, indexedUnderRelative: string): string => {
  if (indexedUnderRelative === "") return matchPath;
  if (matchPath === indexedUnderRelative || matchPath.startsWith(`${indexedUnderRelative}/`)) {
    return matchPath;
  }
  return `${indexedUnderRelative}/${matchPath}`.replaceAll("//", "/");
};

const isDeferredVendorPath = (relativePath: string): boolean => {
  const slash = relativePath.indexOf("/");
  if (slash === -1) return false;
  return DEFERRED_VENDOR_ROOTS.has(relativePath.slice(0, slash));
};

const compareSearchFilePaths = (left: string, right: string): number => {
  const leftDeferred = isDeferredVendorPath(left);
  const rightDeferred = isDeferredVendorPath(right);
  if (leftDeferred !== rightDeferred) return leftDeferred ? 1 : -1;
  return left.localeCompare(right);
};

const isExcludedByIgnoreMap = (
  layersByDir: ReadonlyMap<string, IgnoreLayer>,
  relativePath: string,
): boolean => {
  if (relativePath === "") return false;
  const segments = relativePath.split("/");
  const rootLayer = layersByDir.get("");
  const activeLayers: IgnoreLayer[] = rootLayer === undefined ? [] : [rootLayer];
  let dirRelative = "";
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    if (SKIP_DIRECTORIES.has(segment)) return true;
    dirRelative = dirRelative.length === 0 ? segment : `${dirRelative}/${segment}`;
    if (decidePath(activeLayers, dirRelative, true) === "ignored") return true;
    const dirLayer = layersByDir.get(dirRelative);
    if (dirLayer !== undefined) activeLayers.push(dirLayer);
  }
  if (SKIP_DIRECTORIES.has(segments[segments.length - 1]!)) return true;
  return decidePath(activeLayers, relativePath, false) === "ignored";
};

const loadIndexedMatchIgnoreLayers = Effect.fn("WorkspaceHandlers.loadIndexedMatchIgnoreLayers")(
  function* (
    rootAbsolute: string,
    scopeRelative: string,
    indexedUnderRelative: string,
    matches: ReadonlyArray<{ readonly path: string }>,
    glob: string | undefined,
  ) {
    const path = yield* Path.Path;
    const ancestorLayers = yield* loadAncestorIgnoreLayers(rootAbsolute, scopeRelative, true);
    const layersByDir = new Map<string, IgnoreLayer>();
    for (const layer of ancestorLayers) {
      layersByDir.set(layer.directory, layer);
    }
    for (const match of matches) {
      const normalized = workspaceRelativeIndexedPath(match.path, indexedUnderRelative);
      if (!fileInSearchScope(normalized, scopeRelative) || !fileMatchesGlob(normalized, glob)) {
        continue;
      }
      const segments = normalized.split("/");
      let dirRelative = "";
      for (let index = 0; index < segments.length - 1; index += 1) {
        const segment = segments[index]!;
        if (SKIP_DIRECTORIES.has(segment)) break;
        dirRelative = dirRelative.length === 0 ? segment : `${dirRelative}/${segment}`;
        if (!layersByDir.has(dirRelative)) {
          layersByDir.set(dirRelative, {
            directory: dirRelative,
            ...(yield* readIgnoreLayers(path.join(rootAbsolute, dirRelative))),
          });
        }
      }
    }
    return layersByDir;
  },
);

interface SearchFileCandidate {
  readonly path: string;
  readonly size?: number;
  readonly symlink?: true;
}

const walkEligibleSearchFiles = Effect.fn("WorkspaceHandlers.walkEligibleSearchFiles")(function* (
  rootAbsolute: string,
  scopeRelative: string,
  glob: string | undefined,
  pathsOnly = false,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const eligibleFiles: SearchFileCandidate[] = [];
  let walkTruncated = false;
  let unreadableDirectory = false;
  const deferVendorTrees = walkDefersVendorTrees(scopeRelative);
  const startLayers = yield* loadAncestorIgnoreLayers(rootAbsolute, scopeRelative, false);

  if (scopeRelative !== "") {
    const scopeSegments = scopeRelative.split("/");
    let prefix = "";
    for (let index = 0; index < scopeSegments.length; index += 1) {
      const segment = scopeSegments[index]!;
      if (SKIP_DIRECTORIES.has(segment))
        return { files: eligibleFiles, walkTruncated, unreadableDirectory };
      prefix = prefix.length === 0 ? segment : `${prefix}/${segment}`;
      if (decidePath(startLayers, prefix, true) === "ignored") {
        return { files: eligibleFiles, walkTruncated, unreadableDirectory };
      }
    }
  }

  const walk: (
    absoluteDirectory: string,
    relativeDirectory: string,
    layers: ReadonlyArray<IgnoreLayer>,
  ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> = Effect.fn(
    "WorkspaceHandlers.walkEligibleSearchFiles.dir",
  )(function* (absoluteDirectory, relativeDirectory, layers) {
    if (walkTruncated) return;
    const children = yield* Effect.promise(() =>
      NodeFS.promises.readdir(absoluteDirectory, { withFileTypes: true }).catch(() => null),
    );
    if (children === null) {
      unreadableDirectory = true;
      return;
    }
    const layer =
      relativeDirectory === ""
        ? layers[0]!
        : { directory: relativeDirectory, ...(yield* readIgnoreLayers(absoluteDirectory)) };
    const nextLayers = relativeDirectory === "" ? layers : [...layers, layer];
    const dirs: Array<{ name: string; relative: string }> = [];
    const files: SearchFileCandidate[] = [];
    for (const child of children) {
      const relative = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name;
      if (child.isDirectory()) {
        if (SKIP_DIRECTORIES.has(child.name)) continue;
        if (decidePath(nextLayers, relative, true) === "ignored") continue;
        dirs.push({ name: child.name, relative });
        continue;
      }
      if (child.isSymbolicLink()) {
        const childAbsolute = path.join(absoluteDirectory, child.name);
        const stats = yield* Effect.promise(() =>
          NodeFS.promises.stat(childAbsolute).catch(() => null),
        );
        if (stats === null || !stats.isFile()) continue;
        const realTarget = yield* fileSystem
          .realPath(childAbsolute)
          .pipe(Effect.orElseSucceed(() => null));
        if (realTarget === null) continue;
        const targetRel = path.relative(rootAbsolute, realTarget);
        if (
          targetRel === ".." ||
          targetRel.startsWith(`..${path.sep}`) ||
          path.isAbsolute(targetRel)
        ) {
          continue;
        }
        if (decidePath(nextLayers, relative, false) === "ignored") continue;
        if (!fileMatchesGlob(relative, glob)) continue;
        files.push({ path: relative, size: stats.size, symlink: true });
        continue;
      }
      if (!child.isFile() || decidePath(nextLayers, relative, false) === "ignored") continue;
      if (!fileMatchesGlob(relative, glob)) continue;
      if (pathsOnly) {
        files.push({ path: relative });
        continue;
      }
      const size = yield* Effect.promise(() =>
        NodeFS.promises.stat(path.join(absoluteDirectory, child.name)).then(
          (stats) => stats.size,
          () => undefined,
        ),
      );
      files.push({ path: relative, ...(size === undefined ? {} : { size }) });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.path.localeCompare(b.path));
    for (const file of files) {
      if (eligibleFiles.length >= MAX_WALK_ENTRIES) {
        walkTruncated = true;
        return;
      }
      eligibleFiles.push(file);
    }
    const activeDirs: typeof dirs = [];
    const deferredDirs: typeof dirs = [];
    for (const directory of dirs) {
      if (isDeferredVendorDir(directory.name, relativeDirectory, deferVendorTrees)) {
        deferredDirs.push(directory);
      } else {
        activeDirs.push(directory);
      }
    }
    for (const directory of [...activeDirs, ...deferredDirs]) {
      if (walkTruncated) return;
      yield* walk(path.join(absoluteDirectory, directory.name), directory.relative, nextLayers);
    }
  });

  yield* walk(path.join(rootAbsolute, scopeRelative), scopeRelative, startLayers);
  eligibleFiles.sort((left, right) => compareSearchFilePaths(left.path, right.path));
  return { files: eligibleFiles, walkTruncated, unreadableDirectory };
});

const toEnclosingSymbol = (
  spans: ReadonlyArray<SymbolSpan> | undefined,
  line: number,
): FormatSearchHit["enclosingSymbol"] => {
  if (spans === undefined || spans.length === 0) return undefined;
  const span = findEnclosingSymbolSpan(spans, line);
  if (span === undefined) return undefined;
  return {
    kind: span.kind,
    name: span.qualifiedName ?? span.name,
    startLine: span.startLine,
    endLine: span.endLine,
  };
};

const searchWorkspaceByWalk = Effect.fn("WorkspaceHandlers.searchWorkspaceByWalk")(
  function* (input: {
    readonly context_lines: number;
    readonly scope: { readonly root: string; readonly relative: string; readonly target: string };
    readonly matcher: RegExp;
    readonly glob?: string | undefined;
    readonly offset: number;
    readonly hitCap: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const walked = yield* walkEligibleSearchFiles(
      input.scope.root,
      input.scope.relative,
      input.glob,
    );
    const hits: Array<FormatSearchHit> = [];
    let totalMatches = 0;
    let skippedOversized = false;
    const windowStart = input.offset;
    const windowEnd = input.offset + input.hitCap;
    for (const candidate of walked.files) {
      const resolvedSize = candidate.size ?? 0;
      if (resolvedSize > MAX_SEARCH_FILE_BYTES) {
        skippedOversized = true;
        continue;
      }
      const bytes = yield* fileSystem
        .readFile(path.join(input.scope.root, candidate.path))
        .pipe(Effect.orElseSucceed(() => null));
      if (bytes === null) continue;
      if (bytes.byteLength > MAX_SEARCH_FILE_BYTES) {
        skippedOversized = true;
        continue;
      }
      if (isBinaryBytes(bytes)) continue;
      const text = Buffer.from(bytes).toString("utf8");
      const fileLines = splitSourceLines(text);
      const found = searchFileLinesWindowed(
        fileLines,
        input.matcher,
        input.context_lines,
        windowStart,
        windowEnd,
        totalMatches,
      );
      totalMatches += found.fileMatches;
      if (found.hits.length > 0) {
        const language = languageOf(candidate.path);
        const symbolLang = detectSymbolLanguage(candidate.path);
        const spans = symbolLang !== undefined ? scanSymbolSpans(symbolLang, fileLines) : undefined;
        for (const hit of found.hits) {
          const enclosingSymbol = toEnclosingSymbol(spans, hit.line);
          hits.push({
            file: candidate.path,
            language,
            ...hit,
            ...(enclosingSymbol === undefined ? {} : { enclosingSymbol }),
          });
        }
      }
    }
    const countComplete = !walked.walkTruncated && !skippedOversized;
    const hasMore = input.offset + hits.length < totalMatches;
    const nextCursor = hasMore ? String(input.offset + hits.length) : undefined;
    return {
      totalHits: totalMatches,
      totalMatches,
      offset: input.offset,
      nextCursor,
      truncated: hasMore || !countComplete,
      countComplete,
      hits,
    };
  },
);

type MutableSearchHit = LineHit & {
  file: string;
  language: string;
  enclosingSymbol?: FormatSearchHit["enclosingSymbol"];
};

const attachSearchContextAndSymbols = Effect.fn("WorkspaceHandlers.attachSearchContextAndSymbols")(
  function* (
    hits: Array<MutableSearchHit>,
    input: {
      readonly context_lines: number;
      readonly root: string;
    },
  ) {
    if (hits.length === 0) return hits;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const byFile = new Map<string, Array<MutableSearchHit>>();
    for (const hit of hits) {
      const group = byFile.get(hit.file);
      if (group === undefined) byFile.set(hit.file, [hit]);
      else group.push(hit);
    }
    for (const [file, fileHits] of byFile) {
      const symbolLang = detectSymbolLanguage(file);
      if (input.context_lines === 0 && symbolLang === undefined) continue;
      const target = path.join(input.root, file);
      const info = yield* fileSystem.stat(target).pipe(Effect.orElseSucceed(() => null));
      if (info === null || Number(info.size) > MAX_READ_FILE_BYTES) continue;
      const text = yield* fileSystem.readFileString(target).pipe(Effect.orElseSucceed(() => null));
      if (text === null) continue;
      const lines = splitSourceLines(text);
      const spans =
        symbolLang !== undefined && Number(info.size) <= MAX_SEARCH_FILE_BYTES
          ? scanSymbolSpans(symbolLang, lines)
          : undefined;
      for (const hit of fileHits) {
        if (input.context_lines > 0) {
          const index = hit.line - 1;
          hit.before = lines.slice(Math.max(0, index - input.context_lines), index).map(cutLine);
          hit.after = lines.slice(index + 1, index + 1 + input.context_lines).map(cutLine);
        }
        const enclosingSymbol = toEnclosingSymbol(spans, hit.line);
        if (enclosingSymbol !== undefined) {
          hit.enclosingSymbol = enclosingSymbol;
        }
      }
    }
    return hits;
  },
);

const searchIndexedContents = Effect.fn("WorkspaceHandlers.searchIndexedContents")(function* (
  cwd: string,
  input: Parameters<typeof smartCaseSensitive>[0] & { readonly literal?: boolean | undefined },
) {
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const indexed = yield* workspaceEntries
    .searchContents({
      cwd,
      query: input.query,
      limit: INDEXED_CONTENT_SEARCH_LIMIT,
      caseSensitive: smartCaseSensitive(input),
      wholeWord: false,
      useRegex: input.literal !== true,
    })
    .pipe(Effect.option);
  return Option.isSome(indexed) &&
    !indexed.value.truncated &&
    indexed.value.regexFallbackError === undefined
    ? indexed.value.matches
    : undefined;
});

const searchFilesCompact = Effect.fn("WorkspaceHandlers.searchFilesCompact")(function* (
  scope: { readonly root: string; readonly relative: string; readonly target: string },
  scopeInfo: FileSystem.File.Info,
  input: {
    readonly glob?: string | undefined;
    readonly literal?: boolean | undefined;
    readonly case_sensitive?: boolean | undefined;
    readonly caseSensitive?: boolean | undefined;
  },
  query: string,
  matcher: RegExp | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const singleFile = scopeInfo.type === "File";
  const selectedFiles: SearchFileCandidate[] = [];
  if (
    singleFile &&
    fileMatchesGlob(scope.relative, input.glob) &&
    (yield* isSingleFileEligibleForSearch(scope.root, scope.relative))
  ) {
    selectedFiles.push({ path: scope.relative, size: Number(scopeInfo.size) });
  }
  const walked = singleFile
    ? { files: selectedFiles, walkTruncated: false, unreadableDirectory: false }
    : yield* walkEligibleSearchFiles(scope.root, scope.relative, input.glob, matcher === undefined);
  let countComplete = !walked.walkTruncated && !walked.unreadableDirectory;
  if (matcher === undefined) return { files: walked.files, countComplete, totalMatches: undefined };

  const maxFileBytes = singleFile ? MAX_READ_FILE_BYTES : MAX_SEARCH_FILE_BYTES;
  // The walk supplies eligibility and size even for files the index omits.
  const indexed =
    singleFile || walked.files.length === 0
      ? undefined
      : yield* searchIndexedContents(scope.target, { ...input, query });
  const indexedByFile = new Map<string, Set<number>>();
  for (const hit of indexed ?? []) {
    const file = scope.relative === "" ? hit.path : `${scope.relative}/${hit.path}`;
    const lines = indexedByFile.get(file);
    if (lines === undefined) indexedByFile.set(file, new Set([hit.lineNumber]));
    else lines.add(hit.lineNumber);
  }

  const files: SearchFileResult[] = [];
  let totalMatches = 0;
  for (const candidate of walked.files) {
    if (candidate.size !== undefined && candidate.size > maxFileBytes) {
      countComplete = false;
      continue;
    }

    let count: number;
    let firstLine: number;
    if (indexed !== undefined && candidate.size !== undefined && candidate.symlink !== true) {
      const lines = indexedByFile.get(candidate.path);
      if (lines === undefined) continue;
      count = lines.size;
      firstLine = Math.min(...lines);
    } else {
      const bytes = yield* fileSystem
        .readFile(path.join(scope.root, candidate.path))
        .pipe(Effect.orElseSucceed(() => null));
      if (bytes === null || bytes.byteLength > maxFileBytes) {
        countComplete = false;
        continue;
      }
      if (isBinaryBytes(bytes)) continue;
      const lines = splitSourceLines(Buffer.from(bytes).toString("utf8"));
      const found = searchFileLinesWindowed(lines, matcher, 0, 0, 1, 0);
      const first = found.hits[0];
      if (first === undefined) continue;
      count = found.fileMatches;
      firstLine = first.line;
    }
    totalMatches += count;
    files.push({ path: candidate.path, match: { count, firstLine } });
  }
  return { files, countComplete, totalMatches };
});

const mapIndexedContentMatches = (
  matches: ReadonlyArray<{
    readonly path: string;
    readonly lineNumber: number;
    readonly lineContent: string;
    readonly matchRanges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  }>,
  scopeRelative: string,
  indexedUnderRelative: string,
  contextLines: number,
  glob: string | undefined,
  offset: number,
  hitCap: number,
  ignoreLayers?: ReadonlyMap<string, IgnoreLayer>,
): {
  hits: Array<MutableSearchHit>;
  scopedMatchCount: number;
} => {
  const scoped = matches
    .map((match) => ({
      ...match,
      path: workspaceRelativeIndexedPath(match.path, indexedUnderRelative),
    }))
    .filter(
      (match) =>
        fileInSearchScope(match.path, scopeRelative) &&
        fileMatchesGlob(match.path, glob) &&
        (ignoreLayers === undefined || !isExcludedByIgnoreMap(ignoreLayers, match.path)),
    )
    .sort(
      (left, right) =>
        compareSearchFilePaths(left.path, right.path) || left.lineNumber - right.lineNumber,
    );
  const windowMatches = scoped.slice(offset, offset + hitCap);
  const hits: Array<MutableSearchHit> = [];
  for (const match of windowMatches) {
    const range = match.matchRanges[0];
    const column = (range?.start ?? 0) + 1;
    const hit: MutableSearchHit = {
      file: match.path,
      language: languageOf(match.path),
      line: match.lineNumber,
      column,
      context: cutLine(stripTrailingCr(match.lineContent)),
    };
    if (contextLines > 0) {
      hit.before = [];
      hit.after = [];
    }
    hits.push(hit);
  }
  return { hits, scopedMatchCount: scoped.length };
};

const parseWorkspacePageOffset = (input: {
  readonly offset?: number | undefined;
  readonly cursor?: string | undefined;
}):
  | { readonly ok: true; readonly offset: number }
  | { readonly ok: false; readonly error: OrchestratorMcpFailure } => {
  let cursorOffset: number | undefined;
  if (input.cursor !== undefined) {
    if (!/^(?:0|[1-9]\d*)$/.test(input.cursor)) {
      return {
        ok: false,
        error: invalidRequest(
          `Invalid pagination cursor '${input.cursor}'. Expected a non-negative integer next_cursor.`,
        ),
      };
    }
    const parsed = Number(input.cursor);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        error: invalidRequest(
          `Invalid pagination cursor '${input.cursor}'. Cursor exceeds safe integer bounds.`,
        ),
      };
    }
    cursorOffset = parsed;
  }
  if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0)) {
    return {
      ok: false,
      error: invalidRequest(`Invalid offset '${input.offset}'. Expected a non-negative integer.`),
    };
  }
  if (cursorOffset !== undefined && input.offset !== undefined && cursorOffset !== input.offset) {
    return {
      ok: false,
      error: invalidRequest(
        `Conflicting pagination parameters: cursor '${input.cursor}' does not match offset ${input.offset}.`,
      ),
    };
  }
  return { ok: true, offset: cursorOffset ?? input.offset ?? 0 };
};

interface GuardedWorkspaceInvocation {
  readonly runState: WorkspaceRunStateShape;
  readonly caller: WorkspaceCallerIdentity;
  readonly isInspector: boolean;
  readonly recordInspectorUsage: InspectorReadUsageRecorder;
}

const STALL_WARNING_RESERVE_BYTES = 96;

const searchWorkspace = Effect.fn("WorkspaceHandlers.searchWorkspace")(function* (
  input: {
    readonly query?: string | undefined;
    readonly pattern?: string | undefined;
    readonly glob?: string | undefined;
    readonly files_only?: boolean | undefined;
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
    readonly cursor?: string | undefined;
    readonly root?: string | undefined;
    readonly path?: string | undefined;
    readonly literal?: boolean | undefined;
    readonly case_sensitive?: boolean | undefined;
    readonly caseSensitive?: boolean | undefined;
    readonly context_lines?: number | undefined;
    readonly contextLines?: number | undefined;
  },
  { runState, caller, isInspector, recordInspectorUsage }: GuardedWorkspaceInvocation,
) {
  const query = input.query ?? input.pattern ?? "";
  if (query === "" && (input.files_only !== true || input.glob === undefined)) {
    return yield* invalidRequest(
      "Pass `query` or `pattern`, or use `files_only: true` with `glob`.",
    );
  }
  const parsedOffset = parseWorkspacePageOffset(input);
  if (!parsedOffset.ok) {
    return yield* parsedOffset.error;
  }
  const offset = parsedOffset.offset;
  const fileSystem = yield* FileSystem.FileSystem;
  const matcher = query === "" ? undefined : compileQuery({ ...input, query });
  if (matcher === null) {
    return yield* invalidRequest(`Invalid regular expression '${query}'.`);
  }

  const hitCap = Math.min(MAX_SEARCH_HITS, input.limit ?? DEFAULT_SEARCH_HITS);
  const contextLines = input.context_lines ?? input.contextLines ?? DEFAULT_SEARCH_CONTEXT_LINES;
  const searchMode = input.files_only === true || matcher === undefined ? "files" : "content";
  const root = yield* resolveSelectedWorkspaceRoot(input.root);
  const scope = yield* resolveInsideWorkspace(root, input.path);
  const scopeInfo = yield* fileSystem.stat(scope.target).pipe(Effect.orElseSucceed(() => null));
  if (scopeInfo === null) {
    return yield* invalidRequest(`Path '${input.path ?? "."}' does not exist in the workspace.`);
  }
  const inlineCapBytes = yield* resolveCallerInlineCapBytes();
  const baseSearchCapBytes = Math.min(
    inlineCapBytes ?? DEFAULT_SEARCH_CAP_BYTES,
    DEFAULT_SEARCH_CAP_BYTES,
  );
  const searchCapBytes = isInspector
    ? Math.max(256, baseSearchCapBytes - INSPECTOR_WARNING_RESERVE_BYTES)
    : baseSearchCapBytes;

  const chargeOutput = (
    formatted: string,
    count: number,
  ): Effect.Effect<string, OrchestratorMcpFailure> => {
    const resultFingerprint = `${formatted.length}:${NodeCrypto.createHash("sha256").update(formatted).digest("hex").slice(0, 16)}`;
    const stall = runState.recordSearchAction({
      runKey: caller.runKey,
      threadId: caller.threadId,
      sessionKey: caller.sessionKey,
      canonicalRoot: scope.root,
      query,
      path: scope.relative,
      glob: input.glob,
      cursor: input.cursor,
      mode: searchMode,
      literal: input.literal === true,
      caseSensitive: (input.case_sensitive ?? input.caseSensitive) === true,
      contextLines,
      offset,
      limit: hitCap,
      resultFingerprint,
    });
    if (stall.stalled) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `[stall_block: ${stall.consecutiveUnproductiveActions} consecutive repeated reads/searches without progress; repeated content withheld. Change search query, mode, page, or file, edit, or synthesize current evidence.]`,
        }),
      );
    }
    const maxOutputBytes = inlineCapBytes ?? baseSearchCapBytes;
    const stallSuffix =
      stall.warning === undefined
        ? ""
        : `\n\n[stall_warning: ${stall.consecutiveUnproductiveActions} repeated reads/searches without progress]`;
    let output = formatted;
    if (stallSuffix.length > 0) {
      if (serializedStringBytes(`${output}${stallSuffix}`) <= maxOutputBytes) {
        output = `${output}${stallSuffix}`;
      } else {
        const lines = output.split("\n");
        while (
          lines.length > 1 &&
          serializedStringBytes(`${lines.join("\n")}\n...${stallSuffix}`) > maxOutputBytes
        ) {
          lines.pop();
        }
        const trimmed = `${lines.join("\n")}\n...${stallSuffix}`;
        output = serializedStringBytes(trimmed) <= maxOutputBytes ? trimmed : output;
      }
    }
    if (!isInspector) return Effect.succeed(output);
    const usage = recordInspectorUsage(count, { duplicate: false });
    return Effect.succeed(
      usage?.softWarning === undefined ? output : `${output}${usage.softWarning}`,
    );
  };

  if (input.files_only === true || matcher === undefined) {
    const result = yield* searchFilesCompact(scope, scopeInfo, input, query, matcher);
    const page = formatSearchFiles(result.files, {
      offset,
      limit: hitCap,
      maxBytes: searchCapBytes,
      countComplete: result.countComplete,
      totalMatches: result.totalMatches,
    });
    return yield* chargeOutput(page.text, page.count);
  }

  const finalizeSearchOutput = (
    searchInput: FormatSearchInput,
  ): Effect.Effect<string, OrchestratorMcpFailure> => {
    const formatted = formatCappedSearchResult(searchInput, searchCapBytes);
    return chargeOutput(formatted, isInspector ? countSearchResultLines(formatted) : 0);
  };

  if (scopeInfo.type === "File") {
    if (
      !fileMatchesGlob(scope.relative, input.glob) ||
      !(yield* isSingleFileEligibleForSearch(scope.root, scope.relative))
    ) {
      return yield* finalizeSearchOutput({
        totalHits: 0,
        totalMatches: 0,
        offset,
        truncated: false,
        countComplete: true,
        hits: [],
      });
    }

    const bytes =
      Number(scopeInfo.size) <= MAX_READ_FILE_BYTES
        ? yield* fileSystem.readFile(scope.target).pipe(Effect.orElseSucceed(() => null))
        : null;
    if (bytes === null || bytes.byteLength > MAX_READ_FILE_BYTES || isBinaryBytes(bytes)) {
      return yield* finalizeSearchOutput({
        totalHits: 0,
        totalMatches: 0,
        offset,
        truncated: false,
        countComplete: false,
        hits: [],
      });
    }

    const language = languageOf(scope.relative);
    const fileLines = splitSourceLines(Buffer.from(bytes).toString("utf8"));
    const found = searchFileLinesWindowed(
      fileLines,
      matcher,
      contextLines,
      offset,
      offset + hitCap,
      0,
    );
    const symbolLang =
      found.hits.length > 0 && bytes.byteLength <= MAX_SEARCH_FILE_BYTES
        ? detectSymbolLanguage(scope.relative)
        : undefined;
    const spans = symbolLang !== undefined ? scanSymbolSpans(symbolLang, fileLines) : undefined;
    const hits: FormatSearchHit[] = found.hits.map((hit) => {
      const enclosingSymbol = toEnclosingSymbol(spans, hit.line);
      return {
        file: scope.relative,
        language,
        ...hit,
        ...(enclosingSymbol === undefined ? {} : { enclosingSymbol }),
      };
    });
    const hasMore = offset + hits.length < found.fileMatches;
    return yield* finalizeSearchOutput({
      totalHits: found.fileMatches,
      totalMatches: found.fileMatches,
      offset,
      nextCursor: hasMore ? String(offset + hits.length) : undefined,
      truncated: hasMore,
      countComplete: true,
      hits,
    });
  }

  const indexedUnderRelative = scope.relative;
  const indexedSearchRoot = scope.relative === "" ? scope.root : scope.target;
  if (offset + hitCap <= INDEXED_CONTENT_SEARCH_LIMIT) {
    const indexed = yield* searchIndexedContents(indexedSearchRoot, { ...input, query });
    if (indexed !== undefined) {
      const ignoreLayers = yield* loadIndexedMatchIgnoreLayers(
        scope.root,
        scope.relative,
        indexedUnderRelative,
        indexed,
        input.glob,
      );
      const mapped = mapIndexedContentMatches(
        indexed,
        scope.relative,
        indexedUnderRelative,
        contextLines,
        input.glob,
        offset,
        hitCap,
        ignoreLayers,
      );
      const hits = yield* attachSearchContextAndSymbols(mapped.hits, {
        context_lines: contextLines,
        root: scope.root,
      });
      const totalMatches = mapped.scopedMatchCount;
      const hasMore = offset + hits.length < totalMatches;
      const nextCursor = hasMore ? String(offset + hits.length) : undefined;
      return yield* finalizeSearchOutput({
        totalHits: totalMatches,
        totalMatches,
        offset,
        nextCursor,
        truncated: hasMore,
        countComplete: true,
        hits,
      });
    }
  }
  const walked = yield* searchWorkspaceByWalk({
    context_lines: contextLines,
    scope,
    matcher,
    glob: input.glob,
    offset,
    hitCap,
  });
  return yield* finalizeSearchOutput(walked);
});

const KEYWORDS_TS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "function",
  "new",
  "typeof",
  "do",
  "else",
  "with",
  "yield",
  "await",
  "case",
  "default",
  "delete",
  "in",
  "of",
  "instanceof",
  "void",
]);

/**
 * Comment and string contents are replaced by spaces so positions line up with
 * the source. Delimiters stay in place.
 */
const stripNonCode = (language: "rust" | "typescript", source: string): string => {
  const length = source.length;
  let index = 0;
  let flushed = 0;
  const parts: string[] = [];
  const blank = (from: number, to: number) => {
    const limit = Math.min(to, length);
    if (limit <= from) return;
    if (from > flushed) parts.push(source.slice(flushed, from));
    const nl = source.indexOf("\n", from);
    if (nl === -1 || nl >= limit) {
      parts.push(" ".repeat(limit - from));
    } else {
      parts.push(source.slice(from, limit).replace(/[^\n]/g, " "));
    }
    flushed = limit;
  };
  while (index < length) {
    const code = source.charCodeAt(index);
    const next = source.charCodeAt(index + 1);
    if (code === 47 && next === 47) {
      let end = index;
      while (end < length && source.charCodeAt(end) !== 10) end += 1;
      blank(index, end);
      index = end;
      continue;
    }
    if (code === 47 && next === 42) {
      let depth = 1;
      let end = index + 2;
      while (end < length && depth > 0) {
        const c = source.charCodeAt(end);
        const n = source.charCodeAt(end + 1);
        if (c === 47 && n === 42) {
          depth += 1;
          end += 2;
        } else if (c === 42 && n === 47) {
          depth -= 1;
          end += 2;
        } else {
          end += 1;
        }
      }
      blank(index, end);
      index = end;
      continue;
    }
    if (code === 34 || code === 39) {
      // Rust lifetimes ('a, 'static) are not char literals: a quote whose closing
      // mate is not exactly one character (or one escape) away stays code.
      if (
        language === "rust" &&
        code === 39 &&
        !(
          (source.charCodeAt(index + 1) !== 92 && source.charCodeAt(index + 2) === 39) ||
          (source.charCodeAt(index + 1) === 92 &&
            /^'\\(?:x[0-9a-fA-F]{2}|u\{[^}]*\}|.)'/.test(source.slice(index, index + 10)))
        )
      ) {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < length) {
        const c = source.charCodeAt(end);
        if (c === 92) {
          end += 2;
          continue;
        }
        if (c === code || c === 10) break;
        end += 1;
      }
      const closed = source.charCodeAt(end) === code;
      blank(index + 1, end);
      index = closed ? end + 1 : end;
      continue;
    }
    if (language === "typescript" && code === 96) {
      let end = index + 1;
      while (end < length) {
        const c = source.charCodeAt(end);
        if (c === 92) {
          end += 2;
          continue;
        }
        if (c === 96) break;
        end += 1;
      }
      const closed = source.charCodeAt(end) === 96;
      blank(index + 1, end);
      index = closed ? end + 1 : end;
      continue;
    }
    if (language === "rust" && (code === 114 || code === 98) && (next === 35 || next === 34)) {
      const rawMatch = /^(?:b?r)(#*)"/.exec(source.slice(index, index + 12));
      if (rawMatch !== null) {
        const terminator = `"${"#".repeat(rawMatch[1]!.length)}`;
        const closeIndex = source.indexOf(terminator, index + rawMatch[0].length);
        const end = closeIndex === -1 ? length : closeIndex + terminator.length;
        blank(index, end);
        index = end;
        continue;
      }
      index += 1;
      continue;
    }
    index += 1;
  }
  if (flushed === 0) return source;
  if (flushed < length) parts.push(source.slice(flushed));
  return parts.join("");
};

interface SymbolScanHit {
  readonly line: number;
  readonly column: number;
  readonly kind: "definition" | "reference";
  readonly relationKind?: SymbolRelationKind | undefined;
  readonly sourceModule?: string | undefined;
  readonly resolvedModule?: string | undefined;
  readonly matchRank?: number | undefined;
  readonly name: string;
  readonly context: string;
}

const decomposeIdentifier = (identifier: string): string[] => {
  const spaced = identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim();
  if (spaced.length === 0) return [];
  return spaced.split(/\s+/).map((token) => token.toLowerCase());
};

const tokenSequenceMatches = (
  queryTokens: ReadonlyArray<string>,
  candidateTokens: ReadonlyArray<string>,
): boolean => {
  if (queryTokens.length === 0 || candidateTokens.length < queryTokens.length) return false;
  for (let start = 0; start <= candidateTokens.length - queryTokens.length; start += 1) {
    let matched = true;
    for (let index = 0; index < queryTokens.length; index += 1) {
      if (candidateTokens[start + index] !== queryTokens[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
};

/** Lower rank is a better match; null means no match. */
const rankSymbolNameMatch = (query: string, candidate: string): number | null => {
  if (candidate === query) return 0;
  if (candidate.toLowerCase() === query.toLowerCase()) return 1;
  if (candidate.startsWith(query)) return 2;
  if (candidate.toLowerCase().startsWith(query.toLowerCase())) return 3;
  const queryTokens = decomposeIdentifier(query);
  const candidateTokens = decomposeIdentifier(candidate);
  if (queryTokens.length === 0) return null;
  if (tokenSequenceMatches(queryTokens, candidateTokens)) return 4;
  if (
    queryTokens.every((token) =>
      candidateTokens.some((part) => part === token || part.startsWith(token)),
    )
  ) {
    return 5;
  }
  if (
    queryTokens.some((token) =>
      candidateTokens.some((part) => part.includes(token) || token.includes(part)),
    )
  ) {
    return 6;
  }
  return null;
};

type RankSymbolName = (candidate: string) => number | null;

const RUST_DECLS: ReadonlyArray<RegExp> = [
  /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /\bstruct\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /\benum\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /\bunion\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /\btrait\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /\btype\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/,
  /\bconst\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /\bstatic\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /\bmod\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /\bmacro_rules!\s*([A-Za-z_][A-Za-z0-9_]*)/,
  /\bimpl\b(?:<[^>]*>)?\s*(?:(?:[A-Za-z_][A-Za-z0-9_:<>]*)\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/,
];

const TS_DECLS: ReadonlyArray<RegExp> = [
  /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /\b(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /\binterface\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /\btype\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/,
  /\benum\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /\bnamespace\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /\bmodule\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
];

const TS_CLASS_START = /\b(?:class|interface)\s+[A-Za-z_$][A-Za-z0-9_$]*/;
const TS_MEMBER =
  /^\s*(?:(?:public|private|protected|static|abstract|async|readonly|override|declare|get|set|accessor)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\??\s*[=(;:]/;

const collectReferences = (
  codeLines: ReadonlyArray<string>,
  sourceLines: ReadonlyArray<string>,
  wantedName: string,
  definitions: ReadonlyArray<Set<string>>,
): SymbolScanHit[] => {
  const hits: SymbolScanHit[] = [];
  const matcher = new RegExp(`\\b${escapeRegExp(wantedName)}\\b`, "g");
  for (let index = 0; index < codeLines.length; index += 1) {
    if (definitions[index]!.has(wantedName)) continue;
    matcher.lastIndex = 0;
    const match = matcher.exec(codeLines[index]!);
    if (match === null) continue;
    hits.push({
      line: index + 1,
      column: match.index + 1,
      kind: "reference",
      name: wantedName,
      context: cutLine(sourceLines[index]!),
    });
  }
  return hits;
};

const scanRustFile = (
  codeLines: ReadonlyArray<string>,
  sourceLines: ReadonlyArray<string>,
  rankName: RankSymbolName,
  hits: SymbolScanHit[],
  definitions: Array<Set<string>>,
): SymbolScanHit[] => {
  for (let index = 0; index < codeLines.length; index += 1) {
    const code = codeLines[index]!;
    for (const pattern of RUST_DECLS) {
      const match = pattern.exec(code);
      const name = match?.[1];
      if (name === undefined) continue;
      definitions[index]!.add(name);
      const rank = rankName(name);
      if (rank === null) continue;
      hits.push({
        line: index + 1,
        column: match!.index + 1,
        kind: "definition",
        relationKind: "declaration",
        matchRank: rank,
        name,
        context: cutLine(sourceLines[index]!),
      });
    }
  }
  return hits;
};

const scanTypeScriptFile = (
  codeLines: ReadonlyArray<string>,
  sourceLines: ReadonlyArray<string>,
  rankName: RankSymbolName,
  hits: SymbolScanHit[],
  definitions: Array<Set<string>>,
): SymbolScanHit[] => {
  const scopeStack: string[] = [];
  let pendingTypeScope = false;
  for (let index = 0; index < codeLines.length; index += 1) {
    const code = codeLines[index]!;
    const sourceLine = sourceLines[index]!;
    if (TS_CLASS_START.test(code)) pendingTypeScope = true;
    const isExport = /\bexport\b/.test(code) && !/\bfrom\s+['"]/.test(code);
    for (const pattern of TS_DECLS) {
      const match = pattern.exec(code);
      const name = match?.[1];
      if (name === undefined) continue;
      definitions[index]!.add(name);
      const rank = rankName(name);
      if (rank === null) continue;
      hits.push({
        line: index + 1,
        column: match!.index + 1,
        kind: "definition",
        relationKind: isExport ? "export" : "declaration",
        matchRank: rank,
        name,
        context: cutLine(sourceLine),
      });
    }
    if (scopeStack.at(-1) === "type") {
      const member = TS_MEMBER.exec(code);
      const name = member?.[1];
      if (name !== undefined && !KEYWORDS_TS.has(name)) {
        definitions[index]!.add(name);
        const rank = rankName(name);
        if (rank !== null) {
          hits.push({
            line: index + 1,
            column: member!.index + member![0].indexOf(name) + 1,
            kind: "definition",
            relationKind: isExport ? "export" : "declaration",
            matchRank: rank,
            name,
            context: cutLine(sourceLine),
          });
        }
      }
    }
    for (const char of code) {
      if (char === "{") {
        scopeStack.push(pendingTypeScope ? "type" : "block");
        pendingTypeScope = false;
      } else if (char === "}") {
        scopeStack.pop();
      }
    }
  }
  return hits;
};

const rawSourceFromText = (text: string): string =>
  text.includes("\r")
    ? splitSourceLines(text).join("\n")
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;

// Hot-path per-file symbol scanner inside traced ec_ws_symbols.
const scanWorkspaceSymbols = Effect.fnUntraced(function* (
  graph: Effect.Success<ReturnType<typeof makeWorkspaceSymbolGraph>>,
  file: string,
  language: "rust" | "typescript",
  text: string,
  wantedName: string | undefined,
  exact: boolean,
  keepResolvedModule?: (module: string) => boolean,
) {
  const rankName: RankSymbolName =
    wantedName === undefined
      ? () => 0
      : exact
        ? (candidate) => (candidate === wantedName ? 0 : null)
        : (candidate) => rankSymbolNameMatch(wantedName, candidate);
  if (
    language === "typescript" &&
    keepResolvedModule !== undefined &&
    !text.includes("./") &&
    !text.includes("../") &&
    !text.includes("@egresscode/")
  ) {
    return [];
  }
  const source = rawSourceFromText(text);
  const code = stripNonCode(language, source);
  const bindings =
    language === "rust" ? scanRustBindings(code) : scanTypeScriptBindings(code, source);
  let reachableSources: Set<string> | undefined;
  if (language === "typescript" && keepResolvedModule !== undefined) {
    const checkedSources = new Set<string>();
    for (const binding of bindings) {
      const specifier = binding.source;
      if (specifier === undefined || !/^(?:\.\.?\/|@egresscode\/)/.test(specifier)) continue;
      if (checkedSources.has(specifier)) continue;
      checkedSources.add(specifier);
      if (yield* graph.canReachScope(file, specifier, keepResolvedModule)) {
        reachableSources ??= new Set();
        reachableSources.add(specifier);
      }
    }
    if (reachableSources === undefined) return [];
  }
  const sourceLines = splitSourceLines(text);
  const codeLines = code.split("\n");
  const hits: SymbolScanHit[] = [];
  const definitions: Array<Set<string>> = codeLines.map(() => new Set());
  const resolvedBindings = new Map<string, string>();
  const lineStarts = [0];
  if (bindings.length > 0) {
    for (const line of codeLines) lineStarts.push(lineStarts.at(-1)! + line.length + 1);
  }
  const lineIndexAt = (offset: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (lineStarts[mid]! <= offset) low = mid;
      else high = mid;
    }
    return low;
  };
  for (const binding of bindings) {
    const index = lineIndexAt(binding.offset);
    definitions[index]!.add(binding.local);
    definitions[lineIndexAt(binding.importedOffset)]!.add(binding.imported);
    if (
      reachableSources !== undefined &&
      (binding.source === undefined || !reachableSources.has(binding.source))
    ) {
      continue;
    }
    const resolved = yield* graph.resolveBinding(file, language, binding, wantedName);
    const wildcard = binding.local === "*";
    if (wildcard && wantedName !== undefined && resolved === undefined) continue;
    const name = wildcard ? (wantedName ?? "*") : binding.local;
    const rank =
      wantedName === undefined
        ? 0
        : Math.min(
            ...[name, binding.imported, resolved?.name].map((candidate) =>
              candidate === undefined ? Infinity : (rankName(candidate) ?? Infinity),
            ),
          );
    if (!Number.isFinite(rank)) continue;
    const sourceModule = resolved?.file ?? binding.source;
    if (binding.kind === "import" && resolved !== undefined)
      resolvedBindings.set(name, resolved.file);
    hits.push({
      line: index + 1,
      column: binding.offset - lineStarts[index]! + 1,
      kind: "definition",
      relationKind: binding.kind,
      name,
      context: cutLine(sourceLines[index]!),
      matchRank: rank,
      ...(sourceModule === undefined ? {} : { sourceModule }),
      ...(resolved === undefined ? {} : { resolvedModule: resolved.file }),
    });
  }
  // Only resolved binding hits, and references inheriting an import binding's module, can
  // pass the filter, so a file without a kept binding hit cannot contribute anything.
  if (
    keepResolvedModule !== undefined &&
    !hits.some((hit) => hit.resolvedModule !== undefined && keepResolvedModule(hit.resolvedModule))
  )
    return [];
  const bindingHitCount = hits.length;
  if (language === "rust") scanRustFile(codeLines, sourceLines, rankName, hits, definitions);
  else scanTypeScriptFile(codeLines, sourceLines, rankName, hits, definitions);
  if (wantedName !== undefined) {
    const ranks = new Map([[wantedName, 0]]);
    for (const [index, hit] of hits.entries()) {
      if (hit.name === "*") continue;
      // TypeScript export clauses expose aliases without introducing local bindings.
      if (language === "typescript" && index < bindingHitCount && hit.relationKind !== "import")
        continue;
      ranks.set(hit.name, Math.min(hit.matchRank ?? 0, ranks.get(hit.name) ?? Infinity));
    }
    for (const [name, matchRank] of ranks) {
      const target = resolvedBindings.get(name);
      if (keepResolvedModule !== undefined && (target === undefined || !keepResolvedModule(target)))
        continue;
      for (const hit of collectReferences(codeLines, sourceLines, name, definitions)) {
        hits.push({
          ...hit,
          matchRank,
          ...(target === undefined ? {} : { sourceModule: target, resolvedModule: target }),
        });
      }
    }
  }
  return hits;
});

interface ReadRangeInput {
  readonly start_line?: number | undefined;
  readonly startLine?: number | undefined;
  readonly StartLine?: number | undefined;
  readonly end_line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly EndLine?: number | undefined;
  readonly max_lines?: number | undefined;
  readonly maxLines?: number | undefined;
  readonly MaxLines?: number | undefined;
  readonly symbol?: string | undefined;
  readonly context_lines?: number | undefined;
  readonly contextLines?: number | undefined;
  readonly force?: boolean | undefined;
}

const hasAnySingleReadParam = (input: ReadRangeInput): boolean =>
  input.symbol !== undefined ||
  input.start_line !== undefined ||
  input.startLine !== undefined ||
  input.StartLine !== undefined ||
  input.end_line !== undefined ||
  input.endLine !== undefined ||
  input.EndLine !== undefined ||
  input.max_lines !== undefined ||
  input.maxLines !== undefined ||
  input.MaxLines !== undefined;

const hasExplicitLineBounds = (input: ReadRangeInput): boolean =>
  input.start_line !== undefined ||
  input.startLine !== undefined ||
  input.StartLine !== undefined ||
  input.end_line !== undefined ||
  input.endLine !== undefined ||
  input.EndLine !== undefined;

const normalizeReadRange = (input: ReadRangeInput, totalLines: number) => {
  const startLine = input.start_line ?? input.startLine ?? input.StartLine ?? 1;
  const endLine = input.end_line ?? input.endLine ?? input.EndLine;
  const explicitMaxLines = input.max_lines ?? input.maxLines ?? input.MaxLines;
  const maxLines = Math.min(
    explicitMaxLines ??
      (endLine !== undefined
        ? Math.min(Math.max(1, endLine - startLine + 1), MAX_READ_LINES)
        : DEFAULT_READ_LINES),
    MAX_READ_LINES,
  );
  const startIndex = Math.min(startLine - 1, totalLines);
  const endIndex = Math.min(startIndex + maxLines, totalLines);
  return {
    startIndex,
    endIndex,
    startLine: startIndex + 1,
    endLine: endIndex,
    truncated: !(startIndex === 0 && endIndex === totalLines),
  };
};

interface LoadedReadFile {
  readonly sizeBytes: number;
  readonly text: string;
  readonly lines: ReadonlyArray<string>;
  readonly fileSignature: string;
  spans?: ReadonlyArray<SymbolSpan>;
}

const lineNumberAtOffset = (text: string, offset: number): number => {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let index = 0; index < limit; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1;
  }
  return line;
};

const findImportedBindingHints = (
  lang: "typescript" | "rust",
  text: string,
  symbolQuery: string,
): ReadonlyArray<string> => {
  const stripped = stripNonCode(lang, text);
  const bindings =
    lang === "typescript" ? scanTypeScriptBindings(stripped, text) : scanRustBindings(stripped);
  const lower = symbolQuery.toLowerCase();
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    if (binding.kind !== "import" && binding.kind !== "reexport") continue;
    if (
      binding.local !== symbolQuery &&
      binding.imported !== symbolQuery &&
      binding.local.toLowerCase() !== lower &&
      binding.imported.toLowerCase() !== lower
    ) {
      continue;
    }
    const line = lineNumberAtOffset(text, binding.offset);
    const sourcePart = binding.source !== undefined ? ` from "${binding.source}"` : "";
    const entry = `${binding.kind} ${binding.local}${sourcePart} (L${line})`;
    if (!seen.has(entry)) {
      seen.add(entry);
      hints.push(entry);
      if (hints.length >= 3) break;
    }
  }
  return hints;
};

const formatSymbolSpanHint = (span: SymbolSpan): string =>
  `${span.kind} ${span.qualifiedName ?? span.name} L${span.startLine}-L${span.endLine}`;

interface ResolvedSlicePlan {
  readonly startLine: number;
  readonly endLine: number;
  readonly lines: ReadonlyArray<string>;
  readonly truncated: boolean;
  readonly symbolHeader?: string | undefined;
  readonly symbolTruncated?: boolean | undefined;
  readonly nextStartLine?: number | undefined;
  readonly symbolLabel?: string | undefined;
}

const resolveSlicePlan = (input: {
  readonly slice: ReadRangeInput;
  readonly topContextLines: number | undefined;
  readonly targetPath: string;
  readonly relativePath: string;
  readonly loaded: LoadedReadFile;
  readonly slicePrefix: string;
}):
  | { readonly ok: true; readonly plan: ResolvedSlicePlan }
  | { readonly ok: false; readonly error: OrchestratorMcpFailure } => {
  const rawSymbol = input.slice.symbol;
  if (rawSymbol === undefined) {
    const range = normalizeReadRange(input.slice, input.loaded.lines.length);
    return {
      ok: true,
      plan: {
        startLine: range.startLine,
        endLine: range.endLine,
        lines: input.loaded.lines.slice(range.startIndex, range.endIndex),
        truncated: range.truncated,
      },
    };
  }

  const symbolQuery = rawSymbol.trim();
  const lang = detectSymbolLanguage(input.targetPath);
  if (lang === undefined) {
    return {
      ok: false,
      error: invalidRequest(
        `${input.slicePrefix}Symbol-targeted read is not supported for '${input.relativePath}' (unsupported file extension). Use \`start_line\`/\`end_line\` or \`ec_ws_search\` instead.`,
      ),
    };
  }

  if (input.loaded.spans === undefined) {
    input.loaded.spans = scanSymbolSpans(lang, input.loaded.lines);
  }
  const resolved = resolveSymbolTarget(input.loaded.spans, symbolQuery);
  if (resolved.status === "not_found") {
    const parts: string[] = [
      `${input.slicePrefix}Symbol '${symbolQuery}' was not found in '${input.relativePath}'.`,
    ];
    if (lang === "typescript" || lang === "rust") {
      const importHints = findImportedBindingHints(lang, input.loaded.text, symbolQuery);
      if (importHints.length > 0) {
        parts.push(`Matching imports/re-exports in this file: ${importHints.join(", ")}.`);
      }
    }
    const suggestions =
      resolved.suggestions.length > 0 ? resolved.suggestions : input.loaded.spans.slice(0, 5);
    if (suggestions.length > 0) {
      parts.push(
        `Closest symbols in '${input.relativePath}': ${suggestions.map(formatSymbolSpanHint).join(", ")}.`,
      );
    } else {
      parts.push(
        "No symbols were detected in this file; use `start_line`/`end_line` or `ec_ws_search`.",
      );
    }
    return { ok: false, error: invalidRequest(parts.join(" ")) };
  }

  const span = resolved.span;
  const totalLines = input.loaded.lines.length;
  const contextLines =
    input.slice.context_lines ?? input.slice.contextLines ?? input.topContextLines ?? 0;
  const desiredStartLine = Math.max(1, span.startLine - contextLines);
  const desiredEndLine = Math.min(totalLines, span.endLine + contextLines);
  const explicitMaxLines = input.slice.max_lines ?? input.slice.maxLines ?? input.slice.MaxLines;
  const perSliceCap = Math.min(explicitMaxLines ?? MAX_READ_LINES, MAX_READ_LINES);
  const actualEndLine = Math.min(desiredEndLine, desiredStartLine + perSliceCap - 1);
  const symbolTruncated = actualEndLine < desiredEndLine;
  const truncated = symbolTruncated || !(desiredStartLine === 1 && actualEndLine === totalLines);
  const symbolDisplayName = span.qualifiedName ?? span.name;
  const symbolHeader = `[${span.kind} ${symbolDisplayName} L${span.startLine}-L${span.endLine}]`;
  const symbolLabel = `${span.kind} ${symbolDisplayName}`;
  const nextStartLine =
    symbolTruncated && actualEndLine < totalLines ? actualEndLine + 1 : undefined;

  return {
    ok: true,
    plan: {
      startLine: desiredStartLine,
      endLine: actualEndLine,
      lines: input.loaded.lines.slice(desiredStartLine - 1, actualEndLine),
      truncated,
      symbolHeader,
      ...(symbolTruncated ? { symbolTruncated: true } : {}),
      ...(nextStartLine !== undefined ? { nextStartLine } : {}),
      symbolLabel,
    },
  };
};

const allocateBatchLineBudgets = (
  lineCounts: ReadonlyArray<number>,
  maxTotalLines: number,
): ReadonlyArray<number> => {
  const allocations = lineCounts.slice();
  let unlocked: number[] = [];
  for (let idx = 0; idx < lineCounts.length; idx += 1) {
    if (lineCounts[idx]! > 0) unlocked.push(idx);
  }
  let remainingLines = maxTotalLines;
  while (unlocked.length > 0) {
    const fairShare = Math.floor(remainingLines / unlocked.length);
    const nextUnlocked: number[] = [];
    let lockedAny = false;
    for (const idx of unlocked) {
      if (lineCounts[idx]! <= fairShare) {
        allocations[idx] = lineCounts[idx]!;
        remainingLines -= lineCounts[idx]!;
        lockedAny = true;
      } else {
        nextUnlocked.push(idx);
      }
    }
    if (!lockedAny) break;
    unlocked = nextUnlocked;
  }
  if (unlocked.length > 0) {
    const base = Math.floor(remainingLines / unlocked.length);
    const remainder = remainingLines % unlocked.length;
    for (let pos = 0; pos < unlocked.length; pos += 1) {
      allocations[unlocked[pos]!] = base + (pos < remainder ? 1 : 0);
    }
  }
  return allocations;
};

const parseGitRecentOutput = (
  stdout: string,
  stdoutTruncated: boolean,
): ReadonlyArray<FormatRecentEntry> => {
  const tokens = stdout.split("\u0000");
  // Drop any incomplete trailing record when output hit maxOutputBytes.
  if (stdoutTruncated) tokens.pop();
  const entries: FormatRecentEntry[] = [];
  const seen = new Set<string>();
  let currentTimestamp = "";
  for (const token of tokens) {
    if (token.length === 0) continue;
    if (token.startsWith("\u001e")) {
      const newline = token.indexOf("\n");
      if (newline === -1) {
        currentTimestamp = token.slice(1).trim();
        continue;
      }
      currentTimestamp = token.slice(1, newline).trim();
      const firstPath = token.slice(newline + 1);
      if (firstPath.length > 0 && currentTimestamp.length > 0 && !seen.has(firstPath)) {
        seen.add(firstPath);
        entries.push({ timestamp: currentTimestamp, path: firstPath });
      }
      continue;
    }
    if (currentTimestamp.length > 0 && !seen.has(token)) {
      seen.add(token);
      entries.push({ timestamp: currentTimestamp, path: token });
    }
  }
  return entries;
};

const gitLogRecent = Effect.fn("WorkspaceHandlers.gitLogRecent")(function* (
  rootAbsolute: string,
  commitCount: number,
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const result = yield* vcs
    .run({
      operation: "WorkspaceHandlers.recent",
      command: "git",
      args: [
        "-c",
        "core.quotePath=false",
        "log",
        "--no-merges",
        `--max-count=${commitCount}`,
        "--name-only",
        "-z",
        "--pretty=format:%x1e%cI",
      ],
      cwd: rootAbsolute,
      allowNonZeroExit: true,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: 8 * 1024 * 1024,
    })
    .pipe(Effect.mapError((error) => ioFailure(`Failed to run git log: ${error.message}`)));
  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim();
    const notGitRepository = /not a git repository/i.test(stderr);
    if (notGitRepository || /does not have any commits yet/i.test(stderr)) {
      return formatRecentResult({
        entries: [],
        observedTotal: 0,
        truncated: false,
        exactTotal: true,
        notGitRepository,
      });
    }
    return yield* ioFailure(
      stderr.length > 0
        ? `git log failed (exit ${result.exitCode}): ${stderr}`
        : `git log failed with exit code ${result.exitCode}.`,
    );
  }
  const files = parseGitRecentOutput(result.stdout, result.stdoutTruncated);
  const observedTotal = files.length;
  const truncated = result.stdoutTruncated || observedTotal > MAX_RECENT_FILES;
  return formatRecentResult({
    entries: files.slice(0, MAX_RECENT_FILES),
    observedTotal,
    truncated,
    exactTotal: !result.stdoutTruncated,
  });
});

const guardInspectorReadOrSearch = Effect.fn("WorkspaceHandlers.guardInspectorReadOrSearch")(
  function* <A, E, R>(
    run: (
      invocation: GuardedWorkspaceInvocation,
    ) => Effect.Effect<A, E | OrchestratorMcpFailure, R>,
  ) {
    const runState = yield* resolveWorkspaceRunState();
    const caller = yield* resolveWorkspaceCallerIdentity(runState);
    const isInspector = caller.delegatedRole === "inspector" && caller.runKey !== undefined;
    if (!isInspector) {
      return yield* run({
        runState,
        caller,
        isInspector: false,
        recordInspectorUsage: () => undefined,
      });
    }
    return yield* withInspectorReadBudget(
      runState,
      caller.runKey,
      (message) =>
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message,
        }),
      (recordInspectorUsage) =>
        run({
          runState,
          caller,
          isInspector: true,
          recordInspectorUsage,
        }),
    );
  },
);

function needsSavedReceiptStatPathEscape(code: number): boolean {
  return (
    code < 0x20 ||
    code === 0x7f ||
    (code >= 0x80 && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function formatSavedReceiptStatPath(file: string): string {
  let needsQuote = false;
  for (const char of file) {
    const code = char.codePointAt(0)!;
    if (needsSavedReceiptStatPathEscape(code) || code === 0x22 || code === 0x5c) {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) return file;
  let body = "";
  for (const char of file) {
    const code = char.codePointAt(0)!;
    if (code === 0x07) body += "\\a";
    else if (code === 0x08) body += "\\b";
    else if (code === 0x09) body += "\\t";
    else if (code === 0x0a) body += "\\n";
    else if (code === 0x0b) body += "\\v";
    else if (code === 0x0c) body += "\\f";
    else if (code === 0x0d) body += "\\r";
    else if (code === 0x22) body += '\\"';
    else if (code === 0x5c) body += "\\\\";
    else if (needsSavedReceiptStatPathEscape(code)) {
      for (const byte of Buffer.from(char, "utf8")) {
        body += `\\${byte.toString(8).padStart(3, "0")}`;
      }
    } else {
      body += char;
    }
  }
  return `"${body}"`;
}

const runSavedReceiptDiff = Effect.fn("WorkspaceHandlers.runSavedReceiptDiff")(function* (
  receiptId: string,
  input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_diff>,
  inlineCapBytes: number,
  cache: DiffReadCache,
) {
  if (input.baseRef !== undefined || input.baseSha !== undefined || input.staged !== undefined) {
    return yield* invalidRequest(
      "Cannot combine 'receiptId' with 'baseRef', 'baseSha', or 'staged'.",
    );
  }
  const { offset, column } = yield* parseDiffCursor(input.cursor);

  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const callerId = invocation.thread?.threadId;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (callerId === undefined || Option.isNone(config)) {
    return yield* invalidRequest("Reading a saved patch requires a live team thread.");
  }
  const saved = yield* readTeamCompletionReceiptPatch(callerId, receiptId).pipe(
    Effect.provideService(ServerConfig.ServerConfig, config.value),
    Effect.mapError(() => ioFailure("Unable to read the team receipt.")),
  );
  if (saved === undefined) {
    return yield* invalidRequest("No saved patch found for this receipt in the caller's team.");
  }

  // The saved receipt owns the root, even if the caller supplies a live workspace root.
  const { receipt, patch, exactFiles } = saved;
  const windowsRoot = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(receipt.root);
  const paths: string[] = [];
  for (const raw of input.paths ?? []) {
    const absolutePath = windowsRoot
      ? isAbsolutePath(raw) || raw.startsWith("\\") || /^[a-z]:/i.test(raw)
      : raw.startsWith("/");
    if (raw.length === 0 || raw.includes("\0") || absolutePath) {
      return yield* invalidRequest(
        `Invalid receipt diff path '${raw}'. Expected a repository-relative path.`,
      );
    }
    const segments: string[] = [];
    for (const segment of raw.split(windowsRoot ? /[\\/]/ : "/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (segments.length === 0) {
          return yield* invalidRequest(`Path '${raw}' escapes the workspace.`);
        }
        segments.pop();
      } else {
        segments.push(segment);
      }
    }
    paths.push(segments.length === 0 ? "." : segments.join("/"));
  }

  const statOnly = input.statOnly === true;
  const patchLines = patch.split("\n");
  if (patchLines.at(-1) === "") patchLines.pop();
  let lines = patchLines;
  const filtered = paths.length > 0 && !paths.includes(".");
  const incomplete = patchLines.includes("[... delegated receipt patch truncated ...]");
  if (statOnly || filtered) {
    const matches = (file: string) =>
      !filtered || paths.some((prefix) => file === prefix || file.startsWith(`${prefix}/`));
    const sections: { file: string; rows: string[] }[] = [];
    let section: string[] | undefined;
    for (const line of patchLines) {
      if (line === "[... delegated receipt patch truncated ...]") {
        break;
      }
      if (line.startsWith("diff --git ")) {
        const file = delegatedReceiptPatchFile(line);
        if (file === undefined) {
          section = undefined;
        } else {
          section = [];
          sections.push({ file, rows: section });
        }
      }
      section?.push(line);
    }

    if (statOnly && incomplete) {
      return yield* ioFailure(
        "The saved receipt patch is incomplete. Exact diff stats are unavailable.",
      );
    }
    const files = includeDelegatedReceiptPatchFiles(
      sections.map(({ file }) => file),
      receipt.files,
      exactFiles,
    )
      .filter(matches)
      .toSorted();
    const selected = sections.filter(({ file }) => matches(file));
    lines = statOnly ? [] : selected.flatMap(({ rows }) => rows);
    if (statOnly && files.length > 0) {
      const stats = new Map<string, { added: number; deleted: number }>();
      for (const { file, rows } of selected) {
        const counts = stats.get(file) ?? { added: 0, deleted: 0 };
        let inHunk = false;
        for (const line of rows) {
          if (line.startsWith("@@ ")) inHunk = true;
          else if (inHunk && line.startsWith("+")) counts.added++;
          else if (inHunk && line.startsWith("-")) counts.deleted++;
        }
        stats.set(file, counts);
      }
      let additions = 0;
      let deletions = 0;
      for (const file of files) {
        const { added, deleted } = stats.get(file) ?? { added: 0, deleted: 0 };
        additions += added;
        deletions += deleted;
        lines.push(` ${formatSavedReceiptStatPath(file)} | +${added} -${deleted}`);
      }
      lines.push(
        ` ${files.length} file${files.length === 1 ? "" : "s"} changed, ${additions} insertion${additions === 1 ? "" : "s"}(+), ${deletions} deletion${deletions === 1 ? "" : "s"}(-)`,
      );
    }
  }
  const maxLines = input.maxLines ?? DEFAULT_DIFF_MAX_LINES;
  const pageLines = yield* sliceDiffPageLines(lines, offset, column, maxLines);
  const page = {
    scope: `receipt=${receiptId}`,
    statOnly,
    lines: pageLines,
    offset,
    column,
    totalLines: lines.length,
    processTruncated: incomplete,
    invalidUtf8: false,
  };
  const maxPageBytes = Math.min(inlineCapBytes, SAVED_RECEIPT_DIFF_PAGE_BYTES);
  const scopeKey = diffCacheKey([
    receiptId,
    paths,
    statOnly,
    offset,
    column,
    maxLines,
    maxPageBytes,
  ]);
  const fingerprint = incomplete
    ? undefined
    : yield* diffFingerprint([patch, exactFiles, receipt.files]);
  return deliverDiffPage(
    cache,
    receipt.root,
    scopeKey,
    fingerprint,
    formatCappedDiffResult(page, maxPageBytes),
    lines.length,
  );
});

const handlers = {
  ec_ws_map: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_map>) =>
      Effect.gen(function* () {
        const parsedOffset = parseWorkspacePageOffset(input);
        if (!parsedOffset.ok) return yield* parsedOffset.error;
        const fileSystem = yield* FileSystem.FileSystem;
        const rootsContext = yield* resolveWorkspaceRootsContext();
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        const scope = yield* resolveInsideWorkspace(root, input.path);
        const scopeInfo = yield* fileSystem
          .stat(scope.target)
          .pipe(Effect.orElseSucceed(() => null));
        if (scopeInfo === null || scopeInfo.type !== "Directory") {
          return yield* invalidRequest(
            `Path '${input.path ?? "."}' is not a directory in the workspace.`,
          );
        }
        // A root walk emits breadth-first but still stops at the entry budget.
        // A requested path walks that directory on its own budget.
        const walked =
          scope.relative === ""
            ? yield* cachedWalk(scope.root, input.refresh)
            : yield* walkWorkspace(scope.root, scope.relative);
        const depth = input.depth ?? 4;
        const includeRoots =
          (input.path === undefined || input.path === "") &&
          input.root === undefined &&
          rootsContext.allowedRoots.length > 1;
        const map = {
          headerPath: scope.relative === "" ? scope.root : scope.relative,
          depth,
          truncated: walked.truncated,
          ...buildTree(walked.entries, scope.relative, depth),
          ...(includeRoots
            ? {
                roots: rootsContext.allowedRoots.map((allowedRoot) => ({
                  path: allowedRoot,
                  label: rootLabelFor(allowedRoot, rootsContext.allowedRoots),
                  selected:
                    normalizeProjectPathForComparison(allowedRoot) ===
                    normalizeProjectPathForComparison(rootsContext.defaultRoot),
                })),
              }
            : {}),
        };
        const maxBytes = (yield* resolveCallerInlineCapBytes()) ?? UNIVERSAL_INLINE_CAP_BYTES;
        const full = formatMapResult(map);
        const fits = serializedStringBytes(full) <= maxBytes;
        if (fits && parsedOffset.offset === 0) return full;

        const overview = !fits && input.depth === undefined;
        const pageMap = overview
          ? { ...map, depth: 1, ...buildTree(walked.entries, scope.relative, 1) }
          : map;
        const page = formatMapPage(pageMap, parsedOffset.offset, maxBytes, overview);
        return (
          page ??
          (yield* invalidRequest(
            "Map cursor is out of range or the row exceeds the response budget. Use a narrower path.",
          ))
        );
      }),
  ),
  ec_ws_search: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_search>) =>
      guardInspectorReadOrSearch((invocation) => searchWorkspace(input, invocation)),
  ),
  ec_ws_symbols: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_symbols>) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        const scope = yield* resolveInsideWorkspace(root, input.path);
        const scopeInfo = yield* fileSystem
          .stat(scope.target)
          .pipe(Effect.orElseSucceed(() => null));
        if (scopeInfo === null) {
          return yield* invalidRequest(
            `Path '${input.path ?? "."}' does not exist in the workspace.`,
          );
        }
        const kind = input.kind ?? "all";
        const diagnosticsRequested =
          input.diagnostics ?? input.include_diagnostics ?? input.includeDiagnostics ?? false;
        const symbolName = input.name?.trim();
        if (!symbolName) {
          if (input.exact === true) {
            return yield* invalidRequest("Pass 'name' for exact symbol lookup.");
          }
          if (kind === "reference") {
            return yield* invalidRequest("Pass 'name' to find references.");
          }
          if (symbolName === "") {
            return yield* invalidRequest("Pass a non-blank 'name' to look up symbols.");
          }
        }
        let corpusTruncated = false;
        const scopedCandidates =
          scopeInfo.type === "File"
            ? [{ path: scope.relative, kind: "file" as const, size: Number(scopeInfo.size) }]
            : yield* walkWorkspace(scope.root, scope.relative).pipe(
                Effect.map((walked) => {
                  corpusTruncated = walked.truncated;
                  return walked.entries.filter((entry) => entry.kind === "file");
                }),
              );
        const graph = yield* makeWorkspaceSymbolGraph(
          scope.root,
          scopedCandidates
            .filter((entry) => /(?:^|\/)Cargo\.toml$/.test(entry.path))
            .map((entry) => entry.path),
          stripNonCode,
        );
        const crossPackageScope =
          symbolName !== undefined && (yield* graph.isWorkspacePackagePath(scope.relative));
        const candidates = [...scopedCandidates];
        if (crossPackageScope) {
          const workspace = yield* walkWorkspace(scope.root, "");
          corpusTruncated ||= workspace.truncated;
          candidates.push(
            ...workspace.entries.filter(
              (entry) =>
                entry.kind === "file" &&
                !fileInSearchScope(entry.path, scope.relative) &&
                /\.[cm]?tsx?$/.test(entry.path),
            ),
          );
        }
        const collected: Array<
          FormatSymbolHit & {
            readonly column: number;
            readonly matchRank?: number | undefined;
          }
        > = [];
        const perFileTotals = new Map<string, number>();
        const diagnosticMatches = new Map<string, number>();
        let totalObserved = 0;
        let analyzedSymbols = false;
        let searchedOther = false;
        let skippedOversized = false;
        const keepInScope = (module: string) => fileInSearchScope(module, scope.relative);
        const scanConcurrency = 16;
        for (let offset = 0; offset < candidates.length; offset += scanConcurrency) {
          const chunk = candidates.slice(offset, offset + scanConcurrency);
          const chunkOutcomes = yield* Effect.forEach(
            chunk,
            (candidate) =>
              Effect.gen(function* () {
                const inScope = fileInSearchScope(candidate.path, scope.relative);
                const language = languageOf(candidate.path);
                const isSymbolLanguage = SYMBOL_LANGUAGES.has(language);
                if (!isSymbolLanguage && symbolName === undefined) return undefined;
                const size = candidate.size ?? 0;
                if (size > MAX_SEARCH_FILE_BYTES) {
                  return { kind: "oversized" as const };
                }
                const text = yield* readWorkspaceSymbolSource(scope.root, candidate.path);
                if (text === undefined || isBinaryText(text)) return undefined;
                if (isSymbolLanguage) {
                  const scanLanguage = language === "rust" ? "rust" : "typescript";
                  const scanned = yield* scanWorkspaceSymbols(
                    graph,
                    candidate.path,
                    scanLanguage,
                    text,
                    symbolName,
                    input.exact === true,
                    inScope ? undefined : keepInScope,
                  );
                  if (!inScope && scanned.length === 0) return undefined;
                  return { kind: "symbol" as const, path: candidate.path, inScope, scanned };
                }
                const sourceLines = splitSourceLines(text);
                const matcher = new RegExp(`\\b${escapeRegExp(symbolName!)}\\b`, "g");
                const found = searchFileLines(sourceLines, matcher, 0);
                return { kind: "other" as const, path: candidate.path, found };
              }),
            { concurrency: scanConcurrency },
          );
          for (const outcome of chunkOutcomes) {
            if (outcome === undefined) continue;
            if (outcome.kind === "oversized") {
              skippedOversized = true;
              continue;
            }
            if (outcome.kind === "symbol") {
              analyzedSymbols ||= outcome.inScope;
              let fileCount = 0;
              for (const hit of outcome.scanned) {
                if (
                  !outcome.inScope &&
                  (hit.resolvedModule === undefined ||
                    !fileInSearchScope(hit.resolvedModule, scope.relative))
                )
                  continue;
                if (outcome.inScope && diagnosticsRequested && symbolName !== undefined) {
                  const rank =
                    (hit.matchRank ?? 0) * 2 +
                    Number(hit.relationKind === "import" || hit.kind === "reference");
                  diagnosticMatches.set(
                    outcome.path,
                    Math.min(rank, diagnosticMatches.get(outcome.path) ?? Infinity),
                  );
                }
                if (kind !== "all" && hit.kind !== kind) continue;
                fileCount += 1;
                if (symbolName !== undefined || collected.length < MAX_SYMBOL_HITS) {
                  collected.push({
                    file: outcome.path,
                    line: hit.line,
                    column: hit.column,
                    context: hit.context,
                    kind: hit.kind,
                    ...(hit.relationKind === undefined ? {} : { relationKind: hit.relationKind }),
                    ...(hit.sourceModule === undefined ? {} : { sourceModule: hit.sourceModule }),
                    ...(hit.matchRank === undefined ? {} : { matchRank: hit.matchRank }),
                    name: hit.name,
                  });
                }
              }
              if (fileCount > 0) {
                perFileTotals.set(outcome.path, (perFileTotals.get(outcome.path) ?? 0) + fileCount);
                totalObserved += fileCount;
              }
            } else {
              searchedOther = true;
              for (const hit of outcome.found.hits) {
                if (symbolName !== undefined || collected.length < MAX_SYMBOL_HITS) {
                  collected.push({
                    file: outcome.path,
                    line: hit.line,
                    column: hit.column,
                    context: hit.context,
                    kind: "match",
                    name: symbolName,
                  });
                }
              }
              if (outcome.found.total > 0) {
                perFileTotals.set(
                  outcome.path,
                  (perFileTotals.get(outcome.path) ?? 0) + outcome.found.total,
                );
                totalObserved += outcome.found.total;
              }
            }
          }
        }
        if (!analyzedSymbols && !searchedOther && !diagnosticsRequested) {
          return yield* invalidRequest(
            "No Rust or TypeScript files in scope to analyze; pass 'name' to search other languages.",
          );
        }
        if (symbolName !== undefined) {
          collected.sort(
            (left, right) =>
              (left.matchRank ?? 99) - (right.matchRank ?? 99) ||
              left.file.localeCompare(right.file) ||
              left.line - right.line ||
              left.column - right.column,
          );
        }
        const hits = collected.slice(0, MAX_SYMBOL_HITS);
        const diagnostics = diagnosticsRequested
          ? yield* Effect.gen(function* () {
              const invocation = yield* McpInvocationContext.McpInvocationContext;
              const threads = yield* ThreadManagementService.ThreadManagementService;
              const role = yield* resolveCallerDelegatedRole(invocation, threads);
              return yield* collectWorkspaceDiagnostics({
                root: scope.root,
                relative: scope.relative,
                targetIsFile: scopeInfo.type === "File",
                readOnlyCaller:
                  role === "inspector" ||
                  role === "planner" ||
                  (yield* isModeRestrictedCaller(invocation, threads)),
                matchedFiles:
                  symbolName === undefined
                    ? undefined
                    : [...diagnosticMatches]
                        .sort(
                          ([leftFile, leftRank], [rightFile, rightRank]) =>
                            leftRank - rightRank || leftFile.localeCompare(rightFile),
                        )
                        .map(([file]) => file),
                sourceFiles: scopedCandidates.map((candidate) => candidate.path),
              });
            })
          : undefined;
        return formatSymbolsResult({
          hits,
          perFileTotals,
          totalObserved,
          countComplete: !corpusTruncated && !skippedOversized,
          ...(diagnostics === undefined ? {} : { diagnostics }),
        });
      }),
  ),
  ec_ws_read: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_read>) =>
      guardInspectorReadOrSearch(({ runState, caller, isInspector, recordInspectorUsage }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const rootsContext = yield* resolveWorkspaceRootsContext();
          const hasPath = input.path !== undefined;
          const hasSingleParam = hasAnySingleReadParam(input);
          const hasReads = input.reads !== undefined;
          const topContextLines = input.context_lines ?? input.contextLines;

          if (hasReads && (hasPath || hasSingleParam)) {
            return yield* invalidRequest(
              "Pass either top-level `path` (with optional line range or `symbol`) or `reads`, not both.",
            );
          }
          if (!hasReads && !hasPath) {
            return yield* invalidRequest("Pass `path` or a non-empty `reads` array.");
          }
          if (!hasReads && input.symbol !== undefined && hasExplicitLineBounds(input)) {
            return yield* invalidRequest(
              "Cannot combine `symbol` with `start_line` or `end_line`. Pass either `symbol` (with optional `context_lines`/`max_lines`) or a line range.",
            );
          }
          if (hasReads) {
            if (input.reads.length === 0) {
              return yield* invalidRequest(
                `\`reads\` must contain between 1 and ${MAX_BATCH_READ_SLICES} slices.`,
              );
            }
            if (input.reads.length > MAX_BATCH_READ_SLICES) {
              return yield* invalidRequest(
                `\`reads\` accepts at most ${MAX_BATCH_READ_SLICES} slices (got ${input.reads.length}). Split into smaller batches.`,
              );
            }
            for (let index = 0; index < input.reads.length; index += 1) {
              const slice = input.reads[index]!;
              if (slice.symbol !== undefined && hasExplicitLineBounds(slice)) {
                return yield* invalidRequest(
                  `reads[${index}] ('${slice.path}'): Cannot combine \`symbol\` with \`start_line\` or \`end_line\`. Pass either \`symbol\` (with optional \`context_lines\`/\`max_lines\`) or a line range.`,
                );
              }
            }
          }

          const rootSelection =
            input.root === undefined || input.root.trim().length === 0
              ? { ok: true as const, root: rootsContext.defaultRoot }
              : yield* matchAllowedRootFromContext(rootsContext, input.root).pipe(
                  Effect.map((root) => ({ ok: true as const, root })),
                  Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
                );

          const resolveReadTarget = Effect.fn("WorkspaceToolkit.resolveReadTarget")(function* (
            targetPath: string,
            sliceLabel?: string,
          ) {
            if (rootSelection.ok) {
              const inside = yield* resolveInsideWorkspace(rootSelection.root, targetPath).pipe(
                Effect.map((scope) => ({ ok: true as const, scope })),
                Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
              );
              if (inside.ok) return inside.scope;
              const spill = yield* resolveAntigravitySpillReadScope(undefined, targetPath);
              if (spill !== undefined) return spill;
              return yield* sliceLabel === undefined
                ? inside.error
                : invalidRequest(`${sliceLabel}: ${inside.error.message}`);
            }
            const spill = yield* resolveAntigravitySpillReadScope(input.root, targetPath);
            if (spill !== undefined) return spill;
            return yield* sliceLabel === undefined
              ? rootSelection.error
              : invalidRequest(`${sliceLabel}: ${rootSelection.error.message}`);
          });

          const capBytes = (yield* resolveCallerInlineCapBytes()) ?? UNIVERSAL_INLINE_CAP_BYTES;
          const effectiveInlineCapBytes = isInspector
            ? capBytes - INSPECTOR_WARNING_RESERVE_BYTES
            : capBytes;

          interface PendingReadRecord {
            readonly canonicalRoot: string;
            readonly relPath: string;
            readonly displayPath: string;
            readonly fileSignature: string;
            readonly blockIndex: number;
            readonly requestedStartLine: number;
            readonly symbolLabel?: string | undefined;
          }

          const getDeliveredReadRange = (
            rendered: string | undefined,
            requestedStartLine: number,
          ): { readonly startLine: number; readonly endLine: number } | undefined => {
            if (rendered === undefined) return undefined;
            const renderedRows = rendered.split("\n");
            if (renderedRows.length <= 1 || renderedRows[0]!.includes("line_truncated")) {
              return undefined;
            }
            return {
              startLine: requestedStartLine,
              endLine: requestedStartLine + renderedRows.length - 2,
            };
          };

          const getClippedReadFingerprint = (
            rendered: string | undefined,
            startLine: number,
          ): string | undefined => {
            if (rendered === undefined) return undefined;
            const firstLineEnd = rendered.indexOf("\n");
            if (firstLineEnd === -1) return undefined;
            const header = rendered.slice(0, firstLineEnd);
            if (!header.includes("line_truncated")) return undefined;
            const contentRow = rendered.slice(firstLineEnd + 1);
            const linePrefix = `${startLine}| `;
            if (!contentRow.startsWith(linePrefix)) return undefined;
            const rawContent = contentRow.slice(linePrefix.length);
            const clippedContent = rawContent.endsWith("…") ? rawContent.slice(0, -1) : rawContent;
            if (clippedContent.length === 0) return undefined;
            return computeClippedReadFingerprint(clippedContent);
          };

          const finalizeReadOutput = (
            formatted: string,
            isBatch: boolean,
            pendingRecords: ReadonlyArray<PendingReadRecord>,
            duplicate: boolean,
            stallSuffix = "",
          ): string => {
            const renderedBlocks = isBatch ? formatted.split("\n\n") : [formatted];
            for (const record of pendingRecords) {
              const deliveredRange = getDeliveredReadRange(
                renderedBlocks[record.blockIndex],
                record.requestedStartLine,
              );
              if (deliveredRange === undefined) continue;
              runState.recordReadSlice({
                runKey: caller.runKey,
                threadId: caller.threadId,
                sessionKey: caller.sessionKey,
                canonicalRoot: record.canonicalRoot,
                relPath: record.relPath,
                displayPath: record.displayPath,
                startLine: deliveredRange.startLine,
                endLine: deliveredRange.endLine,
                fileSignature: record.fileSignature,
                ...(record.symbolLabel === undefined ? {} : { symbolLabel: record.symbolLabel }),
                deferStallTracking: true,
              });
            }
            const withStall =
              stallSuffix.length > 0 &&
              serializedStringBytes(`${formatted}${stallSuffix}`) <= capBytes
                ? `${formatted}${stallSuffix}`
                : formatted;
            if (!isInspector) return withStall;
            const usage = recordInspectorUsage(countReadBlockContentLines(formatted), {
              duplicate,
            });
            const warned = `${withStall}${usage?.softWarning ?? ""}`;
            return serializedStringBytes(warned) <= capBytes ? warned : withStall;
          };

          const isOptionalAgentsFilePath = (relativePath: string): boolean =>
            relativePath === "AGENTS.md" || relativePath.endsWith("/AGENTS.md");
          const hasTrailingSlash = (rawPath: string): boolean => {
            const trimmed = rawPath.trimEnd();
            return trimmed.endsWith("/") || trimmed.endsWith("\\");
          };
          const makeAbsentOptionalBlockInput = (relativePath: string): FormatReadBlockInput => ({
            path: relativePath,
            language: languageOf(relativePath),
            sizeBytes: 0,
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            truncated: false,
            lines: [],
            dedupStub: `${relativePath} [absent: optional AGENTS.md not found]`,
          });
          const statReadTarget = (target: string, requestedPath: string, relativePath: string) =>
            fileSystem.stat(target).pipe(
              Effect.map((info) => ({ _tag: "Found" as const, info })),
              Effect.catch((error) =>
                Effect.succeed(
                  error._tag === "PlatformError" &&
                    error.reason._tag === "NotFound" &&
                    isOptionalAgentsFilePath(relativePath) &&
                    !hasTrailingSlash(requestedPath)
                    ? { _tag: "AbsentOptional" as const }
                    : { _tag: "Unavailable" as const },
                ),
              ),
            );

          if (!hasReads) {
            const singlePath = input.path!;
            const scope = yield* resolveReadTarget(singlePath);
            const statResult = yield* statReadTarget(scope.target, singlePath, scope.relative);
            if (statResult._tag === "AbsentOptional") {
              const formatted = fitReadBlockToByteCap(
                makeAbsentOptionalBlockInput(scope.relative),
                effectiveInlineCapBytes,
              );
              return finalizeReadOutput(formatted, false, [], false);
            }
            if (statResult._tag !== "Found" || statResult.info.type !== "File") {
              return yield* invalidRequest(`Path '${singlePath}' is not a file in the workspace.`);
            }
            const info = statResult.info;
            if (Number(info.size) > MAX_READ_FILE_BYTES) {
              return yield* invalidRequest(
                `'${singlePath}' is ${info.size} bytes; reads are capped at ${MAX_READ_FILE_BYTES} bytes. Use ec_ws_search to locate the section you need.`,
              );
            }
            const bytes = yield* fileSystem
              .readFile(scope.target)
              .pipe(Effect.mapError(() => ioFailure(`Failed to read '${singlePath}'.`)));
            if (bytes.byteLength > MAX_READ_FILE_BYTES) {
              return yield* invalidRequest(
                `'${singlePath}' is ${bytes.byteLength} bytes; reads are capped at ${MAX_READ_FILE_BYTES} bytes. Use ec_ws_search to locate the section you need.`,
              );
            }
            const text = yield* decodeWorkspaceReadText({
              bytes,
              path: scope.relative,
            });
            const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
            const loaded: LoadedReadFile = {
              sizeBytes: bytes.byteLength,
              text,
              lines: splitSourceLines(text),
              fileSignature: computeWorkspaceFileSignature(mtimeMs, bytes.byteLength, text),
            };
            const resolvedPlan = resolveSlicePlan({
              slice: input,
              topContextLines,
              targetPath: scope.target,
              relativePath: scope.relative,
              loaded,
              slicePrefix: "",
            });
            if (!resolvedPlan.ok) {
              return yield* resolvedPlan.error;
            }
            const plan = resolvedPlan.plan;
            const effectiveForce = input.force ?? false;
            const dedup =
              plan.lines.length > 0
                ? runState.checkReadSlice({
                    runKey: caller.runKey,
                    threadId: caller.threadId,
                    sessionKey: caller.sessionKey,
                    canonicalRoot: scope.root,
                    relPath: scope.relative,
                    displayPath: scope.relative,
                    startLine: plan.startLine,
                    endLine: plan.endLine,
                    fileSignature: loaded.fileSignature,
                    force: effectiveForce,
                    deferStallTracking: true,
                  })
                : { deduplicated: false as const };

            const blockInput: FormatReadBlockInput = dedup.deduplicated
              ? {
                  path: scope.relative,
                  language: languageOf(scope.relative),
                  sizeBytes: loaded.sizeBytes,
                  startLine: plan.startLine,
                  endLine: plan.endLine,
                  totalLines: loaded.lines.length,
                  truncated: false,
                  lines: [],
                  dedupStub: dedup.stub,
                }
              : {
                  path: scope.relative,
                  language: languageOf(scope.relative),
                  sizeBytes: loaded.sizeBytes,
                  startLine: plan.startLine,
                  endLine: plan.endLine,
                  totalLines: loaded.lines.length,
                  truncated: plan.truncated,
                  ...(plan.symbolHeader === undefined ? {} : { symbolHeader: plan.symbolHeader }),
                  ...(plan.symbolTruncated === true ? { symbolTruncated: true } : {}),
                  ...(plan.nextStartLine === undefined
                    ? {}
                    : { nextStartLine: plan.nextStartLine }),
                  lines: plan.lines,
                };

            let formatted = fitReadBlockToByteCap(blockInput, effectiveInlineCapBytes);
            const deliveredRange =
              !dedup.deduplicated && plan.lines.length > 0
                ? getDeliveredReadRange(formatted, plan.startLine)
                : undefined;
            const clippedFingerprint =
              !dedup.deduplicated && plan.lines.length > 0 && deliveredRange === undefined
                ? getClippedReadFingerprint(formatted, plan.startLine)
                : undefined;
            const lineTruncated =
              !dedup.deduplicated && plan.lines.length > 0 && deliveredRange === undefined;
            let stallSuffix = "";
            if (plan.lines.length > 0) {
              const classifiedRange = deliveredRange ?? {
                startLine: plan.startLine,
                endLine: plan.endLine,
              };
              const classification: ReadSliceClassification = runState.classifyReadSlice({
                runKey: caller.runKey,
                threadId: caller.threadId,
                sessionKey: caller.sessionKey,
                canonicalRoot: scope.root,
                relPath: scope.relative,
                displayPath: scope.relative,
                startLine: classifiedRange.startLine,
                endLine: classifiedRange.endLine,
                fileSignature: loaded.fileSignature,
                ...(clippedFingerprint === undefined ? {} : { clippedFingerprint }),
              });
              const outcome =
                classification === "raw_duplicate" || classification === "recovery_repeat"
                  ? "unproductive"
                  : lineTruncated && clippedFingerprint === undefined
                    ? "neutral"
                    : classification === "recovery_first"
                      ? "recovery_first"
                      : "fresh";
              const actionLabel = effectiveForce ? "forced re-read" : "repeated read";
              const verdict = runState.recordReadInvocation({
                runKey: caller.runKey,
                threadId: caller.threadId,
                sessionKey: caller.sessionKey,
                outcome,
                force: effectiveForce,
                deduplicated: dedup.deduplicated,
                actionDescription: `${actionLabel} of ${scope.relative}:L${classifiedRange.startLine}-L${classifiedRange.endLine}`,
                ...(clippedFingerprint === undefined
                  ? {}
                  : {
                      clippedEvidence: [
                        {
                          canonicalRoot: scope.root,
                          relPath: scope.relative,
                          startLine: classifiedRange.startLine,
                          fileSignature: loaded.fileSignature,
                          fingerprint: clippedFingerprint,
                        },
                      ],
                    }),
              });
              if (verdict.blocked) {
                return yield* new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message: verdict.reason!,
                });
              }
              if (verdict.warning !== undefined) {
                if (dedup.deduplicated) {
                  stallSuffix = ` ${verdict.warning}`;
                } else {
                  stallSuffix = `\n\n${verdict.warning}`;
                  if (serializedStringBytes(`${formatted}${stallSuffix}`) > capBytes) {
                    formatted = fitReadBlockToByteCap(
                      blockInput,
                      Math.max(256, effectiveInlineCapBytes - STALL_WARNING_RESERVE_BYTES),
                    );
                  }
                }
              }
            }
            const pendingRecords: PendingReadRecord[] =
              !dedup.deduplicated && plan.lines.length > 0
                ? [
                    {
                      canonicalRoot: scope.root,
                      relPath: scope.relative,
                      displayPath: scope.relative,
                      fileSignature: loaded.fileSignature,
                      blockIndex: 0,
                      requestedStartLine: plan.startLine,
                      symbolLabel: plan.symbolLabel,
                    },
                  ]
                : [];
            return finalizeReadOutput(
              formatted,
              false,
              pendingRecords,
              dedup.deduplicated,
              stallSuffix,
            );
          }

          const slices = input.reads;
          const loadedFiles = new Map<string, LoadedReadFile>();
          let aggregateSourceBytes = 0;

          type PreparedBatchSlice =
            | {
                readonly kind: "absent";
                readonly index: number;
                readonly sliceLabel: string;
                readonly scope: {
                  readonly root: string;
                  readonly target: string;
                  readonly relative: string;
                };
                readonly blockInput: FormatReadBlockInput;
              }
            | {
                readonly kind: "file";
                readonly index: number;
                readonly sliceLabel: string;
                readonly scope: {
                  readonly root: string;
                  readonly target: string;
                  readonly relative: string;
                };
                readonly fileKey: string;
                readonly loaded: LoadedReadFile;
                readonly plan: ResolvedSlicePlan;
                readonly effectiveForce: boolean;
                readonly runDedupStub: string | undefined;
              };

          const prepared: PreparedBatchSlice[] = [];
          for (let index = 0; index < slices.length; index += 1) {
            const slice = slices[index]!;
            const sliceLabel = `reads[${index}] ('${slice.path}')`;
            const scope = yield* resolveReadTarget(slice.path, sliceLabel);
            const fileKey = normalizeProjectPathForComparison(scope.target);
            let loaded = loadedFiles.get(fileKey);
            if (loaded === undefined) {
              const statResult = yield* statReadTarget(scope.target, slice.path, scope.relative);
              if (statResult._tag === "AbsentOptional") {
                prepared.push({
                  kind: "absent",
                  index,
                  sliceLabel,
                  scope,
                  blockInput: makeAbsentOptionalBlockInput(scope.relative),
                });
                continue;
              }
              if (statResult._tag !== "Found" || statResult.info.type !== "File") {
                return yield* invalidRequest(
                  `${sliceLabel}: Path '${slice.path}' is not a file in the workspace.`,
                );
              }
              const info = statResult.info;
              const statSize = Number(info.size);
              if (
                statSize > MAX_READ_FILE_BYTES ||
                aggregateSourceBytes + statSize > MAX_BATCH_READ_SOURCE_BYTES
              ) {
                return yield* invalidRequest(
                  `${sliceLabel}: exceeds the ${MAX_BATCH_READ_SOURCE_BYTES}-byte batch source cap (${aggregateSourceBytes + statSize} bytes across distinct files). Request fewer files or read larger files individually.`,
                );
              }
              const bytes = yield* fileSystem
                .readFile(scope.target)
                .pipe(
                  Effect.mapError(() =>
                    ioFailure(`${sliceLabel}: Failed to read '${slice.path}'.`),
                  ),
                );
              if (
                bytes.byteLength > MAX_READ_FILE_BYTES ||
                aggregateSourceBytes + bytes.byteLength > MAX_BATCH_READ_SOURCE_BYTES
              ) {
                return yield* invalidRequest(
                  `${sliceLabel}: exceeds the ${MAX_BATCH_READ_SOURCE_BYTES}-byte batch source cap (${aggregateSourceBytes + bytes.byteLength} bytes across distinct files). Request fewer files or read larger files individually.`,
                );
              }
              aggregateSourceBytes += bytes.byteLength;
              const text = yield* decodeWorkspaceReadText({
                bytes,
                path: scope.relative,
                sliceLabel,
              });
              const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
              loaded = {
                sizeBytes: bytes.byteLength,
                text,
                lines: splitSourceLines(text),
                fileSignature: computeWorkspaceFileSignature(mtimeMs, bytes.byteLength, text),
              };
              loadedFiles.set(fileKey, loaded);
            }

            const resolvedPlan = resolveSlicePlan({
              slice,
              topContextLines,
              targetPath: scope.target,
              relativePath: scope.relative,
              loaded,
              slicePrefix: `${sliceLabel}: `,
            });
            if (!resolvedPlan.ok) {
              return yield* resolvedPlan.error;
            }
            const plan = resolvedPlan.plan;
            const effectiveForce = slice.force ?? input.force ?? false;

            let runDedupStub: string | undefined;
            if (!effectiveForce && plan.lines.length > 0) {
              const runDedup = runState.checkReadSlice({
                runKey: caller.runKey,
                threadId: caller.threadId,
                sessionKey: caller.sessionKey,
                canonicalRoot: scope.root,
                relPath: scope.relative,
                displayPath: scope.relative,
                startLine: plan.startLine,
                endLine: plan.endLine,
                fileSignature: loaded.fileSignature,
                force: false,
                deferStallTracking: true,
              });
              if (runDedup.deduplicated) {
                runDedupStub = runDedup.stub;
              }
            }

            prepared.push({
              kind: "file",
              index,
              sliceLabel,
              scope,
              fileKey,
              loaded,
              plan,
              effectiveForce,
              runDedupStub,
            });
          }

          const intraDedupDisabled = new Set<number>();
          let finalBlockInputs: FormatReadBlockInput[] = [];
          let finalFormatted = "";

          for (let attempt = 0; attempt <= prepared.length; attempt += 1) {
            const plannedIntervalsByFile = new Map<
              string,
              Array<{
                readonly index: number;
                readonly startLine: number;
                readonly endLine: number;
              }>
            >();
            const intraCoveredBy = new Array<
              | { readonly byIndex: number; readonly startLine: number; readonly endLine: number }
              | undefined
            >(prepared.length);

            for (const entry of prepared) {
              if (
                entry.kind === "absent" ||
                entry.runDedupStub !== undefined ||
                entry.plan.lines.length === 0
              )
                continue;
              if (!entry.effectiveForce && !intraDedupDisabled.has(entry.index)) {
                const prior = plannedIntervalsByFile.get(entry.fileKey);
                const covered = prior?.find(
                  (interval) =>
                    interval.startLine <= entry.plan.startLine &&
                    interval.endLine >= entry.plan.endLine,
                );
                if (covered !== undefined) {
                  intraCoveredBy[entry.index] = {
                    byIndex: covered.index,
                    startLine: covered.startLine,
                    endLine: covered.endLine,
                  };
                  continue;
                }
              }
              const existing = plannedIntervalsByFile.get(entry.fileKey);
              const interval = {
                index: entry.index,
                startLine: entry.plan.startLine,
                endLine: entry.plan.endLine,
              };
              if (existing === undefined) plannedIntervalsByFile.set(entry.fileKey, [interval]);
              else existing.push(interval);
            }

            const lineCounts = prepared.map((entry) =>
              entry.kind === "absent" ||
              entry.runDedupStub !== undefined ||
              intraCoveredBy[entry.index] !== undefined
                ? 0
                : entry.plan.lines.length,
            );
            const allocatedLines = allocateBatchLineBudgets(lineCounts, MAX_BATCH_READ_LINES);

            let needsRetry = false;
            const resolvedIntraEnd = new Array<number | undefined>(prepared.length);
            for (const entry of prepared) {
              const covered = intraCoveredBy[entry.index];
              if (entry.kind === "absent" || covered === undefined) continue;
              const ownerAllocated = allocatedLines[covered.byIndex]!;
              const ownerAllocatedEnd = covered.startLine + ownerAllocated - 1;
              if (ownerAllocated === 0 || ownerAllocatedEnd < entry.plan.endLine) {
                intraDedupDisabled.add(entry.index);
                needsRetry = true;
              } else {
                resolvedIntraEnd[entry.index] = ownerAllocatedEnd;
              }
            }
            if (needsRetry) continue;

            const blockInputs: FormatReadBlockInput[] = prepared.map((entry) => {
              if (entry.kind === "absent") return entry.blockInput;
              const covered = intraCoveredBy[entry.index];
              const dedupStub =
                entry.runDedupStub ??
                (covered !== undefined
                  ? `${entry.scope.relative}: already read earlier in this run at L${covered.startLine}-L${resolvedIntraEnd[entry.index] ?? covered.endLine}; pass force: true to re-read`
                  : undefined);
              if (dedupStub !== undefined) {
                return {
                  path: entry.scope.relative,
                  language: languageOf(entry.scope.relative),
                  sizeBytes: entry.loaded.sizeBytes,
                  startLine: entry.plan.startLine,
                  endLine: entry.plan.endLine,
                  totalLines: entry.loaded.lines.length,
                  truncated: false,
                  lines: [],
                  dedupStub,
                };
              }
              if (entry.plan.lines.length === 0) {
                return {
                  path: entry.scope.relative,
                  language: languageOf(entry.scope.relative),
                  sizeBytes: entry.loaded.sizeBytes,
                  startLine: entry.plan.startLine,
                  endLine: entry.plan.endLine,
                  totalLines: entry.loaded.lines.length,
                  truncated: entry.plan.truncated,
                  ...(entry.plan.symbolHeader === undefined
                    ? {}
                    : { symbolHeader: entry.plan.symbolHeader }),
                  lines: [],
                };
              }
              const allocated = allocatedLines[entry.index]!;
              if (allocated === 0) {
                return {
                  path: entry.scope.relative,
                  language: languageOf(entry.scope.relative),
                  sizeBytes: entry.loaded.sizeBytes,
                  startLine: entry.plan.startLine,
                  endLine: entry.plan.startLine - 1,
                  totalLines: entry.loaded.lines.length,
                  truncated: true,
                  ...(entry.plan.symbolHeader === undefined
                    ? {}
                    : { symbolHeader: entry.plan.symbolHeader, symbolTruncated: true }),
                  batchLineCap: true,
                  nextStartLine: entry.plan.startLine,
                  lines: [],
                };
              }
              if (allocated < entry.plan.lines.length) {
                const clampedLines = entry.plan.lines.slice(0, allocated);
                const clampedEndLine = entry.plan.startLine + clampedLines.length - 1;
                return {
                  path: entry.scope.relative,
                  language: languageOf(entry.scope.relative),
                  sizeBytes: entry.loaded.sizeBytes,
                  startLine: entry.plan.startLine,
                  endLine: clampedEndLine,
                  totalLines: entry.loaded.lines.length,
                  truncated: true,
                  ...(entry.plan.symbolHeader === undefined
                    ? {}
                    : { symbolHeader: entry.plan.symbolHeader, symbolTruncated: true }),
                  batchLineCap: true,
                  nextStartLine: clampedEndLine + 1,
                  lines: clampedLines,
                };
              }
              return {
                path: entry.scope.relative,
                language: languageOf(entry.scope.relative),
                sizeBytes: entry.loaded.sizeBytes,
                startLine: entry.plan.startLine,
                endLine: entry.plan.endLine,
                totalLines: entry.loaded.lines.length,
                truncated: entry.plan.truncated,
                ...(entry.plan.symbolHeader === undefined
                  ? {}
                  : { symbolHeader: entry.plan.symbolHeader }),
                ...(entry.plan.symbolTruncated === true ? { symbolTruncated: true } : {}),
                ...(entry.plan.nextStartLine === undefined
                  ? {}
                  : { nextStartLine: entry.plan.nextStartLine }),
                lines: entry.plan.lines,
              };
            });

            let formatted = formatCappedReadBlocks(blockInputs, effectiveInlineCapBytes);
            const renderedBlocks = formatted.split("\n\n");
            let stubEndAdjusted = false;
            for (const entry of prepared) {
              const covered = intraCoveredBy[entry.index];
              if (entry.kind === "absent" || covered === undefined) continue;
              const ownerRendered = renderedBlocks[covered.byIndex];
              const ownerRows = ownerRendered === undefined ? [] : ownerRendered.split("\n");
              const ownerContentLines =
                ownerRows.length > 1 && !ownerRows[0]!.includes("line_truncated")
                  ? ownerRows.length - 1
                  : 0;
              const ownerActualEnd = covered.startLine + ownerContentLines - 1;
              if (ownerContentLines === 0 || ownerActualEnd < entry.plan.endLine) {
                intraDedupDisabled.add(entry.index);
                needsRetry = true;
              } else if (ownerActualEnd !== (resolvedIntraEnd[entry.index] ?? covered.endLine)) {
                blockInputs[entry.index] = {
                  ...blockInputs[entry.index]!,
                  dedupStub: `${entry.scope.relative}: already read earlier in this run at L${covered.startLine}-L${ownerActualEnd}; pass force: true to re-read`,
                };
                stubEndAdjusted = true;
              }
            }
            if (needsRetry) continue;
            if (stubEndAdjusted) {
              formatted = formatCappedReadBlocks(blockInputs, effectiveInlineCapBytes);
            }
            finalBlockInputs = blockInputs;
            finalFormatted = formatted;
            break;
          }

          const pendingRecords: PendingReadRecord[] = [];
          for (let index = 0; index < prepared.length; index += 1) {
            const entry = prepared[index]!;
            const blockInput = finalBlockInputs[index]!;
            if (
              entry.kind === "file" &&
              blockInput.dedupStub === undefined &&
              blockInput.lines.length > 0
            ) {
              pendingRecords.push({
                canonicalRoot: entry.scope.root,
                relPath: entry.scope.relative,
                displayPath: entry.scope.relative,
                fileSignature: entry.loaded.fileSignature,
                blockIndex: index,
                requestedStartLine: blockInput.startLine,
                symbolLabel: entry.plan.symbolLabel,
              });
            }
          }

          const fileEntries = prepared.filter((entry) => entry.kind === "file");
          const whollyDeduplicated =
            fileEntries.length > 0 &&
            fileEntries.every((entry) => entry.runDedupStub !== undefined);
          const renderedBlocks = finalFormatted.split("\n\n");
          let hasProductiveCandidate = false;
          let hasUnproductiveCandidate = false;
          let hasFreshDelivered = false;
          let hasRecoveryFirstDelivered = false;
          const clippedEvidence: Array<ClippedReadEvidence> = [];
          const seenClippedKeys = new Set<string>();
          let firstUnproductive:
            | {
                readonly displayPath: string;
                readonly startLine: number;
                readonly endLine: number;
              }
            | undefined;
          for (const entry of fileEntries) {
            if (entry.plan.lines.length === 0) continue;
            const pendingRecord = pendingRecords.find(
              (record) => record.blockIndex === entry.index,
            );
            const deliveredRange =
              pendingRecord === undefined
                ? undefined
                : getDeliveredReadRange(
                    renderedBlocks[pendingRecord.blockIndex],
                    pendingRecord.requestedStartLine,
                  );
            const clippedFingerprint =
              pendingRecord === undefined || deliveredRange !== undefined
                ? undefined
                : getClippedReadFingerprint(
                    renderedBlocks[pendingRecord.blockIndex],
                    pendingRecord.requestedStartLine,
                  );
            const classifiedRange = deliveredRange ?? {
              startLine: entry.plan.startLine,
              endLine: entry.plan.endLine,
            };
            const classification = runState.classifyReadSlice({
              runKey: caller.runKey,
              threadId: caller.threadId,
              sessionKey: caller.sessionKey,
              canonicalRoot: entry.scope.root,
              relPath: entry.scope.relative,
              displayPath: entry.scope.relative,
              startLine: classifiedRange.startLine,
              endLine: classifiedRange.endLine,
              fileSignature: entry.loaded.fileSignature,
              ...(clippedFingerprint === undefined ? {} : { clippedFingerprint }),
            });
            if (clippedFingerprint !== undefined) {
              const dedupKey = `${entry.scope.root}\0${entry.scope.relative}\0${classifiedRange.startLine}\0${clippedFingerprint}`;
              if (!seenClippedKeys.has(dedupKey)) {
                seenClippedKeys.add(dedupKey);
                clippedEvidence.push({
                  canonicalRoot: entry.scope.root,
                  relPath: entry.scope.relative,
                  startLine: classifiedRange.startLine,
                  fileSignature: entry.loaded.fileSignature,
                  fingerprint: clippedFingerprint,
                });
              }
            }
            if (classification === "fresh" || classification === "recovery_first") {
              hasProductiveCandidate = true;
              if (deliveredRange !== undefined || clippedFingerprint !== undefined) {
                if (classification === "fresh") hasFreshDelivered = true;
                else hasRecoveryFirstDelivered = true;
              }
            } else {
              hasUnproductiveCandidate = true;
              firstUnproductive ??= {
                displayPath: entry.scope.relative,
                startLine: classifiedRange.startLine,
                endLine: classifiedRange.endLine,
              };
            }
          }
          const batchOutcome = hasFreshDelivered
            ? "fresh"
            : hasRecoveryFirstDelivered
              ? "recovery_first"
              : hasUnproductiveCandidate && !hasProductiveCandidate
                ? "unproductive"
                : "neutral";
          const batchForce = fileEntries.some((entry) => entry.effectiveForce);
          const verdict = runState.recordReadInvocation({
            runKey: caller.runKey,
            threadId: caller.threadId,
            sessionKey: caller.sessionKey,
            outcome: batchOutcome,
            force: batchForce,
            deduplicated: whollyDeduplicated,
            actionDescription:
              firstUnproductive === undefined
                ? "repeated batch read"
                : `${batchForce ? "forced " : ""}repeated batch read (${fileEntries.length} slices; e.g. ${firstUnproductive.displayPath}:L${firstUnproductive.startLine}-L${firstUnproductive.endLine})`,
            ...(clippedEvidence.length === 0 ? {} : { clippedEvidence }),
          });
          if (verdict.blocked) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: verdict.reason!,
            });
          }
          let stallSuffix = "";
          if (verdict.warning !== undefined) {
            const firstStubEntry = whollyDeduplicated
              ? fileEntries.find((entry) => entry.runDedupStub !== undefined)
              : undefined;
            if (firstStubEntry !== undefined) {
              const targetBlock = finalBlockInputs[firstStubEntry.index]!;
              finalBlockInputs[firstStubEntry.index] = {
                ...targetBlock,
                dedupStub: `${targetBlock.dedupStub} ${verdict.warning}`,
              };
              finalFormatted = formatCappedReadBlocks(finalBlockInputs, effectiveInlineCapBytes);
            } else {
              stallSuffix = `\n\n${verdict.warning}`;
              if (serializedStringBytes(`${finalFormatted}${stallSuffix}`) > capBytes) {
                finalFormatted = formatCappedReadBlocks(
                  finalBlockInputs,
                  Math.max(256, effectiveInlineCapBytes - STALL_WARNING_RESERVE_BYTES),
                );
              }
            }
          }
          return finalizeReadOutput(
            finalFormatted,
            true,
            pendingRecords,
            whollyDeduplicated,
            stallSuffix,
          );
        }),
      ),
  ),
  ec_ws_replace: McpToolAccess.actsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_replace>) =>
      Effect.gen(function* () {
        const creating = input.old === "";
        const { root, context: rootsContext } = yield* resolveSelectedWritableWorkspaceRoot(
          input.root,
          creating,
        );
        const targetScope = creating
          ? yield* resolveCreateTarget(root, input.path)
          : yield* resolveInsideWorkspace(root, input.path);
        if (targetScope.relative.length === 0) {
          return yield* invalidRequest(`Path '${input.path}' is not a file in the workspace.`);
        }
        const invocation = yield* McpInvocationContext.McpInvocationContext;
        const callerId = invocation.thread?.threadId;
        const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
        let teamScope: Effect.Success<ReturnType<typeof teamScratchpadScope>> | undefined;
        if (callerId !== undefined && Option.isSome(serverConfig)) {
          const teamThreadId = yield* resolveTeamThreadId(callerId);
          if (teamThreadId !== null) {
            teamScope = yield* teamScratchpadScope(teamThreadId).pipe(
              Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
            );
            if (callerId !== teamThreadId) {
              const delegatedTask = yield* findTeamDelegatedTaskContextByChildThread(
                teamScope,
                callerId,
              ).pipe(
                Effect.mapError(
                  () =>
                    new OrchestratorMcpFailure({
                      code: "capability_denied",
                      message: "Delegated task assignment could not be verified; write denied.",
                    }),
                ),
              );
              if (delegatedTask?.checklistItemId !== undefined) {
                const checklist = yield* readTeamChecklist(teamScope, {
                  projectEvidence: false,
                }).pipe(
                  Effect.mapError(
                    () =>
                      new OrchestratorMcpFailure({
                        code: "capability_denied",
                        message: `Assigned checklist item '${delegatedTask.checklistItemId}' could not be read; write denied.`,
                      }),
                  ),
                );
                const assignedItem = checklist.items.find(
                  (entry) => entry.id === delegatedTask.checklistItemId,
                );
                if (assignedItem === undefined) {
                  return yield* new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message: `Assigned checklist item '${delegatedTask.checklistItemId}' was not found; write denied.`,
                  });
                }
                const assignedScope = yield* resolveAssignedChecklistScope(
                  rootsContext,
                  assignedItem,
                  delegatedTask.root,
                );
                yield* assertPathsWithinAssignedChecklistScope(rootsContext, assignedScope, root, {
                  mode: "write",
                  relativePath: targetScope.relative,
                });
              }
            }
          }
        }
        const authority = creating
          ? yield* acquireSelectedWorkspaceAuthority(input.root, root)
          : undefined;
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const pending =
          authority !== undefined
            ? yield* files
                .prepareMissing({
                  cwd: root,
                  ...authority,
                  relativePath: targetScope.relative,
                  newText: input.new,
                  line: input.line,
                })
                .pipe(
                  Effect.mapError((error) =>
                    error._tag === "UnknownWorkspaceError"
                      ? new OrchestratorMcpFailure({
                          code: "capability_denied",
                          message: error.message,
                        })
                      : publishFailure(error),
                  ),
                )
            : undefined;
        const overlaps: ReadonlyArray<TeamReservationOverlap> =
          teamScope !== undefined && callerId !== undefined && Option.isSome(serverConfig)
            ? yield* findOverlappingTeamReservations(teamScope, {
                root,
                files: [targetScope.relative],
                excludeOwnerThreadId: callerId,
              }).pipe(Effect.provideService(ServerConfig.ServerConfig, serverConfig.value))
            : [];
        const blocking = overlaps.find((item) => item.reservation.mode === "block");
        if (blocking !== undefined) {
          const ownerDisplay = blocking.reservation.ownerLabel
            ? `${blocking.reservation.ownerLabel} (${blocking.reservation.ownerThreadId})`
            : blocking.reservation.ownerThreadId;
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `File '${targetScope.relative}' is reserved in 'block' mode by ${ownerDisplay} (reservation '${blocking.reservation.id}'). Coordinate with the owner or wait until the reservation is released.`,
          });
        }
        const result =
          pending !== undefined
            ? yield* pending.publish.pipe(Effect.mapError(publishFailure))
            : yield* files
                .replaceText({
                  cwd: targetScope.root,
                  relativePath: targetScope.relative,
                  line: input.line,
                  oldText: input.old,
                  newText: input.new,
                })
                .pipe(
                  Effect.mapError((error) => {
                    if (error._tag === "WorkspaceFileSystemOperationError") {
                      return replaceIoFailure(error);
                    }
                    if (error._tag === "UnknownWorkspaceError") {
                      return new OrchestratorMcpFailure({
                        code: "capability_denied",
                        message: error.message,
                      });
                    }
                    if (
                      error._tag === "WorkspaceFileReplaceError" &&
                      (error.failure === "match-missing" || error.failure === "file-changed")
                    ) {
                      const retryHint =
                        input.line !== undefined
                          ? `Re-read line ${input.line} with ec_ws_read before retrying.`
                          : "Re-read target lines with ec_ws_read and supply `line` or more context before retrying.";
                      const separator = error.message.includes("\n") ? "\n" : " ";
                      return invalidRequest(`${error.message}${separator}${retryHint}`);
                    }
                    return invalidRequest(error.message);
                  }),
                );
        if (result.changed) {
          const runState = yield* resolveWorkspaceRunState();
          const caller = yield* resolveWorkspaceCallerIdentity(runState);
          runState.recordRunProgress(caller.runKey, {
            runKey: caller.runKey,
            threadId: caller.threadId,
            sessionKey: caller.sessionKey,
          });
        }
        const formatted = formatReplaceResult({
          path: result.relativePath,
          line: result.line,
          endLine: result.endLine,
          removedLines: result.removedLines,
          addedLines: result.addedLines,
          before: result.before,
          after: result.after,
          contextBefore: result.contextBefore,
          contextAfter: result.contextAfter,
          changed: result.changed,
        });
        if (overlaps.length === 0) return formatted;
        const warnings = overlaps.map(({ reservation }) => {
          const ownerDisplay = reservation.ownerLabel
            ? `${reservation.ownerLabel} (${reservation.ownerThreadId})`
            : reservation.ownerThreadId;
          return `WARN reservation '${reservation.id}' (mode=warn) on ${result.relativePath}: owned by ${ownerDisplay}`;
        });
        return `${formatted}\n${warnings.join("\n")}`;
      }).pipe(Effect.scoped),
  ),
  ec_ws_recent: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_recent>) =>
      Effect.gen(function* () {
        const root = yield* resolveGitWorkspaceRoot(input.root);
        return yield* gitLogRecent(root, input.commits ?? 20);
      }),
  ),
  ec_diff: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_diff>) =>
      Effect.gen(function* () {
        const inlineCapBytes = (yield* resolveCallerInlineCapBytes()) ?? UNIVERSAL_INLINE_CAP_BYTES;
        const runState = yield* resolveWorkspaceRunState();
        const caller = yield* resolveWorkspaceCallerIdentity(runState);
        const cache = { runState, caller, force: input.force === true };
        if (input.receiptId !== undefined) {
          return yield* runSavedReceiptDiff(input.receiptId, input, inlineCapBytes, cache);
        }
        if (input.paths?.includes("")) {
          return yield* invalidRequest("Diff paths must not be empty.");
        }
        const root = yield* resolveGitWorkspaceRoot(input.root);
        return yield* runWorkspaceDiff({
          cache,
          rootAbsolute: root,
          paths: input.paths,
          baseRef: input.baseRef,
          baseSha: input.baseSha,
          staged: input.staged,
          statOnly: input.statOnly,
          cursor: input.cursor,
          maxLines: input.maxLines,
          inlineCapBytes,
        });
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorkspaceToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorkspaceToolkit, handlers);
