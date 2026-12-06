import {
  type OrchestrationV2FileReservation,
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type ReservationConflictMode,
  type ThreadId,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  normalizeProjectPathForComparison,
  resolveWorkspaceFilePath,
} from "@egresscode/shared/path";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { MAX_LINEAGE_DEPTH } from "@egresscode/shared/scratchpad";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { Tool } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  findOverlappingTeamReservations,
  releaseTeamReservation,
  reserveTeamFiles,
  resolveTeamThreadId,
  type TeamReservationOverlap,
  teamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import { resolveCallerDelegatedRole } from "../../delegatedRoleLineage.ts";
import {
  isAbsoluteBuildHintInput,
  matchPathAgainstAllowedRoots,
  type McpSanitizerRootContext,
  sanitizeWinPath,
} from "../../McpArgumentSanitizer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { WorkspaceNativePathIdentity } from "../workspace/handlers.ts";
import { BuildHintToolkit } from "./tools.ts";

const ACTIVE_SHELL_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
]);

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
]);

const isEligiblePeerShell = (shell: OrchestrationV2ThreadShell): boolean =>
  shell.deletedAt === null &&
  shell.archivedAt === null &&
  ACTIVE_SHELL_STATUSES.has(shell.status) &&
  shell.blockedOnThreadWait !== true &&
  shell.activityRunStatus !== "waiting" &&
  (shell.pendingRuntimeRequest === null || shell.pendingRuntimeRequest.blocking === false) &&
  shell.activeRunId !== null;

