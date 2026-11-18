// @effect-diagnostics nodeBuiltinImport:off - readdir with file types avoids an lstat per child
import * as NodeFSP from "node:fs/promises";

import { OrchestratorMcpFailure, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { isAbsolutePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { Tool } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import { unavailable } from "../../threadAccess.ts";
import { type IgnoreFile, parseIgnoreFile } from "../../../workspace/IgnorePatterns.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { WorkspaceToolkit } from "./tools.ts";

const MAX_LINEAGE_DEPTH = 8;
const MAX_WALK_ENTRIES = 20_000;
const MAX_MAP_CACHE_ROOTS = 8;
const MAX_SEARCH_HITS = 50;
const MAX_MATCHES_PER_FILE = 1_000;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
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
  const rootLayers: IgnoreLayer[] = [{ directory: "", ...(yield* readIgnoreLayers(rootAbsolute)) }];

  const walk: (
    absoluteDirectory: string,
    relativeDirectory: string,
    layers: ReadonlyArray<IgnoreLayer>,
  ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> = Effect.fn(
    "WorkspaceHandlers.walkWorkspace.dir",
  )(function* (absoluteDirectory, relativeDirectory, layers) {
    if (entries.length >= MAX_WALK_ENTRIES || truncated) return;
    const children = yield* Effect.promise(() =>
      NodeFSP.readdir(absoluteDirectory, { withFileTypes: true }).catch(() => null),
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
          NodeFSP.stat(path.join(absoluteDirectory, child.name)).then(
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
        NodeFSP.stat(path.join(absoluteDirectory, child.name)).then(
          (stats) => stats.size,
          () => undefined,
        ),
      );
      files.push({ path: relative, kind: "file", ...(size === undefined ? {} : { size }) });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.path.localeCompare(b.path));
    for (const file of files) {
      if (entries.length >= MAX_WALK_ENTRIES) {
        truncated = true;
        return;
      }
      entries.push(file);
    }
    for (const directory of dirs) {
      if (entries.length >= MAX_WALK_ENTRIES) {
        truncated = true;
        return;
      }
      entries.push({ path: directory.relative, kind: "directory" });
      if (directory.descend) {
        yield* walk(path.join(absoluteDirectory, directory.name), directory.relative, nextLayers);
      }
    }
  });

  const scopeAbsolute = path.join(rootAbsolute, scopeRelative);
  yield* walk(scopeAbsolute, scopeRelative, rootLayers);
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
    const parent = yield* threads
      .getThreadShell(parentId)
      .pipe(Effect.orElseSucceed(() => null));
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
)(
  function* (root: string | undefined) {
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
  },
);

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
    NodeFSP.readdir(directory, { withFileTypes: true })
      .then(async (children) => {
        parts.push(`${relative}:${children.length}`);
        for (const child of children) {
          if (parts.length > MAX_WALK_ENTRIES) return;
          if (!child.isDirectory() || SKIP_DIRECTORIES.has(child.name)) continue;
          const childAbsolute = `${directory}/${child.name}`;
          const stats = await NodeFSP.stat(childAbsolute).catch(() => null);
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

interface TreeNode {
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly size?: number;
  readonly language?: string;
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
): { tree: TreeNode[]; totalEntries: number } => {
  const scoped = entries.filter(
    (entry) =>
      entry.path !== scopeRelative &&
      (scopeRelative === "" || entry.path.startsWith(`${scopeRelative}/`)),
  );
  const totalEntries = scoped.length;
  const roots: TreeNode[] = [];
  const directories = new Map<string, TreeNode>();
  for (const entry of scoped) {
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
      language: languageOf(entry.path),
    });
  }
  sortTree(roots);
  return { tree: roots, totalEntries };
};

const cutLine = (line: string) => line.slice(0, MAX_CONTEXT_LINE_CHARS);

const isBinaryText = (text: string) => text.slice(0, 1024).includes("\u0000");

interface LineHit {
  readonly line: number;
  readonly column: number;
  readonly context: string;
  readonly before?: string[];
  readonly after?: string[];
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

/**
 * Ripgrep's smart case: an all-lowercase query matches case-insensitively unless
 * case_sensitive forces it. literal queries are escaped before compiling.
 */
const compileQuery = (input: {
  readonly query: string;
  readonly literal?: boolean | undefined;
  readonly case_sensitive?: boolean | undefined;
}): RegExp | null => {
  const source = input.literal === true ? escapeRegExp(input.query) : input.query;
  const insensitive =
    input.case_sensitive !== undefined
      ? !input.case_sensitive
      : input.query === input.query.toLowerCase();
  try {
    return new RegExp(source, insensitive ? "gi" : "g");
  } catch {
    return null;
  }
};

const searchWorkspace = Effect.fn("WorkspaceHandlers.searchWorkspace")(function* (input: {
  readonly query: string;
  readonly root?: string | undefined;
  readonly path?: string | undefined;
  readonly literal?: boolean | undefined;
  readonly case_sensitive?: boolean | undefined;
  readonly context_lines?: number | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const matcher = compileQuery(input);
  if (matcher === null) {
    return yield* invalidRequest(`Invalid regular expression '${input.query}'.`);
  }
  const root = yield* resolveSelectedWorkspaceRoot(input.root);
  const scope = yield* resolveInsideWorkspace(root, input.path);
  const scopeInfo = yield* fileSystem.stat(scope.target).pipe(Effect.orElseSucceed(() => null));
  if (scopeInfo === null) {
    return yield* invalidRequest(`Path '${input.path ?? "."}' does not exist in the workspace.`);
  }
  const candidates =
    scopeInfo.type === "File"
      ? [{ path: scope.relative, kind: "file" as const, size: scopeInfo.size }]
      : (yield* walkWorkspace(scope.root, scope.relative)).entries.filter(
          (entry) => entry.kind === "file",
        );
  const hits: Array<LineHit & { file: string; language: string }> = [];
  let total = 0;
  let truncated = false;
  for (const candidate of candidates) {
    const size = candidate.size ?? 0;
    if (size > MAX_SEARCH_FILE_BYTES) continue;
    const text = yield* fileSystem
      .readFileString(path.join(scope.root, candidate.path))
      .pipe(Effect.orElseSucceed(() => null));
    if (text === null || isBinaryText(text)) continue;
    const found = searchFileLines(text.split("\n"), matcher, input.context_lines ?? 0);
    total += found.total;
    for (const hit of found.hits) {
      if (hits.length >= MAX_SEARCH_HITS) {
        truncated = true;
        continue;
      }
      hits.push({ file: candidate.path, language: languageOf(candidate.path), ...hit });
    }
  }
  return { total, truncated, hits };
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
  readonly name: string;
  readonly context: string;
}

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
      if (wantedName === undefined || wantedName === name) {
        hits.push({
          line: index + 1,
          column: match!.index + 1,
          kind: "definition",
          name,
          context: cutLine(sourceLines[index]!),
        });
      }
    }
  }
  if (wantedName !== undefined) {
    hits.push(...collectReferences(codeLines, sourceLines, wantedName, definitions));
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
  const scopeStack: string[] = [];
  let pendingTypeScope = false;
  for (let index = 0; index < codeLines.length; index += 1) {
    const code = codeLines[index]!;
    if (TS_CLASS_START.test(code)) pendingTypeScope = true;
    for (const pattern of TS_DECLS) {
      const match = pattern.exec(code);
      const name = match?.[1];
      if (name === undefined) continue;
      definitions[index]!.add(name);
      if (wantedName === undefined || wantedName === name) {
        hits.push({
          line: index + 1,
          column: match!.index + 1,
          kind: "definition",
          name,
          context: cutLine(sourceLines[index]!),
        });
      }
    }
    if (scopeStack.at(-1) === "type") {
      const member = TS_MEMBER.exec(code);
      const name = member?.[1];
      if (name !== undefined && !KEYWORDS_TS.has(name)) {
        definitions[index]!.add(name);
        if (wantedName === undefined || wantedName === name) {
          hits.push({
            line: index + 1,
            column: member!.index + member![0].indexOf(name) + 1,
            kind: "definition",
            name,
            context: cutLine(sourceLines[index]!),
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
  if (wantedName !== undefined) {
    hits.push(...collectReferences(codeLines, sourceLines, wantedName, definitions));
  }
  return hits;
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
        "--pretty=format:%H%x00%s",
      ],
      cwd: rootAbsolute,
      allowNonZeroExit: true,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: 8 * 1024 * 1024,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (result === undefined || result.exitCode !== 0) {
    return { is_repository: false, commits_scanned: 0, truncated: false, files: [] };
  }
  const files: Array<{ path: string; commit: string; subject: string }> = [];
  const seen = new Set<string>();
  let commitsScanned = 0;
  let commit = "";
  let subject = "";
  for (const line of result.stdout.split("\n")) {
    const nul = line.indexOf("\u0000");
    if (nul === -1) {
      const file = line.trim();
      if (file.length === 0 || seen.has(file)) continue;
      seen.add(file);
      files.push({ path: file, commit, subject });
      continue;
    }
    commitsScanned += 1;
    commit = line.slice(0, nul);
    subject = line.slice(nul + 1).trim();
  }
  const truncated = files.length > MAX_RECENT_FILES;
  return {
    is_repository: true,
    commits_scanned: commitsScanned,
    truncated,
    files: files.slice(0, MAX_RECENT_FILES),
  };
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
        const cached = yield* cachedWalk(scope.root, input.refresh);
        const { tree, totalEntries } = buildTree(cached.entries, scope.relative, input.depth ?? 4);
        const includeRoots =
          (input.path === undefined || input.path === "") &&
          input.root === undefined &&
          rootsContext.allowedRoots.length > 1;
        return {
          root: scope.root,
          path: scope.relative === "" ? "." : scope.relative,
          truncated: cached.truncated,
          totalEntries,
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
        };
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
        const candidates =
          scopeInfo.type === "File"
            ? [{ path: scope.relative, kind: "file" as const, size: scopeInfo.size }]
            : (yield* walkWorkspace(scope.root, scope.relative)).entries.filter(
                (entry) => entry.kind === "file",
              );
        const hits: Array<{
          file: string;
          line: number;
          column: number;
          context: string;
          language: string;
          kind: "definition" | "reference" | "match";
          name?: string | undefined;
        }> = [];
        let analyzedSymbols = false;
        let searchedOther = false;
        let total = 0;
        let truncated = false;
        for (const candidate of candidates) {
          const size = candidate.size ?? 0;
          if (size > MAX_SEARCH_FILE_BYTES) continue;
          const language = languageOf(candidate.path);
          const isSymbolLanguage = SYMBOL_LANGUAGES.has(language);
          if (!isSymbolLanguage && input.name === undefined) continue;
          const text = yield* fileSystem
            .readFileString(path.join(scope.root, candidate.path))
            .pipe(Effect.orElseSucceed(() => null));
          if (text === null || isBinaryText(text)) continue;
          const sourceLines = text.split("\n");
          if (isSymbolLanguage) {
            analyzedSymbols = true;
            const scanLanguage = language === "rust" ? "rust" : "typescript";
            const codeLines = stripNonCode(scanLanguage, text).split("\n");
            const scanned =
              scanLanguage === "rust"
                ? scanRustFile(codeLines, sourceLines, input.name)
                : scanTypeScriptFile(codeLines, sourceLines, input.name);
            for (const hit of scanned) {
              if (kind !== "all" && hit.kind !== kind) continue;
              total += 1;
              if (hits.length >= MAX_SYMBOL_HITS) {
                truncated = true;
                continue;
              }
              hits.push({
                file: candidate.path,
                line: hit.line,
                column: hit.column,
                context: hit.context,
                language,
                kind: hit.kind,
                name: hit.name,
              });
            }
          } else {
            searchedOther = true;
            const matcher = new RegExp(`\\b${escapeRegExp(input.name!)}\\b`, "g");
            const found = searchFileLines(sourceLines, matcher, 0);
            for (const hit of found.hits) {
              total += 1;
              if (hits.length >= MAX_SYMBOL_HITS) {
                truncated = true;
                continue;
              }
              hits.push({
                file: candidate.path,
                line: hit.line,
                column: hit.column,
                context: hit.context,
                language,
                kind: "match",
                name: input.name,
              });
            }
          }
        }
        if (!analyzedSymbols && !searchedOther) {
          return yield* invalidRequest(
            "No Rust or TypeScript files in scope to analyze; pass 'name' to search other languages.",
          );
        }
        return {
          mode: analyzedSymbols ? ("symbols" as const) : ("search" as const),
          total,
          truncated,
          hits,
        };
      }),
  ),
  ec_ws_read: McpToolAccess.readsAsCaller(
    (input: Tool.Parameters<typeof WorkspaceToolkit.tools.ec_ws_read>) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* resolveSelectedWorkspaceRoot(input.root);
        const scope = yield* resolveInsideWorkspace(root, input.path);
        const info = yield* fileSystem.stat(scope.target).pipe(Effect.orElseSucceed(() => null));
        if (info === null || info.type !== "File") {
          return yield* invalidRequest(`Path '${input.path}' is not a file in the workspace.`);
        }
        if (info.size > MAX_READ_FILE_BYTES) {
          return yield* invalidRequest(
            `'${input.path}' is ${info.size} bytes; reads are capped at ${MAX_READ_FILE_BYTES} bytes. Use ec_ws_search to locate the section you need.`,
          );
        }
        const text = yield* fileSystem
          .readFileString(scope.target)
          .pipe(Effect.mapError(() => ioFailure(`Failed to read '${input.path}'.`)));
        const lines = text.split("\n");
        if (lines.at(-1) === "") lines.pop();
        const totalLines = lines.length;
        const startLine = input.start_line ?? 1;
        const maxLines = input.max_lines ?? 200;
        const startIndex = Math.min(startLine - 1, totalLines);
        const endIndex = Math.min(startIndex + maxLines, totalLines);
        return {
          path: scope.relative,
          language: languageOf(scope.relative),
          sizeBytes: Number(info.size),
          start_line: startIndex + 1,
          end_line: endIndex,
          total_lines: totalLines,
          truncated: !(startIndex === 0 && endIndex === totalLines),
          content: lines.slice(startIndex, endIndex).join("\n"),
        };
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
