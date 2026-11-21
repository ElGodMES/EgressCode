// @effect-diagnostics nodeBuiltinImport:off - readdir with file types avoids an lstat per child
import * as NodeFS from "node:fs";

import { OrchestratorMcpFailure, type OrchestrationV2ThreadShell } from "@egresscode/contracts";
import { isAbsolutePath, normalizeProjectPathForComparison } from "@egresscode/shared/path";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import type { ThreadId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { Tool } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "../../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../../workspace/WorkspaceFileSystem.ts";
import { unavailable } from "../../threadAccess.ts";
import { type IgnoreFile, parseIgnoreFile } from "../../../workspace/IgnorePatterns.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  formatMapResult,
  formatReadBlock,
  formatRecentResult,
  formatReplaceResult,
  formatSearchResult,
  formatSymbolsResult,
  splitSourceLines,
  stripTrailingCr,
  type FormatMapNode,
  type FormatRecentEntry,
  type FormatSearchHit,
  type FormatSymbolHit,
  type SymbolRelationKind,
} from "./format.ts";
import { WorkspaceToolkit } from "./tools.ts";

const MAX_LINEAGE_DEPTH = 8;
const MAX_WALK_ENTRIES = 20_000;
const MAX_MAP_CACHE_ROOTS = 8;
const MAX_SEARCH_HITS = 50;
const MAX_MATCHES_PER_FILE = 1_000;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_READ_SLICES = 8;
const MAX_BATCH_READ_SOURCE_BYTES = MAX_READ_FILE_BYTES;
const MAX_BATCH_READ_OUTPUT_BYTES = 64 * 1024;
const MAX_CONTEXT_LINE_CHARS = 400;
const MAX_SYMBOL_HITS = 50;
const MAX_RECENT_FILES = 200;
const GIT_TIMEOUT_MS = 15_000;

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const ioFailure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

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
    if (
      layer.directory !== "" &&
      entryPath !== layer.directory &&
      !entryPath.startsWith(`${layer.directory}/`)
    ) {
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
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (name: string) =>
    fileSystem.readFileString(path.join(directory, name)).pipe(Effect.orElseSucceed(() => null));
  const ignore = yield* read(".ignore");
  const gitignore = yield* read(".gitignore");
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

/**
 * Directories first, then files, both alphabetical. Ignore rules apply to each
 * entry, and an ignored directory is never descended into (git semantics).
 * Symlinked directories are listed but not descended into.
 */
const walkWorkspace = Effect.fn("WorkspaceHandlers.walkWorkspace")(function* (
  rootAbsolute: string,
  scopeRelative: string,
) {
  const path = yield* Path.Path;
  const entries: WalkedEntry[] = [];
  let truncated = false;
  const deferVendorTrees = walkDefersVendorTrees(scopeRelative);
  const fairTopLevelSiblings = scopeRelative === "" && deferVendorTrees;
  const rootLayers: IgnoreLayer[] = [{ directory: "", ...(yield* readIgnoreLayers(rootAbsolute)) }];

  const walk: (
    absoluteDirectory: string,
    relativeDirectory: string,
    layers: ReadonlyArray<IgnoreLayer>,
    entryCeiling?: number,
  ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> = Effect.fn(
    "WorkspaceHandlers.walkWorkspace.dir",
  )(function* (absoluteDirectory, relativeDirectory, layers, entryCeiling = MAX_WALK_ENTRIES) {
    if (entries.length >= entryCeiling || entries.length >= MAX_WALK_ENTRIES || truncated) return;
    const children = yield* Effect.promise(() =>
      NodeFS.promises.readdir(absoluteDirectory, { withFileTypes: true }).catch(() => null),
    );
    if (children === null) return;
    const layer =
      relativeDirectory === ""
        ? layers[0]!
        : { directory: relativeDirectory, ...(yield* readIgnoreLayers(absoluteDirectory)) };
    const nextLayers = relativeDirectory === "" ? layers : [...layers, layer];
    const dirs: Array<{ name: string; relative: string; descend: boolean }> = [];
    const files: WalkedEntry[] = [];
    for (const child of children) {
      const relative = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name;
      if (child.isDirectory()) {
        if (SKIP_DIRECTORIES.has(child.name)) continue;
        if (decidePath(nextLayers, relative, true) === "ignored") continue;
        dirs.push({ name: child.name, relative, descend: true });
        continue;
      }
      const isSymlinkedDirectory =
        child.isSymbolicLink() &&
        (yield* Effect.promise(() =>
          NodeFS.promises.stat(path.join(absoluteDirectory, child.name)).then(
            (stats) => stats.isDirectory(),
            () => false,
          ),
        ));
      if (isSymlinkedDirectory) {
        if (decidePath(nextLayers, relative, true) === "ignored") continue;
        dirs.push({ name: child.name, relative, descend: false });
        continue;
      }
      if (decidePath(nextLayers, relative, false) === "ignored") continue;
      const size = yield* Effect.promise(() =>
        NodeFS.promises.stat(path.join(absoluteDirectory, child.name)).then(
          (stats) => stats.size,
          () => undefined,
        ),
      );
      files.push({ path: relative, kind: "file", ...(size === undefined ? {} : { size }) });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.path.localeCompare(b.path));
    for (const file of files) {
      if (entries.length >= entryCeiling || entries.length >= MAX_WALK_ENTRIES) {
        truncated = true;
        return;
      }
      entries.push(file);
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
    const dirsToVisit = [...activeDirs, ...deferredDirs];
    const siblingBudget =
      fairTopLevelSiblings && relativeDirectory === scopeRelative && activeDirs.length > 0
        ? Math.max(
            32,
            Math.floor(
              (Math.min(entryCeiling, MAX_WALK_ENTRIES) - entries.length) / activeDirs.length,
            ),
          )
        : null;
    let activeSiblingsVisited = 0;
    for (const directory of dirsToVisit) {
      if (entries.length >= entryCeiling || entries.length >= MAX_WALK_ENTRIES) {
        truncated = true;
        return;
      }
      entries.push({ path: directory.relative, kind: "directory" });
      if (!directory.descend) continue;
      let childCeiling = entryCeiling;
      if (siblingBudget !== null && activeDirs.includes(directory)) {
        activeSiblingsVisited += 1;
        const remainingActive = activeDirs.length - activeSiblingsVisited + 1;
        const remainingSlots = Math.min(entryCeiling, MAX_WALK_ENTRIES) - entries.length;
        childCeiling = Math.min(
          entryCeiling,
          entries.length +
            Math.max(siblingBudget, Math.floor(remainingSlots / Math.max(1, remainingActive))),
        );
      }
      yield* walk(
        path.join(absoluteDirectory, directory.name),
        directory.relative,
        nextLayers,
        childCeiling,
      );
    }
  });

  const scopeAbsolute = path.join(rootAbsolute, scopeRelative);
  // The walk loads ignore rules at the start directory and below. Ancestors
  // between the root and that directory, such as apps/.gitignore for apps/web,
  // have to be stacked first or a scoped map disagrees with the root map.
  const startLayers = [...rootLayers];
  if (scopeRelative !== "") {
    const ancestors = scopeRelative.split("/").slice(0, -1);
    let prefix = "";
    for (const segment of ancestors) {
      prefix = prefix.length === 0 ? segment : `${prefix}/${segment}`;
      startLayers.push({
        directory: prefix,
        ...(yield* readIgnoreLayers(path.join(rootAbsolute, prefix))),
      });
    }
  }
  yield* walk(scopeAbsolute, scopeRelative, startLayers);
  return { entries, truncated };
});

/**
 * The directory the calling thread works in. Walks the lineage toward the root
 * thread the way ec_scratchpad does, but stops at the first shell that binds a
 * workspace: a delegate in its own worktree is confined to it, while one sharing
 * the parent's checkout resolves the same root its parent does.
 */
const resolveCallerWorkspaceRoot = Effect.fn("WorkspaceHandlers.resolveCallerWorkspaceRoot")(
  function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "Workspace tools");
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;

    const initialShell = yield* threads
      .getThreadShell(threadScope.thread.threadId)
      .pipe(Effect.mapError(unavailable));
    if (initialShell === null || initialShell.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The calling thread was not found.",
      });
    }
    let shell: OrchestrationV2ThreadShell = initialShell;

    for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
      if (shell.worktreePath !== null) return shell.worktreePath;
      const records = yield* threads
        .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["runs"])
        .pipe(Effect.orElseSucceed(() => null));
      if (records !== null) {
        let bound: { ordinal: number; root: string | null } | null = null;
        for (const run of records.runs) {
          const prep = run.workspacePreparation;
          if (prep === undefined || prep.type !== "root") continue;
          if (bound === null || run.ordinal < bound.ordinal) {
            const root = prep.root?.trim();
            bound = {
              ordinal: run.ordinal,
              root: root !== undefined && root.length > 0 && isAbsolutePath(root) ? root : null,
            };
          }
        }
        if (bound !== null) {
          if (bound.root !== null) return bound.root;
          break;
        }
      }
      const parentId: ThreadId | null =
        shell.lineage.relationshipToParent === "subagent"
          ? shell.lineage.parentThreadId
          : (shell.delegatedFrom?.threadId ?? null);
      if (parentId === null) break;
      const parentShell: OrchestrationV2ThreadShell | null = yield* threads
        .getThreadShell(parentId)
        .pipe(Effect.orElseSucceed(() => null));
      if (parentShell === null || parentShell.deletedAt !== null) break;
      shell = parentShell;
    }

    const project = yield* projects
      .getById(shell.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project) || project.value.workspaceRoot.trim().length === 0) {
      return yield* invalidRequest("The calling thread does not have a resolved workspace root.");
    }
    return project.value.workspaceRoot;
  },
);