const resolveCurrentRun = (
  shell: OrchestrationV2ThreadShell,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null => {
  if (shell.activeRunId === null) return null;
  const latestRun =
    shell.latestRunId === null ? undefined : runs.find((run) => run.id === shell.latestRunId);
  const currentRun =
    latestRun !== undefined && latestRun.id !== shell.activeRunId && latestRun.status !== "queued"
      ? latestRun
      : runs.find((run) => run.id === shell.activeRunId);
  if (currentRun === undefined || !ACTIVE_RUN_STATUSES.has(currentRun.status)) {
    return null;
  }
  const superseded = runs.some(
    (candidate) =>
      candidate.ordinal > currentRun.ordinal &&
      candidate.status !== "queued" &&
      !(candidate.status === "cancelled" && candidate.startedAt === null),
  );
  return superseded ? null : currentRun;
};

const FILE_PATH_INPUT_KEYS = [
  "file_path",
  "filePath",
  "notebook_path",
  "filename",
  "fileName",
  "path",
  "old_path",
  "target_file",
] as const;

const FILE_PATH_LIST_INPUT_KEYS = ["files", "paths", "file_paths", "filePaths"] as const;

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const pathSeparatorFor = (normalized: string): "/" | "\\" =>
  normalized.includes("\\") ? "\\" : "/";

const pathsOverlapForBuildHint = (buildPath: string, candidate: string): boolean => {
  const a = normalizeProjectPathForComparison(buildPath);
  const b = normalizeProjectPathForComparison(candidate);
  if (a === b) return true;
  const sep = pathSeparatorFor(a);
  const aPrefix = a.endsWith(sep) ? a : `${a}${sep}`;
  const bPrefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return b.startsWith(aPrefix) || a.startsWith(bPrefix);
};

const pickMatchedRoot = (buildPath: string, candidates: ReadonlyArray<string>): string | null => {
  const overlapping = candidates.filter((candidate) =>
    pathsOverlapForBuildHint(buildPath, candidate),
  );
  if (overlapping.length === 0) return null;
  const buildNorm = normalizeProjectPathForComparison(buildPath);
  const exact = overlapping.find(
    (candidate) => normalizeProjectPathForComparison(candidate) === buildNorm,
  );
  if (exact !== undefined) return exact;
  return overlapping.toSorted(
    (left, right) =>
      normalizeProjectPathForComparison(right).length -
      normalizeProjectPathForComparison(left).length,
  )[0]!;
};

/** `candidate` is the declared file itself or sits under it, at a path-component boundary. */
const declaredCoversPath = (declared: string, candidate: string): boolean => {
  if (candidate === declared) return true;
  const sep = pathSeparatorFor(declared);
  return candidate.startsWith(declared.endsWith(sep) ? declared : `${declared}${sep}`);
};

/** Two declared footprints conflict when either entry names the other or a file under it. */
const footprintsOverlap = (left: string, right: string): boolean =>
  declaredCoversPath(left, right) || declaredCoversPath(right, left);

const stripQuotesAndTrim = (raw: string): string => {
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

const isExplicitWindowsAbsoluteShape = (value: string): boolean =>
  /^[a-zA-Z]:[/\\]/.test(value) ||
  /^\/[a-zA-Z]:[/\\]/.test(value) ||
  /^\/\/\?\//.test(value) ||
  /^\\\\\?\\/.test(value) ||
  /^\\\\[^\\]+\\[^\\]+/.test(value) ||
  /^\/\/[^/]+\/[^/]+/.test(value);

const normalizeBuildHintAbsolutePath = (raw: string): string => {
  const unquoted = stripQuotesAndTrim(raw);
  return isExplicitWindowsAbsoluteShape(unquoted) ? sanitizeWinPath(unquoted) : unquoted;
};

const isInvalidBuildHintFileEntry = (entry: string): boolean => {
  const trimmed = entry.trim();
  return trimmed.length === 0 || trimmed.startsWith("~") || trimmed.includes("\0");
};

const extractAbsolutePathAnchor = (
  normalizedAbs: string,
): { readonly key: string; readonly label: string } => {
  const driveMatch = /^([a-zA-Z]:)[/\\]/.exec(normalizedAbs);
  if (driveMatch !== null) {
    const label = `${driveMatch[1]!.toUpperCase()}\\`;
    return { key: label.toLowerCase(), label };
  }
  const uncMatch = /^(\\\\[^\\]+\\[^\\]+)/.exec(normalizedAbs);
  if (uncMatch !== null) {
    const label = uncMatch[1]!;
    return { key: label.toLowerCase(), label };
  }
  return { key: "/", label: "/" };
};

const formatQuotedList = (items: ReadonlyArray<string>): string =>
  items.map((item) => `'${item}'`).join(", ");

const dedupeRoots = (roots: ReadonlyArray<string>): ReadonlyArray<string> => {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const trimmed = root.trim();
    if (trimmed.length === 0 || !isAbsoluteBuildHintInput(trimmed)) continue;
    const normalized = normalizeBuildHintAbsolutePath(trimmed);
    const key = normalizeProjectPathForComparison(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
};

const buildRootMatcherContext = (
  allowedRoots: ReadonlyArray<string>,
  resolveNativeIdentity: (candidatePath: string) => string | undefined,
  platform: NodeJS.Platform,
): McpSanitizerRootContext => {
  const nativeIdentityByAllowedRoot = new Map<string, string>();
  for (const root of allowedRoots) {
    const nativeId = resolveNativeIdentity(root);
    if (nativeId !== undefined && nativeId.trim().length > 0) {
      nativeIdentityByAllowedRoot.set(root, nativeId);
    }
  }
  return {
    allowedRoots,
    nativeIdentityByAllowedRoot,
    resolveNativeIdentity,
    platform,
  };
};

const resolveHintPath = (base: string, entry: string): string | null => {
  if (isInvalidBuildHintFileEntry(entry)) return null;
  const trimmed = entry.trim();
  if (isAbsoluteBuildHintInput(trimmed)) {
    return normalizeBuildHintAbsolutePath(trimmed);
  }
  return resolveWorkspaceFilePath(trimmed, base);
};

const canonicalizeBuildHintFilesForRoot = (
  rootPath: string,
  files: ReadonlyArray<string>,
  callerRoots: ReadonlyArray<string>,
  resolveNativeIdentity: (candidatePath: string) => string | undefined,
  platform: NodeJS.Platform,
): ReadonlyArray<string> | null => {
  const fileContext = buildRootMatcherContext(
    dedupeRoots([rootPath, ...callerRoots]),
    resolveNativeIdentity,
    platform,
  );
  const canonical: string[] = [];
  for (const entry of files) {
    if (isInvalidBuildHintFileEntry(entry)) return null;
    const trimmed = entry.trim();
    if (isAbsoluteBuildHintInput(trimmed)) {
      const outcome = matchPathAgainstAllowedRoots(trimmed, fileContext);
      canonical.push(
        outcome.match !== undefined
          ? outcome.match.canonicalPath
          : normalizeBuildHintAbsolutePath(trimmed),
      );
    } else {
      canonical.push(trimmed);
    }
  }
  return canonical;
};

const resolveBuildHintTarget = Effect.fn("BuildHintHandlers.resolveBuildHintTarget")(function* (
  rawPathInput: string | undefined,
  rawFilesInput: ReadonlyArray<string> | undefined,
  callerRoots: ReadonlyArray<string>,
  resolveNativeIdentity: (candidatePath: string) => string | undefined,
  platform: NodeJS.Platform,
) {
  const rawPath = rawPathInput?.trim() ?? "";
  const rootContext = buildRootMatcherContext(callerRoots, resolveNativeIdentity, platform);

  let resolvedPath: string;
  let resolvedFiles: ReadonlyArray<string>;

  if (rawPath.length > 0) {
    if (!isAbsoluteBuildHintInput(rawPath)) {
      return yield* invalidRequest(
        `Build hint 'path' must be an absolute folder path (got '${rawPath}').`,
      );
    }
    if (rawFilesInput === undefined || rawFilesInput.length === 0) {
      return yield* invalidRequest("Pass at least one entry in 'files'.");
    }
    const pathOutcome = matchPathAgainstAllowedRoots(rawPath, rootContext);
    resolvedPath =
      pathOutcome.match !== undefined
        ? pathOutcome.match.canonicalPath
        : normalizeBuildHintAbsolutePath(rawPath);
    const canonicalFiles = canonicalizeBuildHintFilesForRoot(
      resolvedPath,
      rawFilesInput,
      callerRoots,
      resolveNativeIdentity,
      platform,
    );
    if (canonicalFiles === null) {
      return yield* invalidRequest("Build hint files must be file or folder paths.");
    }
    resolvedFiles = canonicalFiles;
  } else {
    if (rawFilesInput === undefined || rawFilesInput.length === 0) {
      return yield* invalidRequest(
        "Missing required 'path' folder argument. Pass an absolute folder in 'path' and at least one entry in 'files'.",
      );
    }
    for (const entry of rawFilesInput) {
      if (isInvalidBuildHintFileEntry(entry)) {
        return yield* invalidRequest("Build hint files must be file or folder paths.");
      }
    }
    if (rawFilesInput.some((entry) => !isAbsoluteBuildHintInput(entry))) {
      return yield* invalidRequest(
        callerRoots.length > 0
          ? `Missing required 'path' folder argument for relative 'files' entries. Pass one workspace root in 'path' per call (known roots: ${formatQuotedList(callerRoots)}).`
          : "Missing required 'path' folder argument for relative 'files' entries. Pass an absolute workspace root folder in 'path'.",
      );
    }

    const matchedRoots = new Set<string>();
    const unmatchedAnchors = new Map<string, string>();
    const encounteredLabels: string[] = [];
    const encounteredKeys = new Set<string>();
    const canonicalFiles: string[] = [];
    let unmatchedCount = 0;

    const recordEncountered = (key: string, label: string) => {
      if (encounteredKeys.has(key)) return;
      encounteredKeys.add(key);
      encounteredLabels.push(label);
    };

    for (const entry of rawFilesInput) {
      const trimmed = entry.trim();
      const outcome = matchPathAgainstAllowedRoots(trimmed, rootContext);
      if (outcome.match !== undefined) {
        const canonicalRoot = outcome.match.canonicalRoot;
        matchedRoots.add(canonicalRoot);
        recordEncountered(normalizeProjectPathForComparison(canonicalRoot), canonicalRoot);
        canonicalFiles.push(outcome.match.canonicalPath);
      } else {
        unmatchedCount += 1;
        const normalized = normalizeBuildHintAbsolutePath(trimmed);
        const anchor = extractAbsolutePathAnchor(normalized);
        if (!unmatchedAnchors.has(anchor.key)) {
          unmatchedAnchors.set(anchor.key, anchor.label);
        }
        recordEncountered(anchor.key, anchor.label);
        canonicalFiles.push(normalized);
      }
    }

    if (
      (matchedRoots.size > 1 ||
        (matchedRoots.size >= 1 && unmatchedCount > 0) ||
        unmatchedAnchors.size >= 2) &&
      encounteredLabels.length >= 2
    ) {
      return yield* invalidRequest(
        `Build hint 'files' spans multiple roots (${formatQuotedList(encounteredLabels)}) while 'path' was omitted. Call ec_build_hint once per root folder with an explicit 'path' and that root's 'files'.`,
      );
    }

    if (matchedRoots.size === 0 || unmatchedCount > 0) {
      return yield* invalidRequest(
        callerRoots.length > 0
          ? `Missing required 'path' folder argument: 'files' is outside known workspace roots (${formatQuotedList(callerRoots)}). Pass an explicit absolute folder in 'path' per root.`
          : "Missing required 'path' folder argument. Pass an explicit absolute folder in 'path'.",
      );
    }

    resolvedPath = [...matchedRoots][0]!;
    resolvedFiles = canonicalFiles;
  }

  const declared: string[] = [];
  for (const entry of resolvedFiles) {
    const resolved = resolveHintPath(resolvedPath, entry);
    if (resolved === null) {
      return yield* invalidRequest("Build hint files must be file or folder paths.");
    }
    declared.push(normalizeProjectPathForComparison(resolved));
  }

  return { path: resolvedPath, files: resolvedFiles, declared };
});

const isBuildHintToolName = (toolName: string | null): boolean => {
  if (toolName === null) return false;
  const normalized = toolName.toLowerCase();
  return normalized === "ec_build_hint" || normalized.endsWith("__ec_build_hint");
};

const stringField = (input: object, key: string): string | null => {
  const value = Reflect.get(input, key);
  return typeof value === "string" && value.trim().length > 0 ? value : null;
};

const toolInputFilePaths = (input: unknown): ReadonlyArray<string> => {
  if (typeof input !== "object" || input === null) return [];
  const paths: string[] = [];
  for (const key of FILE_PATH_INPUT_KEYS) {
    const value = stringField(input, key);
    if (value !== null) paths.push(value);
  }
  for (const key of FILE_PATH_LIST_INPUT_KEYS) {
    const value = Reflect.get(input, key);
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim().length > 0) paths.push(entry);
    }
  }
  return paths;
};

const declaredBuildHintFiles = (
  input: unknown,
  peerRoots: ReadonlyArray<string>,
  resolveNativeIdentity: (candidatePath: string) => string | undefined,
  platform: NodeJS.Platform,
): ReadonlyArray<string> => {
  if (typeof input !== "object" || input === null) return [];
  const action = stringField(input, "action");
  if (action !== null && action !== "check") return [];
  const files = Reflect.get(input, "files");
  if (!Array.isArray(files) || files.length === 0) return [];
  const rawBase = stringField(input, "path");
  const peerRootContext = buildRootMatcherContext(peerRoots, resolveNativeIdentity, platform);

  if (rawBase !== null) {
    if (!isAbsoluteBuildHintInput(rawBase)) return [];
    const baseMatch = matchPathAgainstAllowedRoots(rawBase, peerRootContext).match;
    const base =
      baseMatch !== undefined ? baseMatch.canonicalPath : normalizeBuildHintAbsolutePath(rawBase);
    const fileContext = buildRootMatcherContext(
      dedupeRoots([base, ...peerRoots]),
      resolveNativeIdentity,
      platform,
    );
    const resolved: string[] = [];
    for (const entry of files) {
      if (typeof entry !== "string" || isInvalidBuildHintFileEntry(entry)) continue;
      const trimmed = entry.trim();
      if (isAbsoluteBuildHintInput(trimmed)) {
        const entryMatch = matchPathAgainstAllowedRoots(trimmed, fileContext).match;
        resolved.push(
          entryMatch !== undefined
            ? entryMatch.canonicalPath
            : normalizeBuildHintAbsolutePath(trimmed),
        );
      } else {
        const path = resolveHintPath(base, trimmed);
        if (path !== null) resolved.push(path);
      }
    }
    return resolved;
  }

  const matchedRoots = new Set<string>();
  const resolved: string[] = [];
  for (const entry of files) {
    if (typeof entry !== "string" || isInvalidBuildHintFileEntry(entry)) return [];
    const trimmed = entry.trim();
    if (!isAbsoluteBuildHintInput(trimmed)) return [];
    const outcome = matchPathAgainstAllowedRoots(trimmed, peerRootContext);
    if (outcome.match === undefined) return [];
    matchedRoots.add(outcome.match.canonicalRoot);
    if (matchedRoots.size > 1) return [];
    resolved.push(outcome.match.canonicalPath);
  }
  return resolved;
};

const parentThreadIdForChildWalk = (
  shell: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom">,
): ThreadId | null =>
  shell.lineage.relationshipToParent === "subagent"
    ? shell.lineage.parentThreadId
    : (shell.delegatedFrom?.threadId ?? null);

const workspaceLineageParentId = (
  shell: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom">,
): ThreadId | null =>
  shell.lineage.relationshipToParent === "subagent"
    ? shell.lineage.parentThreadId
    : (shell.delegatedFrom?.threadId ?? null);

export const resolveLaunchBoundRoot = Effect.fn("BuildHintHandlers.resolveLaunchBoundRoot")(
  function* (initialShell: OrchestrationV2ThreadShell) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    let shell = initialShell;
    const visited = new Set<ThreadId>([shell.id]);
    for (let depth = 0; depth <= MAX_LINEAGE_DEPTH; depth += 1) {
      if (shell.worktreePath !== null && isAbsoluteBuildHintInput(shell.worktreePath)) {
        return normalizeBuildHintAbsolutePath(shell.worktreePath);
      }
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
              root:
                root !== undefined && root.length > 0 && isAbsoluteBuildHintInput(root)
                  ? normalizeBuildHintAbsolutePath(root)
                  : null,
            };
          }
        }
        if (bound !== null) {
          if (bound.root !== null) return bound.root;
          break;
        }
      }
      if (depth === MAX_LINEAGE_DEPTH) break;
      const parentId = workspaceLineageParentId(shell);
      if (parentId === null || visited.has(parentId)) break;
      visited.add(parentId);
      const parentShell = yield* threads
        .getThreadShell(parentId)
        .pipe(Effect.orElseSucceed(() => null));
      if (parentShell === null || parentShell.deletedAt !== null) break;
      shell = parentShell;
    }
    return null;
  },
);

