import {
  OrchestratorMcpFailure,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { isAbsolutePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Tool } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { BuildHintToolkit } from "./tools.ts";

const MAX_LINEAGE_DEPTH = 8;

const LIVE_HINT_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const pathSeparatorFor = (normalized: string): "/" | "\\" =>
  normalized.includes("\\") ? "\\" : "/";

export const pathsOverlapForBuildHint = (buildPath: string, candidate: string): boolean => {
  const a = normalizeProjectPathForComparison(buildPath);
  const b = normalizeProjectPathForComparison(candidate);
  if (a === b) return true;
  const sep = pathSeparatorFor(a);
  const aPrefix = a.endsWith(sep) ? a : `${a}${sep}`;
  const bPrefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return b.startsWith(aPrefix) || a.startsWith(bPrefix);
};

export const pickMatchedRoot = (
  buildPath: string,
  candidates: ReadonlyArray<string>,
): string | null => {
  const overlapping = candidates.filter((candidate) => pathsOverlapForBuildHint(buildPath, candidate));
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

const buildHint = Effect.fn("BuildHintHandlers.ec_build_hint")(function* (
  input: Tool.Parameters<typeof BuildHintToolkit.tools.ec_build_hint>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "Build hint");
  const callerId = threadScope.thread.threadId;

  const trimmed = input.path.trim();
  if (trimmed.length === 0 || !isAbsolutePath(trimmed)) {
    return yield* invalidRequest("Build hint path must be an absolute path.");
  }

  const threads = yield* ThreadManagementService.ThreadManagementService;
  const listed = yield* threads
    .listProjectThreads({ includeSubagents: true })
    .pipe(Effect.mapError(unavailable));

  const hints: Array<{ link: string; title: string; status: string; root: string }> = [];

  for (const entry of listed) {
    if (entry.id === callerId) continue;

    const shell = yield* threads.getThreadShell(entry.id).pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) continue;
    if (!LIVE_HINT_STATUSES.has(shell.status)) continue;
    if (yield* isCallerChild(shell, callerId)) continue;

    const candidates = yield* threadRootCandidates(shell);
    const matchedRoot = pickMatchedRoot(trimmed, candidates);
    if (matchedRoot === null) continue;

    hints.push({
      link: McpInvocationContext.threadLinkFor(scope, shell.id, shell.title),
      title: shell.title,
      status: shell.status,
      root: matchedRoot,
    });
  }

  return { clear: hints.length === 0, hints };
});

const handlers = {
  ec_build_hint: McpToolAccess.readsAsCaller((input) => buildHint(input)),
} satisfies McpToolAccess.Handlers<typeof BuildHintToolkit.tools>;

export const layer = McpToolAccess.toLayer(BuildHintToolkit, handlers);