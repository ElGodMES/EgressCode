import {
  type OrchestrationV2FileReservation,
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type ReservationConflictMode,
  type ThreadId,
} from "@egresscode/contracts";
import {
  isAbsolutePath,
  normalizeProjectPathForComparison,
  resolveWorkspaceFilePath,
} from "@egresscode/shared/path";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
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
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { BuildHintToolkit } from "./tools.ts";

const MAX_LINEAGE_DEPTH = 8;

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

const resolveHintPath = (base: string, entry: string): string | null => {
  const trimmed = entry.trim();
  if (trimmed.length === 0 || trimmed.startsWith("~")) return null;
  return isAbsolutePath(trimmed) ? trimmed : resolveWorkspaceFilePath(trimmed, base);
};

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

const declaredBuildHintFiles = (input: unknown): ReadonlyArray<string> => {
  if (typeof input !== "object" || input === null) return [];
  const action = stringField(input, "action");
  if (action !== null && action !== "check") return [];
  const base = stringField(input, "path");
  const files = Reflect.get(input, "files");
  if (base === null || !isAbsolutePath(base) || !Array.isArray(files)) return [];
  const resolved: string[] = [];
  for (const entry of files) {
    if (typeof entry !== "string") continue;
    const path = resolveHintPath(base, entry);
    if (path !== null) resolved.push(path);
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

const resolveLaunchBoundRoot = Effect.fn("BuildHintHandlers.resolveLaunchBoundRoot")(function* (
  initialShell: OrchestrationV2ThreadShell,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let shell = initialShell;
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    if (shell.worktreePath !== null && isAbsolutePath(shell.worktreePath)) {
      return shell.worktreePath;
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
            root: root !== undefined && root.length > 0 && isAbsolutePath(root) ? root : null,
          };
        }
      }
      if (bound !== null) {
        if (bound.root !== null) return bound.root;
        break;
      }
    }
    const parentId = workspaceLineageParentId(shell);
    if (parentId === null) break;
    const parentShell = yield* threads
      .getThreadShell(parentId)
      .pipe(Effect.orElseSucceed(() => null));
    if (parentShell === null || parentShell.deletedAt !== null) break;
    shell = parentShell;
  }
  return null;
});

const isCallerChild = Effect.fn("BuildHintHandlers.isCallerChild")(function* (
  shell: OrchestrationV2ThreadShell,
  callerId: ThreadId,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let current: OrchestrationV2ThreadShell | null = shell;
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH && current !== null; depth += 1) {
    const parentId = parentThreadIdForChildWalk(current);
    if (parentId === null) return false;
    if (parentId === callerId) return true;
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
  const add = (value: string | null | undefined) => {
    if (value === null || value === undefined) return;
    const trimmed = value.trim();
    if (trimmed.length === 0 || !isAbsolutePath(trimmed)) return;
    candidates.push(trimmed);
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
          files: declaredBuildHintFiles(item.input),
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

  for (const path of accessed) {
    const resolved = isAbsolutePath(path)
      ? [path]
      : roots.flatMap((root) => {
          const resolvedPath = resolveHintPath(root, path);
          return resolvedPath === null ? [] : [resolvedPath];
        });
    for (const candidate of resolved) {
      const normalized = normalizeProjectPathForComparison(candidate);
      if (declared.some((entry) => declaredCoversPath(entry, normalized))) return candidate;
    }
  }
  for (const path of activeFootprints) {
    const normalized = normalizeProjectPathForComparison(path);
    if (declared.some((entry) => footprintsOverlap(entry, normalized))) return path;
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

const resolveReservationConflictMode = Effect.fn("BuildHintHandlers.resolveReservationConflictMode")(
  function* (callerShell: OrchestrationV2ThreadShell | null) {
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
  },
);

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
    const overlap = yield* currentRunFileOverlap(shell, candidates, declared);
    if (overlap === null) continue;

    hints.push({
      link: McpInvocationContext.threadLinkFor(scope, shell.id, shell.title),
      title: shell.title,
      status: shell.status,
      root: pickMatchedRoot(trimmedPath, candidates) ?? overlap,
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
  const action = input.action ?? "check";

  if (action !== "check") {
    const callerShell = yield* threads.getThreadShell(callerId).pipe(Effect.mapError(unavailable));
    const role = yield* resolveCallerDelegatedRole(scope, threads, callerShell ?? undefined);
    if (role === "inspector" || role === "planner") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `The delegated ${role} role cannot ${action} file reservations via ec_build_hint.`,
      });
    }

    if (action === "release") {
      const outcome = yield* withOptionalReservationStore(callerId, true, (teamScope) =>
        releaseTeamReservation(teamScope, {
          callerThreadId: callerId,
          reservationId: input.reservationId,
          root: input.path,
          files: input.files,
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

  const trimmed = input.path?.trim() ?? "";
  if (trimmed.length === 0 || !isAbsolutePath(trimmed)) {
    return yield* invalidRequest("Build hint path must be an absolute path.");
  }
  if (input.files === undefined || input.files.length === 0) {
    return yield* invalidRequest("Pass at least one entry in 'files'.");
  }

  const declared: string[] = [];
  for (const entry of input.files) {
    const resolved = resolveHintPath(trimmed, entry);
    if (resolved === null) {
      return yield* invalidRequest("Build hint files must be file or folder paths.");
    }
    declared.push(normalizeProjectPathForComparison(resolved));
  }

  const hints = yield* scanLiveBuildHints(scope, callerId, trimmed, declared);

  if (action === "reserve") {
    const callerShell = yield* threads
      .getThreadShell(callerId)
      .pipe(Effect.orElseSucceed(() => null));
    const conflictMode = yield* resolveReservationConflictMode(callerShell);
    const existingOverlaps = yield* withOptionalReservationStore(callerId, true, (teamScope) =>
      findOverlappingTeamReservations(teamScope, {
        root: trimmed,
        files: input.files!,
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
        root: trimmed,
        files: input.files!,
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
      root: trimmed,
      files: input.files!,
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