export const isCallerChild = Effect.fn("BuildHintHandlers.isCallerChild")(function* (
  shell: OrchestrationV2ThreadShell,
  callerId: ThreadId,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let current: OrchestrationV2ThreadShell | null = shell;
  const visited = new Set<ThreadId>([shell.id]);
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH && current !== null; depth += 1) {
    const parentId = parentThreadIdForChildWalk(current);
    if (parentId === null) return false;
    if (parentId === callerId) return true;
    if (visited.has(parentId)) return false;
    visited.add(parentId);
    current = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
    if (current === null || current.deletedAt !== null) return false;
  }
  return false;
});

const threadRootCandidates = Effect.fn("BuildHintHandlers.threadRootCandidates")(function* (
  shell: OrchestrationV2ThreadShell,
) {
  const projects = yield* ProjectService.ProjectService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined) => {
    if (value === null || value === undefined) return;
    const trimmed = value.trim();
    if (trimmed.length === 0 || !isAbsoluteBuildHintInput(trimmed)) return;
    const normalized = normalizeBuildHintAbsolutePath(trimmed);
    const key = normalizeProjectPathForComparison(normalized);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(normalized);
  };

  add(shell.worktreePath);
  add(yield* resolveLaunchBoundRoot(shell));

  const project = yield* projects
    .getById(shell.projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isSome(project)) {
    add(project.value.workspaceRoot);
    const additionalWorkspaceRoots = resolveProjectSettings(
      settings,
      shell.projectId,
      project.value,
    ).settings.additionalWorkspaceRoots;
    for (const root of additionalWorkspaceRoots) add(root);
  }

  return candidates;
});