const resolveSettingsShell = Effect.fn("WorkspaceHandlers.resolveSettingsShell")(function* (
  initialShell: OrchestrationV2ThreadShell,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let shell = initialShell;
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    const parentId: ThreadId | null =
      shell.lineage.relationshipToParent === "subagent"
        ? shell.lineage.parentThreadId
        : (shell.delegatedFrom?.threadId ?? null);
    if (parentId === null) break;
    const parent = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
    if (parent === null || parent.deletedAt !== null) break;
    shell = parent;
  }
  return shell;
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

interface WorkspaceRootsContext {
  readonly defaultRoot: string;
  readonly allowedRoots: ReadonlyArray<string>;
}

const resolveWorkspaceRootsContext = Effect.fn("WorkspaceHandlers.resolveWorkspaceRootsContext")(
  function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "Workspace tools");
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;

    const initialShell = yield* threads
      .getThreadShell(threadScope.thread.threadId)
      .pipe(Effect.mapError(unavailable));
    if (initialShell === null || initialShell.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The calling thread was not found.",
      });
    }

    const defaultRoot = yield* resolveCallerWorkspaceRoot();
    const settingsShell = yield* resolveSettingsShell(initialShell);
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

    const seen = new Set<string>();
    const allowedRoots: string[] = [];
    const addRoot = (candidate: string) => {
      const trimmed = candidate.trim();
      if (trimmed.length === 0) return;
      const key = normalizeProjectPathForComparison(trimmed);
      if (seen.has(key)) return;
      seen.add(key);
      allowedRoots.push(trimmed);
    };

    addRoot(defaultRoot);
    addRoot(project.value.workspaceRoot);
    for (const root of additionalWorkspaceRoots) {
      if (!isAbsolutePath(root)) continue;
      addRoot(root);
    }

    return { defaultRoot, allowedRoots } satisfies WorkspaceRootsContext;
  },
);