const currentRunFileOverlap = Effect.fn("BuildHintHandlers.currentRunFileOverlap")(function* (
  shell: OrchestrationV2ThreadShell,
  roots: ReadonlyArray<string>,
  declared: ReadonlyArray<string>,
  callerRoots: ReadonlyArray<string>,
  resolveNativeIdentity: (candidatePath: string) => string | undefined,
  platform: NodeJS.Platform,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const runRecords = yield* threads
    .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["runs"])
    .pipe(Effect.orElseSucceed(() => null));
  if (runRecords === null) return null;
  const currentRun = resolveCurrentRun(shell, runRecords.runs);
  if (currentRun === null) return null;

  const itemRecords = yield* threads
    .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["turnItems"], {
      turnItemRunIds: [currentRun.id],
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (itemRecords === null) return null;

  const accessed: string[] = [];
  const declarations: Array<{ ordinal: number; files: ReadonlyArray<string> }> = [];
  const runningCommandOrdinals: number[] = [];

  for (const item of itemRecords.turnItems) {
    if (item.runId !== currentRun.id) continue;
    if (item.type === "file_change") {
      accessed.push(item.fileName);
      for (const change of item.changes ?? []) {
        accessed.push(change.path);
        if (change.oldPath !== undefined) accessed.push(change.oldPath);
      }
    } else if (item.type === "dynamic_tool") {
      if (isBuildHintToolName(item.toolName)) {
        declarations.push({
          ordinal: item.ordinal,
          files: declaredBuildHintFiles(item.input, roots, resolveNativeIdentity, platform),
        });
      } else {
        if (item.viewedImagePath !== undefined) accessed.push(item.viewedImagePath);
        accessed.push(...toolInputFilePaths(item.input));
      }
    } else if (item.type === "command_execution" && item.status === "running") {
      runningCommandOrdinals.push(item.ordinal);
    }
  }

  // A declared footprint alone is not file use; a running command after it is the build.
  const activeFootprints: string[] = [];
  for (const declaration of declarations) {
    if (runningCommandOrdinals.some((ordinal) => ordinal > declaration.ordinal)) {
      activeFootprints.push(...declaration.files);
    }
  }

  const overlapRootContext = buildRootMatcherContext(
    dedupeRoots([...callerRoots, ...roots]),
    resolveNativeIdentity,
    platform,
  );
  const canonicalizeForCompare = (candidate: string): string => {
    const matched = matchPathAgainstAllowedRoots(candidate, overlapRootContext).match;
    return matched !== undefined
      ? matched.canonicalPath
      : isAbsoluteBuildHintInput(candidate)
        ? normalizeBuildHintAbsolutePath(candidate)
        : candidate;
  };

  for (const path of accessed) {
    const resolved = isAbsoluteBuildHintInput(path)
      ? [canonicalizeForCompare(path)]
      : roots.flatMap((root) => {
          const resolvedPath = resolveHintPath(root, path);
          return resolvedPath === null ? [] : [canonicalizeForCompare(resolvedPath)];
        });
    for (const candidate of resolved) {
      const normalized = normalizeProjectPathForComparison(candidate);
      if (declared.some((entry) => declaredCoversPath(entry, normalized))) return candidate;
    }
  }
  for (const path of activeFootprints) {
    const canonical = canonicalizeForCompare(path);
    const normalized = normalizeProjectPathForComparison(canonical);
    if (declared.some((entry) => footprintsOverlap(entry, normalized))) return canonical;
  }
  return null;
});

const filterPeerReservations = Effect.fn("BuildHintHandlers.filterPeerReservations")(function* (
  overlaps: ReadonlyArray<TeamReservationOverlap>,
  callerId: ThreadId,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const peerReservations: Array<OrchestrationV2FileReservation> = [];
  for (const overlap of overlaps) {
    const ownerShell = yield* threads
      .getThreadShell(overlap.reservation.ownerThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (ownerShell !== null && (yield* isCallerChild(ownerShell, callerId))) continue;
    peerReservations.push(overlap.reservation);
  }
  return peerReservations;
});

const resolveReservationConflictMode = Effect.fn(
  "BuildHintHandlers.resolveReservationConflictMode",
)(function* (callerShell: OrchestrationV2ThreadShell | null) {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
  if (settings === undefined) return "warn" as ReservationConflictMode;
  const projectOverride =
    callerShell !== null
      ? settings.projectSettingsOverrides?.[callerShell.projectId]?.adaptiveExecution
          ?.orchestrationPolicy?.reservationConflictMode
      : undefined;
  return (
    projectOverride ??
    settings.adaptiveExecution?.orchestrationPolicy?.reservationConflictMode ??
    ("warn" as ReservationConflictMode)
  );
});

const resolveIgnoredReservationOwners = Effect.fn(
  "BuildHintHandlers.resolveIgnoredReservationOwners",
)(function* (overlaps: ReadonlyArray<TeamReservationOverlap>, callerId: ThreadId) {
  const ignored = new Set<ThreadId>();
  if (overlaps.length === 0) return ignored;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const checked = new Set<ThreadId>();
  for (const overlap of overlaps) {
    const ownerThreadId = overlap.reservation.ownerThreadId;
    if (checked.has(ownerThreadId)) continue;
    checked.add(ownerThreadId);
    const ownerShell = yield* threads
      .getThreadShell(ownerThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      ownerShell !== null &&
      (ownerShell.deletedAt !== null ||
        ownerShell.archivedAt !== null ||
        (yield* isCallerChild(ownerShell, callerId)))
    ) {
      ignored.add(ownerThreadId);
    }
  }
  return ignored;
});

const withOptionalReservationStore = Effect.fn("BuildHintHandlers.withOptionalReservationStore")(
  function* <A>(
    callerId: ThreadId,
    required: boolean,
    run: (
      teamScope: Effect.Success<ReturnType<typeof teamScratchpadScope>>,
    ) => Effect.Effect<
      A,
      OrchestratorMcpFailure,
      ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
    >,
  ) {
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathService = yield* Effect.serviceOption(Path.Path);
    if (Option.isNone(serverConfig) || Option.isNone(fileSystem) || Option.isNone(pathService)) {
      if (!required) return null;
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Team reservation store is unavailable in this environment.",
      });
    }
    const teamThreadId = yield* resolveTeamThreadId(callerId);
    if (teamThreadId === null) {
      if (!required) return null;
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The calling thread was not found.",
      });
    }
    return yield* teamScratchpadScope(teamThreadId).pipe(
      Effect.flatMap(run),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
      Effect.provideService(FileSystem.FileSystem, fileSystem.value),
      Effect.provideService(Path.Path, pathService.value),
    );
  },
);