export const resolveSelectedWorkspaceRoot = Effect.fn(
  "WorkspaceHandlers.resolveSelectedWorkspaceRoot",
)(function* (root: string | undefined) {
  const context = yield* resolveWorkspaceRootsContext();
  if (root === undefined) return context.defaultRoot;
  const trimmed = root.trim();
  if (trimmed.length === 0) return context.defaultRoot;
  if (!isAbsolutePath(trimmed)) {
    return yield* invalidRequest(
      `Workspace root '${root}' must be an absolute path. Allowed roots: ${context.allowedRoots.join(", ")}.`,
    );
  }
  const wanted = normalizeProjectPathForComparison(trimmed);
  const selected = context.allowedRoots.find(
    (candidate) => normalizeProjectPathForComparison(candidate) === wanted,
  );
  if (selected === undefined) {
    return yield* invalidRequest(
      `Workspace root '${root}' is not allowed. Allowed roots: ${context.allowedRoots.join(", ")}.`,
    );
  }
  return selected;
});

/** Every path a tool touches must resolve inside the real workspace root. */
export const resolveInsideWorkspace = Effect.fn("WorkspaceHandlers.resolveInsideWorkspace")(
  function* (rootAbsolute: string, inputPath: string | undefined) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const realRoot = yield* fileSystem
      .realPath(rootAbsolute)
      .pipe(Effect.orElseSucceed(() => rootAbsolute));
    const resolved =
      inputPath === undefined || inputPath === "" || inputPath === "."
        ? realRoot
        : path.resolve(realRoot, inputPath);
    const realTarget = yield* fileSystem
      .realPath(resolved)
      .pipe(Effect.orElseSucceed(() => resolved));
    const relative = path.relative(realRoot, realTarget);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return yield* invalidRequest(`Path '${inputPath ?? "."}' escapes the workspace.`);
    }
    return { root: realRoot, target: realTarget, relative: relative.split(path.sep).join("/") };
  },
);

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
  const source = expandGlobBraces(glob)
    .map((alternative) => {
      let out = "";
      for (let index = 0; index < alternative.length; index += 1) {
        const char = alternative[index]!;
        if (char === "*" && alternative[index + 1] === "*") {
          out += ".*";
          index += 1;
          if (alternative[index + 1] === "/") index += 1;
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
      return out;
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

const searchWorkspaceByWalk = Effect.fn("WorkspaceHandlers.searchWorkspaceByWalk")(
  function* (input: {
    readonly context_lines: number;
    readonly scope: { readonly root: string; readonly relative: string; readonly target: string };
    readonly matcher: RegExp;
    readonly glob?: string | undefined;
    readonly hitCap: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const walked = yield* walkWorkspace(input.scope.root, input.scope.relative);
    const candidates = walked.entries.filter((entry) => entry.kind === "file");
    const hits: Array<FormatSearchHit> = [];
    let totalHits = 0;
    let hitsTruncated = false;
    let skippedOversized = false;
    for (const candidate of candidates) {
      if (!fileMatchesGlob(candidate.path, input.glob)) continue;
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
      const found = searchFileLines(splitSourceLines(text), input.matcher, input.context_lines);
      totalHits += found.total;
      for (const hit of found.hits) {
        if (hits.length >= input.hitCap) {
          hitsTruncated = true;
          continue;
        }
        hits.push({ file: candidate.path, language: languageOf(candidate.path), ...hit });
      }
      if (found.total > found.hits.length && hits.length >= input.hitCap) {
        hitsTruncated = true;
      }
    }
    return {
      totalHits,
      truncated: hitsTruncated || totalHits > hits.length,
      countComplete: !walked.truncated && !skippedOversized,
      hits,
    };
  },
);

const attachSearchContextLines = Effect.fn("WorkspaceHandlers.attachSearchContextLines")(function* (
  hits: Array<LineHit & { file: string; language: string }>,
  input: {
    readonly context_lines: number;
    readonly root: string;
  },
) {
  if (input.context_lines === 0 || hits.length === 0) return hits;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const byFile = new Map<string, Array<LineHit & { file: string; language: string }>>();
  for (const hit of hits) {
    const group = byFile.get(hit.file);
    if (group === undefined) byFile.set(hit.file, [hit]);
    else group.push(hit);
  }
  for (const [file, fileHits] of byFile) {
    const target = path.join(input.root, file);
    const info = yield* fileSystem.stat(target).pipe(Effect.orElseSucceed(() => null));
    if (info === null || Number(info.size) > MAX_READ_FILE_BYTES) continue;
    const text = yield* fileSystem.readFileString(target).pipe(Effect.orElseSucceed(() => null));
    if (text === null) continue;
    const lines = splitSourceLines(text);
    for (const hit of fileHits) {
      const index = hit.line - 1;
      hit.before = lines.slice(Math.max(0, index - input.context_lines), index).map(cutLine);
      hit.after = lines.slice(index + 1, index + 1 + input.context_lines).map(cutLine);
    }
  }
  return hits;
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
  hitCap: number,
): {
  hits: Array<LineHit & { file: string; language: string }>;
  scopedMatchCount: number;
} => {
  const scoped = matches
    .map((match) => ({
      ...match,
      path: workspaceRelativeIndexedPath(match.path, indexedUnderRelative),
    }))
    .filter(
      (match) => fileInSearchScope(match.path, scopeRelative) && fileMatchesGlob(match.path, glob),
    );
  const hits: Array<LineHit & { file: string; language: string }> = [];
  for (const match of scoped) {
    if (hits.length >= hitCap) break;
    const range = match.matchRanges[0];
    const column = (range?.start ?? 0) + 1;
    const hit: LineHit & { file: string; language: string } = {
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

const searchWorkspace = Effect.fn("WorkspaceHandlers.searchWorkspace")(function* (input: {
  readonly query?: string | undefined;
  readonly pattern?: string | undefined;
  readonly glob?: string | undefined;
  readonly limit?: number | undefined;
  readonly root?: string | undefined;
  readonly path?: string | undefined;
  readonly literal?: boolean | undefined;
  readonly case_sensitive?: boolean | undefined;
  readonly caseSensitive?: boolean | undefined;
  readonly context_lines?: number | undefined;
  readonly contextLines?: number | undefined;
}) {
  const query = input.query ?? input.pattern;
  if (query === undefined) {
    return yield* invalidRequest("Pass `query` or `pattern`.");
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const matcher = compileQuery({ ...input, query });
  if (matcher === null) {
    return yield* invalidRequest(`Invalid regular expression '${query}'.`);
  }
  const hitCap = Math.min(MAX_SEARCH_HITS, input.limit ?? MAX_SEARCH_HITS);
  const contextLines = input.context_lines ?? input.contextLines ?? 0;
  const root = yield* resolveSelectedWorkspaceRoot(input.root);
  const scope = yield* resolveInsideWorkspace(root, input.path);
  const scopeInfo = yield* fileSystem.stat(scope.target).pipe(Effect.orElseSucceed(() => null));
  if (scopeInfo === null) {
    return yield* invalidRequest(`Path '${input.path ?? "."}' does not exist in the workspace.`);
  }

  if (scopeInfo.type === "File") {
    if (
      !fileMatchesGlob(scope.relative, input.glob) ||
      !(yield* isSingleFileEligibleForSearch(scope.root, scope.relative))
    ) {
      return formatSearchResult({
        totalHits: 0,
        truncated: false,
        countComplete: true,
        hits: [],
      });
    }

    const language = languageOf(scope.relative);
    let oversized = Number(scopeInfo.size) > MAX_SEARCH_FILE_BYTES;
    if (!oversized) {
      const bytes = yield* fileSystem.readFile(scope.target).pipe(Effect.orElseSucceed(() => null));
      if (bytes === null) {
        return formatSearchResult({
          totalHits: 0,
          truncated: false,
          countComplete: false,
          hits: [],
        });
      }
      if (bytes.byteLength > MAX_SEARCH_FILE_BYTES) {
        oversized = true;
      } else {
        if (isBinaryBytes(bytes)) {
          return formatSearchResult({
            totalHits: 0,
            truncated: false,
            countComplete: false,
            hits: [],
          });
        }
        const text = Buffer.from(bytes).toString("utf8");
        const found = searchFileLines(splitSourceLines(text), matcher, contextLines);
        const shownHits: FormatSearchHit[] = found.hits.slice(0, hitCap).map((hit) => ({
          file: scope.relative,
          language,
          ...hit,
        }));
        return formatSearchResult({
          totalHits: found.total,
          truncated: found.total > hitCap,
          countComplete: true,
          hits: shownHits,
        });
      }
    }

    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const indexed = yield* workspaceEntries
      .searchContents({
        cwd: scope.root,
        query,
        limit: INDEXED_CONTENT_SEARCH_LIMIT,
        caseSensitive: smartCaseSensitive({ ...input, query }),
        wholeWord: false,
        useRegex: input.literal !== true,
      })
      .pipe(Effect.option);
    if (Option.isSome(indexed)) {
      const mapped = mapIndexedContentMatches(
        indexed.value.matches,
        scope.relative,
        "",
        contextLines,
        input.glob,
        hitCap,
      );
      const hits = yield* attachSearchContextLines(mapped.hits, {
        context_lines: contextLines,
        root: scope.root,
      });
      return formatSearchResult({
        totalHits: mapped.scopedMatchCount,
        truncated: mapped.scopedMatchCount > hitCap,
        countComplete: !indexed.value.truncated,
        hits,
      });
    }
    return formatSearchResult({
      totalHits: 0,
      truncated: false,
      countComplete: false,
      hits: [],
    });
  }

  const indexedUnderRelative = scope.relative;
  const indexedSearchRoot = scope.relative === "" ? scope.root : scope.target;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const indexed = yield* workspaceEntries
    .searchContents({
      cwd: indexedSearchRoot,
      query,
      limit: INDEXED_CONTENT_SEARCH_LIMIT,
      caseSensitive: smartCaseSensitive({ ...input, query }),
      wholeWord: false,
      useRegex: input.literal !== true,
    })
    .pipe(Effect.option);
  if (Option.isSome(indexed)) {
    const mapped = mapIndexedContentMatches(
      indexed.value.matches,
      scope.relative,
      indexedUnderRelative,
      contextLines,
      input.glob,
      hitCap,
    );
    const indexTruncated = indexed.value.truncated;
    // A truncated index can be only out-of-scope hits. A requested path still walks.
    const needsScopedFallback = mapped.scopedMatchCount === 0 && scope.relative !== "";
    if (!needsScopedFallback) {
      const hits = yield* attachSearchContextLines(mapped.hits, {
        context_lines: contextLines,
        root: scope.root,
      });
      return formatSearchResult({
        totalHits: mapped.scopedMatchCount,
        truncated: mapped.scopedMatchCount > hitCap,
        countComplete: !indexTruncated,
        hits,
      });
    }
  }
  const walked = yield* searchWorkspaceByWalk({
    context_lines: contextLines,
    scope,
    matcher,
    glob: input.glob,
    hitCap,
  });
  return formatSearchResult(walked);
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
  const chars = source.split("");
  const length = chars.length;
  let index = 0;
  const blank = (from: number, to: number) => {
    for (let i = from; i < to && i < length; i += 1) {
      if (chars[i] !== "\n") chars[i] = " ";
    }
  };
  while (index < length) {
    const char = chars[index]!;
    const next = chars[index + 1];
    if (char === "/" && next === "/") {
      let end = index;
      while (end < length && chars[end] !== "\n") end += 1;
      blank(index, end);
      index = end;
      continue;
    }
    if (char === "/" && next === "*") {
      let depth = 1;
      let end = index + 2;
      while (end < length && depth > 0) {
        if (chars[end] === "/" && chars[end + 1] === "*") {
          depth += 1;
          end += 2;
        } else if (chars[end] === "*" && chars[end + 1] === "/") {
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
    if (char === '"' || char === "'") {
      // Rust lifetimes ('a, 'static) are not char literals: a quote whose closing
      // mate is not exactly one character (or one escape) away stays code.
      if (
        language === "rust" &&
        char === "'" &&
        !(
          (chars[index + 1] !== "\\" && chars[index + 2] === "'") ||
          (chars[index + 1] === "\\" &&
            /^'\\(?:x[0-9a-fA-F]{2}|u\{[^}]*\}|.)'/.test(source.slice(index, index + 10)))
        )
      ) {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < length) {
        if (chars[end] === "\\") {
          end += 2;
          continue;
        }
        if (chars[end] === char || chars[end] === "\n") break;
        end += 1;
      }
      const closed = chars[end] === char;
      blank(index + 1, end);
      index = closed ? end + 1 : end;
      continue;
    }
    if (language === "typescript" && char === "`") {
      let end = index + 1;
      while (end < length) {
        if (chars[end] === "\\") {
          end += 2;
          continue;
        }
        if (chars[end] === "`") break;
        end += 1;
      }
      const closed = chars[end] === "`";
      blank(index + 1, end);
      index = closed ? end + 1 : end;
      continue;
    }
    if (language === "rust" && (char === "r" || char === "b") && /[#"]/.test(next ?? "")) {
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
  return chars.join("");
};

interface SymbolScanHit {
  readonly line: number;
  readonly column: number;
  readonly kind: "definition" | "reference";
  readonly relationKind?: SymbolRelationKind | undefined;
  readonly sourceModule?: string | undefined;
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

const symbolNameMatches = (query: string | undefined, candidate: string): boolean =>
  query === undefined || rankSymbolNameMatch(query, candidate) !== null;

const IMPORT_FROM = /\bfrom\s+['"]([^'"]+)['"]/;
const IMPORT_BINDING = /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"][^'"]+['"]/;
const REEXPORT = /\bexport\s+(?:(\*(?:\s+as\s+(\w+))?)|(\{[^}]*\}))\s+from\s+['"]([^'"]+)['"]/;
const NAMED_IMPORT_SPEC = /(?:^|,)\s*(?:type\s+)?(?:(\w+)\s+as\s+(\w+)|(\w+))/g;

const parseNamedImportBindings = (
  specs: string,
): Array<{ name: string; columnInSpecs: number }> => {
  const bindings: Array<{ name: string; columnInSpecs: number }> = [];
  NAMED_IMPORT_SPEC.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAMED_IMPORT_SPEC.exec(specs)) !== null) {
    const alias = match[2];
    const plain = match[3];
    const name = alias ?? plain ?? match[1];
    if (name === undefined || name === "type") continue;
    bindings.push({ name, columnInSpecs: match.index + match[0].indexOf(name) });
  }
  return bindings;
};

const scanTypeScriptModuleRelationships = (
  code: string,
  sourceLine: string,
  lineIndex: number,
  wantedName: string | undefined,
  hits: SymbolScanHit[],
  matchedNames: Set<string>,
): void => {
  const reexport = REEXPORT.exec(code);
  if (reexport !== null) {
    const sourceModule = REEXPORT.exec(sourceLine)?.[4] ?? reexport[4]!;
    const starAlias = reexport[2];
    const namedBlock = reexport[3];
    const exportKeyword = code.indexOf("export");
    if (starAlias !== undefined) {
      const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, starAlias);
      if (wantedName === undefined || rank !== null) {
        matchedNames.add(starAlias);
        hits.push({
          line: lineIndex + 1,
          column: code.indexOf(starAlias, exportKeyword) + 1,
          kind: "definition",
          relationKind: "reexport",
          sourceModule,
          ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
          name: starAlias,
          context: cutLine(sourceLine),
        });
      }
    }
    if (namedBlock !== undefined) {
      const inner = namedBlock.slice(1, -1);
      const importKeyword = code.indexOf("export");
      const braceOffset = code.indexOf("{", importKeyword);
      for (const binding of parseNamedImportBindings(inner)) {
        const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, binding.name);
        if (wantedName !== undefined && rank === null) continue;
        matchedNames.add(binding.name);
        hits.push({
          line: lineIndex + 1,
          column: braceOffset + 1 + binding.columnInSpecs,
          kind: "definition",
          relationKind: "reexport",
          sourceModule,
          ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
          name: binding.name,
          context: cutLine(sourceLine),
        });
      }
    }
    if (
      reexport[1] !== undefined &&
      starAlias === undefined &&
      namedBlock === undefined &&
      wantedName === undefined
    ) {
      hits.push({
        line: lineIndex + 1,
        column: exportKeyword + 1,
        kind: "definition",
        relationKind: "reexport",
        sourceModule,
        name: "*",
        context: cutLine(sourceLine),
      });
    }
    return;
  }

  const importMatch = IMPORT_BINDING.exec(code);
  if (importMatch !== null && IMPORT_FROM.test(code)) {
    const fromMatch = IMPORT_FROM.exec(sourceLine) ?? IMPORT_FROM.exec(code)!;
    const sourceModule = fromMatch[1]!;
    const clause = importMatch[1]!.trim();
    const importKeyword = code.indexOf("import");
    if (clause.startsWith("*")) {
      const asMatch = /\*\s+as\s+(\w+)/.exec(clause);
      const name = asMatch?.[1];
      if (name !== undefined) {
        const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, name);
        if (wantedName === undefined || rank !== null) {
          matchedNames.add(name);
          hits.push({
            line: lineIndex + 1,
            column: code.indexOf(name, importKeyword) + 1,
            kind: "definition",
            relationKind: "import",
            sourceModule,
            ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
            name,
            context: cutLine(sourceLine),
          });
        }
      }
      return;
    }
    const defaultName = /^\w+/.exec(clause)?.[0];
    const braceStart = clause.indexOf("{");
    if (defaultName !== undefined && !clause.startsWith("{")) {
      const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, defaultName);
      if (wantedName === undefined || rank !== null) {
        matchedNames.add(defaultName);
        hits.push({
          line: lineIndex + 1,
          column: importKeyword + code.slice(importKeyword).indexOf(defaultName) + 1,
          kind: "definition",
          relationKind: "import",
          sourceModule,
          ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
          name: defaultName,
          context: cutLine(sourceLine),
        });
      }
    }
    if (braceStart !== -1) {
      const close = clause.indexOf("}", braceStart);
      const inner =
        close === -1 ? clause.slice(braceStart + 1) : clause.slice(braceStart + 1, close);
      const lineBrace = code.indexOf("{", importKeyword);
      for (const binding of parseNamedImportBindings(inner)) {
        const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, binding.name);
        if (wantedName !== undefined && rank === null) continue;
        matchedNames.add(binding.name);
        hits.push({
          line: lineIndex + 1,
          column: lineBrace + 1 + binding.columnInSpecs,
          kind: "definition",
          relationKind: "import",
          sourceModule,
          ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
          name: binding.name,
          context: cutLine(sourceLine),
        });
      }
    }
    return;
  }

  const exportList = /\bexport\s+\{([^}]*)\}(?!\s+from)/.exec(code);
  if (exportList !== null) {
    const braceOffset = code.indexOf("{");
    for (const binding of parseNamedImportBindings(exportList[1]!)) {
      const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, binding.name);
      if (wantedName !== undefined && rank === null) continue;
      matchedNames.add(binding.name);
      hits.push({
        line: lineIndex + 1,
        column: braceOffset + 1 + binding.columnInSpecs,
        kind: "definition",
        relationKind: "export",
        ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
        name: binding.name,
        context: cutLine(sourceLine),
      });
    }
  }
};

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
  wantedName: string | undefined,
): SymbolScanHit[] => {
  const hits: SymbolScanHit[] = [];
  const definitions: Array<Set<string>> = codeLines.map(() => new Set());
  for (let index = 0; index < codeLines.length; index += 1) {
    const code = codeLines[index]!;
    for (const pattern of RUST_DECLS) {
      const match = pattern.exec(code);
      const name = match?.[1];
      if (name === undefined) continue;
      definitions[index]!.add(name);
      if (!symbolNameMatches(wantedName, name)) continue;
      const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, name);
      hits.push({
        line: index + 1,
        column: match!.index + 1,
        kind: "definition",
        relationKind: "declaration",
        ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
        name,
        context: cutLine(sourceLines[index]!),
      });
    }
  }
  if (wantedName !== undefined) {
    const matchedNames = new Set(
      hits.filter((hit) => hit.kind === "definition").map((hit) => hit.name),
    );
    for (const name of matchedNames) {
      hits.push(...collectReferences(codeLines, sourceLines, name, definitions));
    }
    if (matchedNames.size === 0) {
      hits.push(...collectReferences(codeLines, sourceLines, wantedName, definitions));
    }
  }
  return hits;
};

const scanTypeScriptFile = (
  codeLines: ReadonlyArray<string>,
  sourceLines: ReadonlyArray<string>,
  wantedName: string | undefined,
): SymbolScanHit[] => {
  const hits: SymbolScanHit[] = [];
  const definitions: Array<Set<string>> = codeLines.map(() => new Set());
  const matchedNames = new Set<string>();
  const scopeStack: string[] = [];
  let pendingTypeScope = false;
  for (let index = 0; index < codeLines.length; index += 1) {
    const code = codeLines[index]!;
    const sourceLine = sourceLines[index]!;
    scanTypeScriptModuleRelationships(code, sourceLine, index, wantedName, hits, matchedNames);
    if (TS_CLASS_START.test(code)) pendingTypeScope = true;
    const isExport = /\bexport\b/.test(code) && !/\bfrom\s+['"]/.test(code);
    for (const pattern of TS_DECLS) {
      const match = pattern.exec(code);
      const name = match?.[1];
      if (name === undefined) continue;
      definitions[index]!.add(name);
      if (!symbolNameMatches(wantedName, name)) continue;
      const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, name);
      matchedNames.add(name);
      hits.push({
        line: index + 1,
        column: match!.index + 1,
        kind: "definition",
        relationKind: isExport ? "export" : "declaration",
        ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
        name,
        context: cutLine(sourceLine),
      });
    }
    if (scopeStack.at(-1) === "type") {
      const member = TS_MEMBER.exec(code);
      const name = member?.[1];
      if (name !== undefined && !KEYWORDS_TS.has(name)) {
        definitions[index]!.add(name);
        if (!symbolNameMatches(wantedName, name)) continue;
        const rank = wantedName === undefined ? 0 : rankSymbolNameMatch(wantedName, name);
        matchedNames.add(name);
        hits.push({
          line: index + 1,
          column: member!.index + member![0].indexOf(name) + 1,
          kind: "definition",
          relationKind: isExport ? "export" : "declaration",
          ...(rank === null || rank === undefined ? {} : { matchRank: rank }),
          name,
          context: cutLine(sourceLine),
        });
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
  if (wantedName !== undefined) {
    for (const name of matchedNames) {
      hits.push(...collectReferences(codeLines, sourceLines, name, definitions));
    }
    if (matchedNames.size === 0) {
      hits.push(...collectReferences(codeLines, sourceLines, wantedName, definitions));
    }
  }
  return hits;
};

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
}

const hasAnyReadRangeParam = (input: ReadRangeInput): boolean =>
  input.start_line !== undefined ||
  input.startLine !== undefined ||
  input.StartLine !== undefined ||
  input.end_line !== undefined ||
  input.endLine !== undefined ||
  input.EndLine !== undefined ||
  input.max_lines !== undefined ||
  input.maxLines !== undefined ||
  input.MaxLines !== undefined;

const normalizeReadRange = (input: ReadRangeInput, totalLines: number) => {
  const startLine = input.start_line ?? input.startLine ?? input.StartLine ?? 1;
  const endLine = input.end_line ?? input.endLine ?? input.EndLine;
  const explicitMaxLines = input.max_lines ?? input.maxLines ?? input.MaxLines;
  const maxLines =
    explicitMaxLines ??
    (endLine !== undefined ? Math.min(Math.max(1, endLine - startLine + 1), 500) : 200);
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
    .pipe(Effect.orElseSucceed(() => undefined));
  if (result === undefined) {
    return formatRecentResult({
      entries: [],
      observedTotal: 0,
      truncated: false,
      exactTotal: true,
    });
  }
  if (result.exitCode !== 0) {
    return formatRecentResult({
      entries: [],
      observedTotal: 0,
      truncated: false,
      exactTotal: true,
      notGitRepository: /not a git repository/i.test(result.stderr),
    });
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

const handlers = {
  ec_ws_map: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_map>) =>
      Effect.gen(function* () {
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
        // A root walk fair-shares its budget and stops before later directories.
        // A requested path walks that directory on its own budget.
        const walked =
          scope.relative === ""
            ? yield* cachedWalk(scope.root, input.refresh)
            : yield* walkWorkspace(scope.root, scope.relative);
        const depth = input.depth ?? 4;
        const { tree, fileCount, dirCount } = buildTree(walked.entries, scope.relative, depth);
        const includeRoots =
          (input.path === undefined || input.path === "") &&
          input.root === undefined &&
          rootsContext.allowedRoots.length > 1;
        return formatMapResult({
          headerPath: scope.relative === "" ? scope.root : scope.relative,
          fileCount,
          dirCount,
          depth,
          truncated: walked.truncated,
          tree,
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
        });
      }),
  ),
  ec_ws_search: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_search>) => searchWorkspace(input),
  ),
  ec_ws_symbols: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_symbols>) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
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
        if (kind === "reference" && input.name === undefined) {
          return yield* invalidRequest("Pass 'name' to find references.");
        }
        let corpusTruncated = false;
        const candidates =
          scopeInfo.type === "File"
            ? [{ path: scope.relative, kind: "file" as const, size: Number(scopeInfo.size) }]
            : yield* walkWorkspace(scope.root, scope.relative).pipe(
                Effect.map((walked) => {
                  corpusTruncated = walked.truncated;
                  return walked.entries.filter((entry) => entry.kind === "file");
                }),
              );
        const collected: Array<
          FormatSymbolHit & {
            readonly column: number;
            readonly matchRank?: number | undefined;
          }
        > = [];
        const perFileTotals = new Map<string, number>();
        let totalObserved = 0;
        let analyzedSymbols = false;
        let searchedOther = false;
        let skippedOversized = false;
        for (const candidate of candidates) {
          const language = languageOf(candidate.path);
          const isSymbolLanguage = SYMBOL_LANGUAGES.has(language);
          if (!isSymbolLanguage && input.name === undefined) continue;
          const size = candidate.size ?? 0;
          if (size > MAX_SEARCH_FILE_BYTES) {
            skippedOversized = true;
            continue;
          }
          const text = yield* fileSystem
            .readFileString(path.join(scope.root, candidate.path))
            .pipe(Effect.orElseSucceed(() => null));
          if (text === null || isBinaryText(text)) continue;
          const sourceLines = splitSourceLines(text);
          if (isSymbolLanguage) {
            analyzedSymbols = true;
            const scanLanguage = language === "rust" ? "rust" : "typescript";
            const codeLines = stripNonCode(scanLanguage, sourceLines.join("\n")).split("\n");
            const scanned =
              scanLanguage === "rust"
                ? scanRustFile(codeLines, sourceLines, input.name)
                : scanTypeScriptFile(codeLines, sourceLines, input.name);
            let fileCount = 0;
            for (const hit of scanned) {
              if (kind !== "all" && hit.kind !== kind) continue;
              fileCount += 1;
              collected.push({
                file: candidate.path,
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
            if (fileCount > 0) {
              perFileTotals.set(
                candidate.path,
                (perFileTotals.get(candidate.path) ?? 0) + fileCount,
              );
              totalObserved += fileCount;
            }
          } else {
            searchedOther = true;
            const matcher = new RegExp(`\\b${escapeRegExp(input.name!)}\\b`, "g");
            const found = searchFileLines(sourceLines, matcher, 0);
            for (const hit of found.hits) {
              collected.push({
                file: candidate.path,
                line: hit.line,
                column: hit.column,
                context: hit.context,
                kind: "match",
                name: input.name,
              });
            }
            if (found.total > 0) {
              perFileTotals.set(
                candidate.path,
                (perFileTotals.get(candidate.path) ?? 0) + found.total,
              );
              totalObserved += found.total;
            }
          }
        }
        if (!analyzedSymbols && !searchedOther) {
          return yield* invalidRequest(
            "No Rust or TypeScript files in scope to analyze; pass 'name' to search other languages.",
          );
        }
        if (input.name !== undefined) {
          collected.sort(
            (left, right) =>
              (left.matchRank ?? 99) - (right.matchRank ?? 99) ||
              left.file.localeCompare(right.file) ||
              left.line - right.line ||
              left.column - right.column,
          );
        }
        const hits = collected.slice(0, MAX_SYMBOL_HITS);
        return formatSymbolsResult({
          hits,
          perFileTotals,
          totalObserved,
          countComplete: !corpusTruncated && !skippedOversized,
        });
      }),
  ),
  ec_ws_read: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_read>) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        const hasPath = input.path !== undefined;
        const hasRange = hasAnyReadRangeParam(input);
        const hasReads = input.reads !== undefined;

        if (hasReads && (hasPath || hasRange)) {
          return yield* invalidRequest(
            "Pass either top-level `path` (with optional line range) or `reads`, not both.",
          );
        }
        if (!hasReads && !hasPath) {
          return yield* invalidRequest("Pass `path` or a non-empty `reads` array.");
        }

        if (!hasReads) {
          const singlePath = input.path!;
          const scope = yield* resolveInsideWorkspace(root, singlePath);
          const info = yield* fileSystem.stat(scope.target).pipe(Effect.orElseSucceed(() => null));
          if (info === null || info.type !== "File") {
            return yield* invalidRequest(`Path '${singlePath}' is not a file in the workspace.`);
          }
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
          const lines = splitSourceLines(Buffer.from(bytes).toString("utf8"));
          const range = normalizeReadRange(input, lines.length);
          return formatReadBlock({
            path: scope.relative,
            language: languageOf(scope.relative),
            sizeBytes: bytes.byteLength,
            startLine: range.startLine,
            endLine: range.endLine,
            totalLines: lines.length,
            truncated: range.truncated,
            lines: lines.slice(range.startIndex, range.endIndex),
          });
        }

        const slices = input.reads;
        if (slices.length === 0) {
          return yield* invalidRequest("`reads` must contain between 1 and 8 slices.");
        }
        if (slices.length > MAX_BATCH_READ_SLICES) {
          return yield* invalidRequest(
            `\`reads\` accepts at most ${MAX_BATCH_READ_SLICES} slices (got ${slices.length}). Split into smaller batches.`,
          );
        }

        const loadedFiles = new Map<
          string,
          { readonly sizeBytes: number; readonly lines: ReadonlyArray<string> }
        >();
        let aggregateSourceBytes = 0;
        let aggregateOutputBytes = 0;
        const blocks: string[] = [];

        for (let index = 0; index < slices.length; index += 1) {
          const slice = slices[index]!;
          const sliceLabel = `reads[${index}] ('${slice.path}')`;
          const scope = yield* resolveInsideWorkspace(root, slice.path).pipe(
            Effect.mapError((error) => invalidRequest(`${sliceLabel}: ${error.message}`)),
          );
          const fileKey = normalizeProjectPathForComparison(scope.target);
          let loaded = loadedFiles.get(fileKey);
          if (loaded === undefined) {
            const info = yield* fileSystem
              .stat(scope.target)
              .pipe(Effect.orElseSucceed(() => null));
            if (info === null || info.type !== "File") {
              return yield* invalidRequest(
                `${sliceLabel}: Path '${slice.path}' is not a file in the workspace.`,
              );
            }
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
                Effect.mapError(() => ioFailure(`${sliceLabel}: Failed to read '${slice.path}'.`)),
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
            loaded = {
              sizeBytes: bytes.byteLength,
              lines: splitSourceLines(Buffer.from(bytes).toString("utf8")),
            };
            loadedFiles.set(fileKey, loaded);
          }

          const range = normalizeReadRange(slice, loaded.lines.length);
          const block = formatReadBlock({
            path: scope.relative,
            language: languageOf(scope.relative),
            sizeBytes: loaded.sizeBytes,
            startLine: range.startLine,
            endLine: range.endLine,
            totalLines: loaded.lines.length,
            truncated: range.truncated,
            lines: loaded.lines.slice(range.startIndex, range.endIndex),
          });
          const addedBytes = Buffer.byteLength(block, "utf8") + (blocks.length > 0 ? 2 : 0);
          if (aggregateOutputBytes + addedBytes > MAX_BATCH_READ_OUTPUT_BYTES) {
            return yield* invalidRequest(
              `${sliceLabel}: batch output exceeds the ${MAX_BATCH_READ_OUTPUT_BYTES}-byte limit (${aggregateOutputBytes + addedBytes} bytes). Narrow line ranges (start_line/end_line/max_lines) or split into smaller batches.`,
            );
          }
          aggregateOutputBytes += addedBytes;
          blocks.push(block);
        }

        return blocks.join("\n\n");
      }),
  ),
  ec_ws_replace: McpToolAccess.actsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_replace>) =>
      Effect.gen(function* () {
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const result = yield* files
          .replaceText({
            cwd: root,
            relativePath: input.path,
            line: input.line,
            oldText: input.old,
            newText: input.new,
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "WorkspaceFileSystemOperationError"
                ? ioFailure(error.message)
                : error._tag === "UnknownWorkspaceError"
                  ? new OrchestratorMcpFailure({
                      code: "capability_denied",
                      message: error.message,
                    })
                  : error._tag === "WorkspaceFileReplaceError" &&
                      (error.failure === "match-missing" || error.failure === "file-changed")
                    ? invalidRequest(
                        `${error.message} Re-read line ${input.line} with ec_ws_read before retrying.`,
                      )
                    : invalidRequest(error.message),
            ),
          );
        return formatReplaceResult({
          path: result.relativePath,
          line: result.line,
          before: result.before,
          after: result.after,
          changed: result.changed,
        });
      }),
  ),
  ec_ws_recent: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_recent>) =>
      Effect.gen(function* () {
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        return yield* gitLogRecent(root, input.commits ?? 20);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorkspaceToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorkspaceToolkit, handlers);