const scanLiveBuildHints = Effect.fn("BuildHintHandlers.scanLiveBuildHints")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  callerId: ThreadId,
  trimmedPath: string,
  declared: ReadonlyArray<string>,
  callerRoots: ReadonlyArray<string>,
  resolveNativeIdentity: (candidatePath: string) => string | undefined,
  platform: NodeJS.Platform,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const listed = yield* threads
    .listProjectThreads({ includeSubagents: true })
    .pipe(Effect.mapError(unavailable));

  const hints: Array<{ link: string; title: string; status: string; root: string }> = [];

  for (const entry of listed) {
    if (entry.id === callerId) continue;

    const shell = yield* threads.getThreadShell(entry.id).pipe(Effect.orElseSucceed(() => null));
    if (shell === null || !isEligiblePeerShell(shell)) continue;
    if (yield* isCallerChild(shell, callerId)) continue;

    const candidates = yield* threadRootCandidates(shell);
    const overlap = yield* currentRunFileOverlap(
      shell,
      candidates,
      declared,
      callerRoots,
      resolveNativeIdentity,
      platform,
    );
    if (overlap === null) continue;

    const peerRootContext = buildRootMatcherContext(candidates, resolveNativeIdentity, platform);
    hints.push({
      link: McpInvocationContext.threadLinkFor(scope, shell.id, shell.title),
      title: shell.title,
      status: shell.status,
      root:
        pickMatchedRoot(trimmedPath, candidates) ??
        matchPathAgainstAllowedRoots(trimmedPath, peerRootContext).match?.canonicalRoot ??
        overlap,
    });
  }

  return hints;
});

const buildHint = Effect.fn("BuildHintHandlers.ec_build_hint")(function* (
  input: Tool.Parameters<typeof BuildHintToolkit.tools.ec_build_hint>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "Build hint");
  const callerId = threadScope.thread.threadId;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const resolveNativeIdentity = yield* WorkspaceNativePathIdentity;
  const pathService = yield* Effect.serviceOption(Path.Path);
  const defaultPlatform = HostProcess.Platform.defaultValue();
  const platform: NodeJS.Platform = Option.isSome(pathService)
    ? pathService.value.sep === "\\"
      ? "win32"
      : defaultPlatform === "win32"
        ? "linux"
        : defaultPlatform
    : defaultPlatform;
  const action = input.action ?? "check";

  const callerShell =
    action !== "check"
      ? yield* threads.getThreadShell(callerId).pipe(Effect.mapError(unavailable))
      : yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const callerRoots = callerShell === null ? [] : yield* threadRootCandidates(callerShell);

  if (action !== "check") {
    const role = yield* resolveCallerDelegatedRole(scope, threads, callerShell ?? undefined);
    if (role === "inspector" || role === "planner" || role === "reviewer") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `The delegated ${role} role cannot ${action} file reservations via ec_build_hint.`,
      });
    }

    if (action === "release") {
      const hasReservationId =
        input.reservationId !== undefined && input.reservationId.trim().length > 0;
      const rawPath = input.path?.trim() ?? "";
      let releaseRoot: string | undefined = rawPath.length > 0 ? rawPath : undefined;
      let releaseFiles = input.files;

      if (!hasReservationId && input.files !== undefined && input.files.length > 0) {
        const target = yield* resolveBuildHintTarget(
          input.path,
          input.files,
          callerRoots,
          resolveNativeIdentity,
          platform,
        );
        releaseRoot = target.path;
        releaseFiles = target.files;
      } else if (releaseRoot !== undefined && isAbsoluteBuildHintInput(releaseRoot)) {
        const rootContext = buildRootMatcherContext(callerRoots, resolveNativeIdentity, platform);
        const pathOutcome = matchPathAgainstAllowedRoots(releaseRoot, rootContext);
        releaseRoot =
          pathOutcome.match !== undefined
            ? pathOutcome.match.canonicalPath
            : normalizeBuildHintAbsolutePath(releaseRoot);
        if (releaseFiles !== undefined && releaseFiles.length > 0) {
          const canonicalFiles = canonicalizeBuildHintFilesForRoot(
            releaseRoot,
            releaseFiles,
            callerRoots,
            resolveNativeIdentity,
            platform,
          );
          if (canonicalFiles !== null) {
            releaseFiles = canonicalFiles;
          }
        }
      }

      const outcome = yield* withOptionalReservationStore(callerId, true, (teamScope) =>
        releaseTeamReservation(teamScope, {
          callerThreadId: callerId,
          reservationId: input.reservationId,
          root: releaseRoot,
          files: releaseFiles,
        }),
      );
      return {
        clear: true,
        hints: [],
        released: outcome!.released,
        reservation: outcome!.reservation,
      };
    }
  }

  const target = yield* resolveBuildHintTarget(
    input.path,
    input.files,
    callerRoots,
    resolveNativeIdentity,
    platform,
  );

  const hints = yield* scanLiveBuildHints(
    scope,
    callerId,
    target.path,
    target.declared,
    callerRoots,
    resolveNativeIdentity,
    platform,
  );

  if (action === "reserve") {
    const conflictMode = yield* resolveReservationConflictMode(callerShell);
    const existingOverlaps = yield* withOptionalReservationStore(callerId, true, (teamScope) =>
      findOverlappingTeamReservations(teamScope, {
        root: target.path,
        files: target.files,
        excludeOwnerThreadId: callerId,
      }),
    );
    const ignoreOwnerThreadIds = yield* resolveIgnoredReservationOwners(
      existingOverlaps ?? [],
      callerId,
    );
    const reserved = yield* withOptionalReservationStore(callerId, true, (teamScope) =>
      reserveTeamFiles(teamScope, {
        ownerThreadId: callerId,
        ownerLabel: callerShell?.title,
        checklistItemId: input.checklistItemId,
        reservationId: input.reservationId,
        root: target.path,
        files: target.files,
        mode: input.mode,
        conflictMode,
        ignoreOwnerThreadIds,
        ttlMinutes: input.ttlMinutes,
      }),
    );
    const peerReservations = yield* filterPeerReservations(reserved!.overlaps, callerId);
    return {
      clear: hints.length === 0 && peerReservations.length === 0,
      hints,
      reservation: reserved!.reservation,
      reservations: peerReservations,
    };
  }

  const overlaps = yield* withOptionalReservationStore(callerId, false, (teamScope) =>
    findOverlappingTeamReservations(teamScope, {
      root: target.path,
      files: target.files,
      excludeOwnerThreadId: callerId,
    }),
  );
  const peerReservations =
    overlaps === null ? [] : yield* filterPeerReservations(overlaps, callerId);

  return {
    clear: hints.length === 0 && peerReservations.length === 0,
    hints,
    ...(peerReservations.length > 0 || input.action === "check"
      ? { reservations: peerReservations }
      : {}),
  };
});

const handlers = {
  ec_build_hint: McpToolAccess.either(
    (input) => (input.action ?? "check") === "check",
    McpToolAccess.readsAsCaller((input) => buildHint(input)),
    McpToolAccess.actsAsCaller((input) => buildHint(input)),
  ),
} satisfies McpToolAccess.Handlers<typeof BuildHintToolkit.tools>;

export const layer = McpToolAccess.toLayer(BuildHintToolkit, handlers);
