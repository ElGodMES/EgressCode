import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { GitCommandError, type VcsCreateWorktreeResult } from "@egresscode/contracts";
import {
  buildDelegatedWorktreeBranchCandidate,
  buildDelegatedWorktreeBranchName,
  DELEGATED_WORKTREE_BRANCH_MAX_ATTEMPTS,
  guardWindowsReservedPathSegments,
  isTemporaryWorktreeBranch,
  WORKTREE_BRANCH_PREFIX,
} from "@egresscode/shared/git";
import { isAbsolutePath, normalizeProjectPathForComparison } from "@egresscode/shared/path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  hasPreinjectedWorkspaceContextTag,
  HOST_ENVIRONMENT_GUIDANCE,
  PLANNER_PROMPT_MARKER,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PREINJECTED_STANDING_CHILD_PREAMBLE,
  PREINJECTED_TEAM_GUIDANCE,
  READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_STANDING_CHILD_PREAMBLE,
  STANDING_CHILD_PREAMBLE,
  resolveSpecialistRoleId,
  splitLeadingHostEnvironment,
  taskPrompt,
  usesReadOnlyStandingPreamble,
} from "./delegatedTaskModes.ts";

const CONVENTIONAL_DEFAULT_BRANCHES = ["main", "master"] as const;
const MAX_REMOTE_HEAD_REFRESH_ATTEMPTS = 3;
const fallbackFsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

export type CandidateRefContentionReason =
  | "candidate_ref_exists"
  | "candidate_nested_ref_exists"
  | "candidate_ref_locked"
  | "candidate_checked_out_in_worktree";

const GENERATED_DELEGATED_TITLE_PREFIXES = [
  /^before editing, call ec_lesson_read\b/i,
  /^sim memory:/i,
  /^branch & worktree isolation:/i,
  /^act as the .+ sub-agent for this task\b/i,
  /^complete only the delegated task\b/i,
  /^workspace context is pre-injected\b/i,
  /^<preinjected_workspace_context\b/i,
  /^<role_brief\b/i,
] as const;

const HISTORICAL_TASK_GUIDANCE = [
  "Complete only the delegated task.",
  "Complete only the delegated task. Do not inspect unrelated files.",
] as const;

// Frozen verbatim from c544028d independently of current prompt defaults for slug extraction only.
const HISTORICAL_STANDING_CHILD_PREAMBLE =
  "SIM memory: reuse or adapt lessons only when evidence supports them. For recurring corrections, record cause, rationale, prediction, observation, model and domain through the authorized lesson tools. Promotion to global memory is manual; reviewers and read-only roles must not write, revise, or promote memory. Branch & Worktree Isolation: never edit or commit on master/main in a shared checkout. Before edits or builds, code-changing tasks must use an ec/<task-slug> branch and isolated git worktree off master/main (unless assigned a shared sequential checkout), verify there, and merge after review passes. Read AGENTS.md and ec_lesson_read for the task root, or the thread workspace if none is named. Read only a matching SKILL.md body when needed. Follow the assigned role and file scope. Do not edit files, start builds, or mutate team state unless the role permits it.";

const HISTORICAL_PREINJECTED_STANDING_CHILD_PREAMBLE =
  "SIM memory: reuse or adapt lessons only when evidence supports them. For recurring corrections, record cause, rationale, prediction, observation, model and domain through the authorized lesson tools. Promotion to global memory is manual; reviewers and read-only roles must not write, revise, or promote memory. Branch & Worktree Isolation: never edit or commit on master/main in a shared checkout. Before edits or builds, code-changing tasks must use an ec/<task-slug> branch and isolated git worktree off master/main (unless assigned a shared sequential checkout), verify there, and merge after review passes. Use the pre-injected workspace context. Read more only for a truncated section, a needed matching SKILL.md body, or a different root. Follow the assigned role and file scope. Do not edit files, start builds, or mutate team state unless the role permits it.";

const HISTORICAL_READ_ONLY_STANDING_CHILD_PREAMBLE =
  "Branch & Worktree Isolation: never edit or commit on master/main in a shared checkout. Before edits or builds, code-changing tasks must use an ec/<task-slug> branch and isolated git worktree off master/main (unless assigned a shared sequential checkout), verify there, and merge after review passes. SIM memory is read-only for this role: use lessons when evidence supports them, but do not write, revise, or promote memory. Read AGENTS.md and ec_lesson_read for the task root, or the thread workspace if none is named. Read only a matching SKILL.md body when needed. Follow the assigned role and file scope. Do not edit files or start builds.";

const HISTORICAL_READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE =
  "Branch & Worktree Isolation: never edit or commit on master/main in a shared checkout. Before edits or builds, code-changing tasks must use an ec/<task-slug> branch and isolated git worktree off master/main (unless assigned a shared sequential checkout), verify there, and merge after review passes. SIM memory is read-only for this role: use lessons when evidence supports them, but do not write, revise, or promote memory. Use the pre-injected workspace context. Read more only for a truncated section, a needed matching SKILL.md body, or a different root. Follow the assigned role and file scope. Do not edit files or start builds.";

export class DelegatedWorktreeError extends Schema.TaggedError<DelegatedWorktreeError>()(
  "DelegatedWorktreeError",
  {
    code: Schema.Literals([
      "invalid_base_ref",
      "remote_discovery_failed",
      "remote_fetch_failed",
      "remote_default_not_found",
      "ref_namespace_conflict",
      "branch_allocation_exhausted",
      "worktree_inspection_failed",
      "worktree_path_conflict",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type DelegatedWorktreeBaseGit = Pick<
  GitVcsDriver.GitVcsDriver["Service"],
  "resolveCommit" | "resolveDefaultBranchName" | "fetchWorktreeBaseCommit" | "execute"
>;

export type DelegatedWorktreeCreateGit = {
  readonly createWorktree: GitVcsDriver.GitVcsDriver["Service"]["createWorktree"];
  readonly execute?: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly hasCommit?: (input: {
    readonly cwd: string;
    readonly refName: string;
  }) => Effect.Effect<boolean, GitCommandError>;
};

export interface ResolveDelegatedWorktreeBaseInput {
  readonly cwd: string;
  readonly explicitBaseRef?: string | null | undefined;
  /** Optional checkout cwd where explicitBaseRef is resolved before verifying it in cwd. */
  readonly explicitBaseCwd?: string | null | undefined;
  /** When true, explicitBaseRef must resolve to a commit whose object ID equals explicitBaseRef (case-insensitively). */
  readonly requireExactCommitId?: boolean | undefined;
}

export interface ResolvedDelegatedWorktreeBase {
  readonly baseRef: string;
  readonly baseSha: string;
  readonly baseRefName: string;
  readonly startFromOrigin: boolean;
  readonly source: "explicit" | "remote_default" | "local_default" | "head_fallback";
  readonly remoteName?: string | undefined;
  readonly defaultBranch?: string | undefined;
}

export interface CreateDelegatedWorktreeInput {
  readonly cwd: string;
  readonly startRef: string;
  readonly baseRefName?: string | undefined;
  readonly baseBranch: string;
  readonly path?: string | null | undefined;
  readonly maxAttempts?: number | undefined;
  readonly createOptions?:
    | ((candidateBranch: string) => GitVcsDriver.CreateWorktreeOptions | undefined)
    | undefined;
}

export interface CreatedDelegatedWorktree {
  readonly worktree: VcsCreateWorktreeResult;
  readonly branch: string;
  readonly attempts: number;
}

export interface ProvisionDelegatedWorktreeInput extends ResolveDelegatedWorktreeBaseInput {
  readonly title?: string | null | undefined;
  readonly task?: string | null | undefined;
  readonly maxSlugLength?: number | undefined;
  readonly fallbackToken?: string | undefined;
  readonly path?: string | null | undefined;
  readonly maxAttempts?: number | undefined;
  readonly createOptions?:
    | ((candidateBranch: string) => GitVcsDriver.CreateWorktreeOptions | undefined)
    | undefined;
}

export interface ProvisionedDelegatedWorktree extends CreatedDelegatedWorktree {
  readonly base: ResolvedDelegatedWorktreeBase;
}

function formatEcRefNamespaceConflictMessage(requestedBranch: string): string {
  return `Cannot create delegated worktree branch "${requestedBranch}" because local ref "refs/heads/${WORKTREE_BRANCH_PREFIX}" already exists and blocks "${WORKTREE_BRANCH_PREFIX}/*" branches. Rename or delete the "${WORKTREE_BRANCH_PREFIX}" branch (for example: git branch -m ${WORKTREE_BRANCH_PREFIX} ${WORKTREE_BRANCH_PREFIX}-backup) and retry.`;
}

function formatAncestorRefNamespaceConflictMessage(
  requestedBranch: string,
  blockingPrefix: string,
): string {
  return `Cannot create delegated worktree branch "${requestedBranch}" because local ref "refs/heads/${blockingPrefix}" already exists and blocks "${blockingPrefix}/*" branches. Rename or delete the "${blockingPrefix}" branch (for example: git branch -m ${blockingPrefix} ${blockingPrefix}-backup) and retry.`;
}

export function isDelegatedWorktreeBranchRef(refName: string): boolean {
  const trimmed = refName.trim();
  return trimmed.startsWith(`${WORKTREE_BRANCH_PREFIX}/`) && !isTemporaryWorktreeBranch(trimmed);
}

export function guardDelegatedWorktreeBranchRef(refName: string): string {
  return guardWindowsReservedPathSegments(refName.trim());
}

const teamStateHeaders = [
  ...Object.values(PREINJECTED_TEAM_GUIDANCE),
  "Team state is included below. Read ec_checklist or ec_scratchpad again when you need updated or omitted entries.",
];

function recoverContextTask(text: string, trailingPreamble: boolean) {
  let body = text;
  const hostGuidance = HOST_ENVIRONMENT_GUIDANCE + "\n\n";
  if (body.startsWith(hostGuidance)) {
    const afterGuidance = body.slice(hostGuidance.length);
    const { hostEnvironment } = splitLeadingHostEnvironment(afterGuidance);
    if (hostEnvironment && afterGuidance.startsWith("\n\n", hostEnvironment.length)) {
      body = afterGuidance.slice(hostEnvironment.length + 2);
    }
  }

  const workspaceGuidance = PREINJECTED_ROOT_CONTEXT_GUIDANCE + "\n\n";
  if (trailingPreamble && body.startsWith(workspaceGuidance)) {
    const afterGuidance = body.slice(workspaceGuidance.length);
    const workspace =
      /^<preinjected_workspace_context(?:\s[^>\n]*)?(?:\/>|(?<!\/)>[\s\S]*?\n<\/preinjected_workspace_context>)\n\n/.exec(
        afterGuidance,
      );
    if (workspace) {
      body = afterGuidance.slice(workspace[0].length);
      const header = teamStateHeaders.find((line) => body.startsWith(line + "\n\n"));
      if (header) {
        const afterHeader = body.slice(header.length + 2);
        const state =
          /^<preinjected_team_state(?:\s[^>\n]*)?(?:\/>|(?<!\/)>[\s\S]*?\n<\/preinjected_team_state>)\n\n/.exec(
            afterHeader,
          );
        if (state) body = afterHeader.slice(state[0].length);
      }
      // A rootless workspace supplied through options selects this layout. A rooted
      // tag anywhere in the literal task would independently select the same layout.
      if (!hasPreinjectedWorkspaceContextTag(text)) return { task: body };
    }
  }
  return body !== text && body.startsWith("<handoff_context ")
    ? { task: text, handoffCandidate: body }
    : { task: text };
}

function matchPreinjectedTask(
  body: string,
  headerLength: number,
  toolMap: string | undefined,
  preinjectedStandingPreamble: string,
) {
  const preamble = "\n\n" + preinjectedStandingPreamble;
  // The configured brief can quote the preamble after the formatter's own boundary.
  let end = body.lastIndexOf(preamble);
  while (end >= headerLength) {
    const tail = body.slice(end + preamble.length);
    if (tail === "" || /^\n\n<role_brief>\n[\s\S]*\n<\/role_brief>$/.test(tail)) break;
    if (end === headerLength) return undefined;
    end = body.lastIndexOf(preamble, end - 1);
  }
  if (end < headerLength) return undefined;

  let contextStart = headerLength;
  // Only a mandatory tool map delimits the end of an unframed role brief.
  if (toolMap) {
    const afterHeader = body.slice(headerLength, end);
    const mapStart = ("\n\n" + afterHeader).indexOf("\n\n" + toolMap);
    if (mapStart < 0) return undefined;
    contextStart += mapStart + toolMap.length;
  }
  const text = body.slice(contextStart, end);
  const recovered = recoverContextTask(text, true);
  if (recovered.task === text && !hasPreinjectedWorkspaceContextTag(text)) return undefined;
  return { contextStart, end, recovered };
}

export function stripRecordedDelegatedHandoff(
  task: string,
  firstHandoffTaskId: string,
  body = task,
): string {
  const handoff = /^<handoff_context chars="(\d+)">\n/.exec(body);
  if (handoff && body.startsWith(`### Handoff (${firstHandoffTaskId})\n`, handoff[0].length)) {
    const end = handoff[0].length + Number(handoff[1]);
    const closing = "\n</handoff_context>\n\n";
    if (body.startsWith(closing, end)) return body.slice(end + closing.length);
  }
  return task;
}

/**
 * Extracts the human title or unwrapped task body when a subagent thread title
 * was truncated from a standing delegation preamble.
 */
export function extractDelegatedTaskTextForSlug(input: {
  readonly title?: string | null | undefined;
  readonly task?: string | null | undefined;
}): {
  readonly title?: string | undefined;
  readonly task?: string | undefined;
  readonly handoffCandidate?: string | undefined;
} {
  const trimmedTitle = input.title?.trim();
  const isGeneratedPreambleTitle =
    trimmedTitle !== undefined &&
    GENERATED_DELEGATED_TITLE_PREFIXES.some((pattern) => pattern.test(trimmedTitle));
  if (trimmedTitle !== undefined && trimmedTitle.length > 0 && !isGeneratedPreambleTitle) {
    return {
      title: trimmedTitle,
      ...(input.task === undefined || input.task === null ? {} : { task: input.task }),
    };
  }
  const rawTask = input.task?.trim();
  if (rawTask === undefined || rawTask.length === 0) {
    return trimmedTitle !== undefined && trimmedTitle.length > 0 ? { title: trimmedTitle } : {};
  }
  const plannerPrefix = PLANNER_PROMPT_MARKER + "\n\n";
  const body = rawTask.startsWith(plannerPrefix + "Act as the planner sub-agent for this task.\n\n")
    ? rawTask.slice(plannerPrefix.length)
    : rawTask;
  const roleHeader = /^Act as the ([^\n]+) sub-agent for this task\.\n\n/i.exec(body);
  const role = roleHeader?.[1]?.toLowerCase();
  const specialist = resolveSpecialistRoleId(role);
  const writablePairs: ReadonlyArray<readonly [string, string]> = [
    [STANDING_CHILD_PREAMBLE, PREINJECTED_STANDING_CHILD_PREAMBLE],
    [HISTORICAL_STANDING_CHILD_PREAMBLE, HISTORICAL_PREINJECTED_STANDING_CHILD_PREAMBLE],
  ];
  const readOnlyPairs: ReadonlyArray<readonly [string, string]> = [
    [READ_ONLY_STANDING_CHILD_PREAMBLE, READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE],
    [
      HISTORICAL_READ_ONLY_STANDING_CHILD_PREAMBLE,
      HISTORICAL_READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
    ],
  ];
  const isReadOnly = usesReadOnlyStandingPreamble(role);
  const preamblePairs: ReadonlyArray<readonly [string, string]> =
    role === undefined
      ? [...writablePairs, ...readOnlyPairs]
      : isReadOnly
        ? readOnlyPairs
        : writablePairs;

  // Format an empty task once with the current standing preamble to extract the role's
  // exact tool paragraph. An arbitrary role brief can quote a different list before it.
  const currentStanding = isReadOnly ? READ_ONLY_STANDING_CHILD_PREAMBLE : STANDING_CHILD_PREAMBLE;
  const emptyPrompt =
    role === "planner"
      ? taskPrompt({ role: "planner", task: "" })
      : specialist && taskPrompt({ title: specialist, task: "" });
  const toolMap = emptyPrompt?.split(currentStanding + "\n\n")[1];
  const headerLength = roleHeader?.[0].length ?? 0;

  let bestPreinjected: ReturnType<typeof matchPreinjectedTask> | undefined;
  for (const [, preinjectedStandingPreamble] of preamblePairs) {
    const match = matchPreinjectedTask(body, headerLength, toolMap, preinjectedStandingPreamble);
    if (match && (!bestPreinjected || match.end > bestPreinjected.end)) {
      bestPreinjected = match;
    }
  }

  let earliestOrdinary:
    | {
        readonly ordinaryStart: number;
        readonly recovered: {
          readonly task: string;
          readonly handoffCandidate?: string | undefined;
        };
      }
    | undefined;
  for (const [standingPreamble] of preamblePairs) {
    const preamble = standingPreamble + "\n\n";
    // A configured role can insert arbitrary paragraphs before the standing preamble.
    const start = roleHeader ? body.indexOf("\n\n" + preamble) : -1;
    const ordinaryStart = body.startsWith(preamble) ? 0 : start >= 0 ? start + 2 : -1;
    if (ordinaryStart < 0) continue;
    const afterPreamble = body.slice(ordinaryStart + preamble.length);
    const afterBrief = afterPreamble.replace(/^<role_brief>\n[\s\S]*?\n<\/role_brief>\n\n/, "");
    const hasTools = toolMap !== undefined && afterBrief.startsWith(toolMap);
    const recovered = recoverContextTask(
      hasTools ? afterBrief.slice(toolMap.length) : afterPreamble,
      false,
    );
    // A rooted tag in the task selects the trailing layout. Injected context can
    // also precede a literal standing preamble quoted inside that layout.
    if (
      (toolMap === undefined || hasTools) &&
      (!bestPreinjected ||
        (!hasPreinjectedWorkspaceContextTag(recovered.task) &&
          ordinaryStart <= bestPreinjected.contextStart))
    ) {
      let resolved = recovered;
      if (!hasTools && afterBrief !== afterPreamble) {
        const candidate = recoverContextTask(afterBrief, false);
        const handoff = candidate.handoffCandidate ?? candidate.task;
        if (handoff.startsWith("<handoff_context ")) {
          resolved = { task: recovered.task, handoffCandidate: handoff };
        }
      }
      if (!earliestOrdinary || ordinaryStart < earliestOrdinary.ordinaryStart) {
        earliestOrdinary = { ordinaryStart, recovered: resolved };
      }
    }
  }
  if (earliestOrdinary) return earliestOrdinary.recovered;
  if (bestPreinjected) return bestPreinjected.recovered;
  if (roleHeader) {
    const afterHeader = body.slice(roleHeader[0].length);
    const guidance = HISTORICAL_TASK_GUIDANCE.find((paragraph) =>
      afterHeader.startsWith(paragraph + "\n\n"),
    );
    return { task: guidance ? afterHeader.slice(guidance.length + 2) : afterHeader };
  }
  return { task: rawTask };
}

interface ParsedRemoteHeadAdvertisement {
  readonly symrefBranch: string | null;
  readonly headCommitSha: string | null;
}

function parseLsRemoteHeadAdvertisement(stdout: string): ParsedRemoteHeadAdvertisement {
  let symrefBranch: string | null = null;
  let headCommitSha: string | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const symrefMatch = /^ref:\s+refs\/heads\/(.+?)\tHEAD$/.exec(line);
    if (symrefMatch !== null) {
      const branch = symrefMatch[1]?.trim();
      if (branch !== undefined && branch.length > 0) {
        symrefBranch = branch;
      }
      continue;
    }
    const shaMatch = /^([0-9a-f]{40,64})\tHEAD$/i.exec(line);
    if (shaMatch?.[1] !== undefined) {
      headCommitSha = shaMatch[1];
    }
  }
  return { symrefBranch, headCommitSha };
}

const isGitCommandError = Schema.is(GitCommandError);

const probePrimaryRemoteName = Effect.fn("delegatedWorktree.probePrimaryRemoteName")(function* (
  git: Pick<DelegatedWorktreeBaseGit, "execute">,
  cwd: string,
) {
  const result = yield* git
    .execute({
      operation: "delegatedWorktree.listRemotes",
      cwd,
      args: ["remote"],
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorktreeError({
            code: "remote_discovery_failed",
            detail: `Failed to inspect git remotes in "${cwd}": ${cause.detail}.`,
            cause,
          }),
      ),
    );
  const remotes = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (remotes.length === 0) {
    return null;
  }
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
});

const readConfiguredLocalDefaultBranch = Effect.fn(
  "delegatedWorktree.readConfiguredLocalDefaultBranch",
)(function* (git: Pick<DelegatedWorktreeBaseGit, "execute">, cwd: string) {
  const result = yield* git
    .execute({
      operation: "delegatedWorktree.readInitDefaultBranch",
      cwd,
      args: ["config", "--get", "init.defaultBranch"],
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorktreeError({
            code: "remote_discovery_failed",
            detail: `Failed to read git config init.defaultBranch in "${cwd}": ${cause.detail}.`,
            cause,
          }),
      ),
    );
  if (result.exitCode === 0) {
    const branch = result.stdout.trim().replace(/^refs\/heads\//, "");
    return branch.length > 0 ? branch : null;
  }
  if (result.exitCode === 1) {
    return null;
  }
  return yield* new DelegatedWorktreeError({
    code: "remote_discovery_failed",
    detail: `Failed to read git config init.defaultBranch in "${cwd}": ${result.stderr.trim() || `git config exited with status ${result.exitCode}`}.`,
  });
});

const hasCandidateRefLock = Effect.fn("delegatedWorktree.hasCandidateRefLock")(function* (
  git: Pick<DelegatedWorktreeCreateGit, "execute">,
  cwd: string,
  candidateBranch: string,
) {
  if (git.execute === undefined) {
    return false;
  }
  const lockPathResult = yield* git.execute({
    operation: "delegatedWorktree.resolveCandidateRefLockPath",
    cwd,
    args: ["rev-parse", "--git-path", `refs/heads/${candidateBranch}.lock`],
    allowNonZeroExit: true,
  });
  if (lockPathResult.exitCode !== 0) {
    return false;
  }
  const rawLockPath = lockPathResult.stdout.trim();
  if (rawLockPath.length === 0) {
    return false;
  }
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  if (Option.isSome(fsOption) && Option.isSome(pathOption)) {
    return yield* fsOption.value
      .exists(pathOption.value.resolve(cwd, rawLockPath))
      .pipe(Effect.orElseSucceed(() => false));
  }
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs.exists(path.resolve(cwd, rawLockPath)).pipe(Effect.orElseSucceed(() => false));
  }).pipe(Effect.provide(fallbackFsLayer));
});

const isCandidateCheckedOutInWorktree = Effect.fn(
  "delegatedWorktree.isCandidateCheckedOutInWorktree",
)(function* (
  git: Pick<DelegatedWorktreeCreateGit, "execute">,
  cwd: string,
  candidateBranch: string,
) {
  if (git.execute === undefined) {
    return false;
  }
  const result = yield* git.execute({
    operation: "delegatedWorktree.checkCandidateWorktree",
    cwd,
    args: ["worktree", "list", "--porcelain"],
    allowNonZeroExit: true,
  });
  if (result.exitCode !== 0) {
    return false;
  }
  const expectedBranchLine = `branch refs/heads/${candidateBranch}`;
  return result.stdout.split(/\r?\n/).some((line) => line.trim() === expectedBranchLine);
});

const classifyCandidateRefContention = Effect.fn(
  "delegatedWorktree.classifyCandidateRefContention",
)(function* (
  git: Pick<DelegatedWorktreeCreateGit, "execute" | "hasCommit">,
  cwd: string,
  candidateBranch: string,
  error: GitCommandError,
): Effect.fn.Return<CandidateRefContentionReason | null, GitCommandError> {
  if (yield* hasExactLocalRef(git, cwd, `refs/heads/${candidateBranch}`)) {
    return "candidate_ref_exists";
  }
  if (git.execute !== undefined) {
    const nestedResult = yield* git.execute({
      operation: "delegatedWorktree.checkNestedLocalRef",
      cwd,
      args: ["for-each-ref", "--count=1", "--format=%(refname)", `refs/heads/${candidateBranch}/`],
      allowNonZeroExit: true,
    });
    if (nestedResult.exitCode === 0 && nestedResult.stdout.trim().length > 0) {
      return "candidate_nested_ref_exists";
    }
    if (yield* hasCandidateRefLock(git, cwd, candidateBranch)) {
      return "candidate_ref_locked";
    }
    if (
      error.reason === "branch_checked_out_in_worktree" &&
      (yield* isCandidateCheckedOutInWorktree(git, cwd, candidateBranch))
    ) {
      return "candidate_checked_out_in_worktree";
    }
  }
  return null;
});

const hasExactLocalRef = Effect.fn("delegatedWorktree.hasExactLocalRef")(function* (
  git: Pick<DelegatedWorktreeCreateGit, "execute" | "hasCommit">,
  cwd: string,
  refName: string,
) {
  if (git.execute !== undefined) {
    const result = yield* git.execute({
      operation: "delegatedWorktree.verifyLocalRef",
      cwd,
      args: ["show-ref", "--verify", "--quiet", "--", refName],
      allowNonZeroExit: true,
    });
    if (result.exitCode === 0) {
      return true;
    }
    if (result.exitCode === 1) {
      return false;
    }
    return yield* new GitCommandError({
      operation: "delegatedWorktree.verifyLocalRef",
      command: `git show-ref --verify --quiet -- ${refName}`,
      cwd,
      exitCode: result.exitCode,
      detail: result.stderr.trim() || `git show-ref exited with status ${result.exitCode}`,
    });
  }
  if (git.hasCommit !== undefined) {
    return yield* git.hasCommit({ cwd, refName });
  }
  return false;
});

const findBlockingAncestorBranchPrefix = Effect.fn(
  "delegatedWorktree.findBlockingAncestorBranchPrefix",
)(function* (
  git: Pick<DelegatedWorktreeCreateGit, "execute" | "hasCommit">,
  cwd: string,
  branchName: string,
) {
  const segments = branchName.split("/").filter((segment) => segment.length > 0);
  for (let i = 1; i < segments.length; i += 1) {
    const prefix = segments.slice(0, i).join("/");
    if (yield* hasExactLocalRef(git, cwd, `refs/heads/${prefix}`)) {
      return prefix;
    }
  }
  return null;
});

const checkLocalRefPresence = Effect.fn("delegatedWorktree.checkLocalRefPresence")(function* (
  git: Pick<DelegatedWorktreeBaseGit, "execute">,
  cwd: string,
  refName: string,
): Effect.fn.Return<"present" | "missing", DelegatedWorktreeError> {
  const result = yield* git
    .execute({
      operation: "delegatedWorktree.checkLocalRefExists",
      cwd,
      args: ["show-ref", "--exists", "--", refName],
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorktreeError({
            code: "invalid_base_ref",
            detail: `Failed to inspect local ref "${refName}" in "${cwd}": ${cause.detail}.`,
            cause,
          }),
      ),
    );
  if (result.exitCode === 0) {
    return "present";
  }
  if (result.exitCode === 2) {
    return "missing";
  }
  // Git < 2.43 lacks `show-ref --exists` and exits 129 with usage text.
  if (result.exitCode === 129 && /\bexists\b|usage:/i.test(result.stderr)) {
    const revParse = yield* git
      .execute({
        operation: "delegatedWorktree.checkLocalRefFallback",
        cwd,
        args: ["rev-parse", "--verify", "--end-of-options", `${refName}^{commit}`],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new DelegatedWorktreeError({
              code: "invalid_base_ref",
              detail: `Failed to inspect local ref "${refName}" in "${cwd}": ${cause.detail}.`,
              cause,
            }),
        ),
      );
    if (revParse.exitCode === 0) {
      return "present";
    }
    const forEach = yield* git
      .execute({
        operation: "delegatedWorktree.listLocalRefFallback",
        cwd,
        args: ["for-each-ref", "--format=%(refname)", "--", refName],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new DelegatedWorktreeError({
              code: "invalid_base_ref",
              detail: `Failed to inspect local ref "${refName}" in "${cwd}": ${cause.detail}.`,
              cause,
            }),
        ),
      );
    const listedRefs = forEach.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const hasExactRef = listedRefs.some((listed) => listed === refName);
    if (
      forEach.exitCode === 0 &&
      forEach.stdoutTruncated !== true &&
      !hasExactRef &&
      forEach.stderr.trim().length === 0 &&
      !/warning:\s+ignoring\s+(?:broken ref|dangling symref)|bad ref/i.test(revParse.stderr)
    ) {
      return "missing";
    }
    return yield* new DelegatedWorktreeError({
      code: "invalid_base_ref",
      detail: `Local ref "${refName}" in "${cwd}" is unreadable or corrupt: ${revParse.stderr.trim() || forEach.stderr.trim() || `git rev-parse exited with status ${revParse.exitCode}`}.`,
    });
  }
  return yield* new DelegatedWorktreeError({
    code: "invalid_base_ref",
    detail: `Local ref "${refName}" in "${cwd}" is unreadable or corrupt: ${result.stderr.trim() || `git show-ref --exists exited with status ${result.exitCode}`}.`,
  });
});

export const resolveDelegatedWorktreeBase = Effect.fn("delegatedWorktree.resolveBase")(function* (
  git: DelegatedWorktreeBaseGit,
  input: ResolveDelegatedWorktreeBaseInput,
) {
  const explicitBase = input.explicitBaseRef?.trim();
  if (
    input.requireExactCommitId === true &&
    (explicitBase === undefined || explicitBase.length === 0)
  ) {
    return yield* new DelegatedWorktreeError({
      code: "invalid_base_ref",
      detail: `Explicit base commit ID is required in "${input.cwd}", but explicitBaseRef was empty or absent.`,
    });
  }
  if (explicitBase !== undefined && explicitBase.length > 0) {
    const lookupCwd = input.explicitBaseCwd?.trim() || input.cwd;
    const resolved = yield* git.resolveCommit({ cwd: lookupCwd, revision: explicitBase }).pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorktreeError({
            code: "invalid_base_ref",
            detail: `Explicit base ref "${explicitBase}" does not resolve to a commit in "${lookupCwd}": ${cause.detail}.`,
            cause,
          }),
      ),
    );
    const baseSha = resolved.commitSha.trim();
    if (
      input.requireExactCommitId === true &&
      baseSha.toLowerCase() !== explicitBase.toLowerCase()
    ) {
      return yield* new DelegatedWorktreeError({
        code: "invalid_base_ref",
        detail: `Explicit base commit "${explicitBase}" resolved to "${baseSha}" instead of matching object ID in "${lookupCwd}".`,
      });
    }
    if (lookupCwd !== input.cwd) {
      const verifiedInRepo = yield* git.resolveCommit({ cwd: input.cwd, revision: baseSha }).pipe(
        Effect.mapError(
          (cause) =>
            new DelegatedWorktreeError({
              code: "invalid_base_ref",
              detail: `Explicit base ref "${explicitBase}" (${baseSha}) is not present in repository "${input.cwd}".`,
              cause,
            }),
        ),
      );
      if (verifiedInRepo.commitSha.trim().toLowerCase() !== baseSha.toLowerCase()) {
        return yield* new DelegatedWorktreeError({
          code: "invalid_base_ref",
          detail: `Explicit base ref "${explicitBase}" (${baseSha}) resolved to "${verifiedInRepo.commitSha.trim()}" instead of matching object ID in "${input.cwd}".`,
        });
      }
    }
    return {
      baseRef: baseSha,
      baseSha,
      baseRefName: explicitBase,
      startFromOrigin: false,
      source: "explicit" as const,
    };
  }

  const remoteName = yield* probePrimaryRemoteName(git, input.cwd);

  if (remoteName !== null) {
    const disappearedSymrefBranches: Array<string> = [];
    for (let attempt = 1; attempt <= MAX_REMOTE_HEAD_REFRESH_ATTEMPTS; attempt += 1) {
      // Always query the remote's advertised HEAD first so a stale cached origin/HEAD never wins.
      const symrefResult = yield* git
        .execute({
          operation: "delegatedWorktree.resolveRemoteHead",
          cwd: input.cwd,
          args: ["ls-remote", "--symref", "--", remoteName, "HEAD"],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new DelegatedWorktreeError({
                code: "remote_fetch_failed",
                detail: `Failed to fetch remote default branch from "${remoteName}": ${cause.detail}. Check remote connectivity or pass an explicit base ref.`,
                cause,
              }),
          ),
        );
      const remoteHead = parseLsRemoteHeadAdvertisement(symrefResult.stdout);
      if (remoteHead.symrefBranch === null && remoteHead.headCommitSha !== null) {
        const advertisedHeadSha = remoteHead.headCommitSha;
        yield* git
          .execute({
            operation: "delegatedWorktree.fetchRemoteDetachedHead",
            cwd: input.cwd,
            args: ["fetch", "--quiet", "--no-tags", "--", remoteName, "HEAD"],
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new DelegatedWorktreeError({
                  code: "remote_fetch_failed",
                  detail: `Failed to fetch remote detached HEAD (${advertisedHeadSha}) from "${remoteName}": ${cause.detail}. Check remote connectivity or pass an explicit base ref.`,
                  cause,
                }),
            ),
          );
        const verified = yield* git
          .resolveCommit({
            cwd: input.cwd,
            revision: `${advertisedHeadSha}^{commit}`,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new DelegatedWorktreeError({
                  code: "remote_fetch_failed",
                  detail: `Remote "${remoteName}" advertised detached HEAD ${advertisedHeadSha}, but the commit could not be verified after fetch: ${cause.detail}. Pass an explicit base ref or point ${remoteName}/HEAD to a branch.`,
                  cause,
                }),
            ),
          );
        const baseSha = verified.commitSha.trim();
        if (baseSha.toLowerCase() !== advertisedHeadSha.toLowerCase()) {
          return yield* new DelegatedWorktreeError({
            code: "remote_fetch_failed",
            detail: `Remote "${remoteName}" advertised detached HEAD ${advertisedHeadSha}, but verified commit resolved to "${baseSha}". Pass an explicit base ref.`,
          });
        }
        return {
          baseRef: baseSha,
          baseSha,
          baseRefName: baseSha,
          startFromOrigin: false,
          source: "remote_default" as const,
          remoteName,
        };
      }

      if (remoteHead.symrefBranch !== null) {
        const advertisedBranch = remoteHead.symrefBranch;
        const fetched = yield* git
          .fetchWorktreeBaseCommit({
            cwd: input.cwd,
            refName: advertisedBranch,
            remote: { remoteName, branchName: advertisedBranch },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new DelegatedWorktreeError({
                  code: "remote_fetch_failed",
                  detail: `Failed to fetch remote default branch "${remoteName}/${advertisedBranch}": ${cause.detail}. Check remote connectivity or pass an explicit base ref.`,
                  cause,
                }),
            ),
          );
        if (fetched !== null) {
          const baseSha = fetched.commitSha.trim();
          return {
            baseRef: baseSha,
            baseSha,
            baseRefName: `refs/remotes/${fetched.remoteRefName}`,
            startFromOrigin: false,
            source: "remote_default" as const,
            remoteName,
            defaultBranch: advertisedBranch,
          };
        }
        disappearedSymrefBranches.push(advertisedBranch);
        if (attempt < MAX_REMOTE_HEAD_REFRESH_ATTEMPTS) {
          continue;
        }
        return yield* new DelegatedWorktreeError({
          code: "remote_default_not_found",
          detail: `Remote "${remoteName}" advertised default branch target(s) (${disappearedSymrefBranches.join(" -> ")}) that disappeared before fetch completed after ${MAX_REMOTE_HEAD_REFRESH_ATTEMPTS} attempts. Retry or pass an explicit base ref.`,
        });
      }

      if (disappearedSymrefBranches.length > 0) {
        const lastAdvertised = disappearedSymrefBranches[disappearedSymrefBranches.length - 1]!;
        return yield* new DelegatedWorktreeError({
          code: "remote_default_not_found",
          detail: `Remote "${remoteName}" previously advertised default branch "${lastAdvertised}" which disappeared, and no replacement HEAD is advertised. Set ${remoteName}/HEAD or pass an explicit base ref.`,
        });
      }
      return yield* new DelegatedWorktreeError({
        code: "remote_default_not_found",
        detail: `Remote "${remoteName}" does not advertise a default branch target or HEAD commit. Set ${remoteName}/HEAD on the remote or pass an explicit base ref to proceed.`,
      });
    }

    return yield* new DelegatedWorktreeError({
      code: "remote_default_not_found",
      detail: `Remote "${remoteName}" does not advertise a default branch target or HEAD commit. Set ${remoteName}/HEAD on the remote or pass an explicit base ref to proceed.`,
    });
  }

  // Local-only repository: prefer effective git init.defaultBranch, then local main/master tip.
  const configuredLocalDefault = yield* readConfiguredLocalDefaultBranch(git, input.cwd);
  const localCandidates: Array<string> = [];
  for (const branch of [
    ...(configuredLocalDefault === null ? [] : [configuredLocalDefault]),
    ...CONVENTIONAL_DEFAULT_BRANCHES,
  ]) {
    if (branch.length > 0 && !localCandidates.includes(branch)) {
      localCandidates.push(branch);
    }
  }
  for (const branch of localCandidates) {
    const refName = `refs/heads/${branch}`;
    const refPresence = yield* checkLocalRefPresence(git, input.cwd, refName);
    if (refPresence === "missing") {
      continue;
    }
    const resolved = yield* git.resolveCommit({ cwd: input.cwd, revision: refName }).pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorktreeError({
            code: "invalid_base_ref",
            detail: `Local default branch ref "${refName}" exists in "${input.cwd}" but could not be resolved to a commit: ${cause.detail}.`,
            cause,
          }),
      ),
    );
    const baseSha = resolved.commitSha.trim();
    if (baseSha.length === 0) {
      return yield* new DelegatedWorktreeError({
        code: "invalid_base_ref",
        detail: `Local default branch ref "${refName}" in "${input.cwd}" resolved to an empty commit ID.`,
      });
    }
    return {
      baseRef: baseSha,
      baseSha,
      baseRefName: branch,
      startFromOrigin: false,
      source: "local_default" as const,
      defaultBranch: branch,
    };
  }

  const head = yield* git.resolveCommit({ cwd: input.cwd, revision: "HEAD" }).pipe(
    Effect.mapError(
      (cause) =>
        new DelegatedWorktreeError({
          code: "invalid_base_ref",
          detail: `Unable to resolve a base commit in "${input.cwd}": ${cause.detail}.`,
          cause,
        }),
    ),
  );
  const headSha = head.commitSha.trim();
  return {
    baseRef: headSha,
    baseSha: headSha,
    baseRefName: "HEAD",
    startFromOrigin: false,
    source: "head_fallback" as const,
  };
});

export const createDelegatedWorktreeWithRetry = Effect.fn("delegatedWorktree.createWithRetry")(
  function* (git: DelegatedWorktreeCreateGit, input: CreateDelegatedWorktreeInput) {
    const maxAttempts = Math.max(1, input.maxAttempts ?? DELEGATED_WORKTREE_BRANCH_MAX_ATTEMPTS);
    const baseBranch = guardDelegatedWorktreeBranchRef(input.baseBranch);
    const initialBlockingPrefix = yield* findBlockingAncestorBranchPrefix(
      git,
      input.cwd,
      baseBranch,
    );
    if (initialBlockingPrefix !== null) {
      return yield* new DelegatedWorktreeError({
        code: "ref_namespace_conflict",
        detail:
          initialBlockingPrefix === WORKTREE_BRANCH_PREFIX
            ? formatEcRefNamespaceConflictMessage(baseBranch)
            : formatAncestorRefNamespaceConflictMessage(baseBranch, initialBlockingPrefix),
      });
    }

    let lastCandidate = baseBranch;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const candidateBranch = buildDelegatedWorktreeBranchCandidate(baseBranch, attempt);
      lastCandidate = candidateBranch;
      const attemptExit = yield* Effect.exit(
        git.createWorktree(
          {
            cwd: input.cwd,
            refName: input.startRef,
            newRefName: candidateBranch,
            ...(input.baseRefName === undefined ? {} : { baseRefName: input.baseRefName }),
            path: input.path ?? null,
          },
          input.createOptions?.(candidateBranch),
        ),
      );

      if (Exit.isSuccess(attemptExit)) {
        return {
          worktree: attemptExit.value,
          branch: attemptExit.value.worktree.refName ?? candidateBranch,
          attempts: attempt,
        } satisfies CreatedDelegatedWorktree;
      }

      const cause = attemptExit.cause;
      const singlePureFailure =
        !Cause.hasDies(cause) &&
        !Cause.hasInterrupts(cause) &&
        cause.reasons.length === 1 &&
        Cause.isFailReason(cause.reasons[0]!)
          ? cause.reasons[0]
          : null;
      if (singlePureFailure === null) {
        return yield* Effect.failCause(cause);
      }

      const error = singlePureFailure.error;
      if (isGitCommandError(error)) {
        const isBranchAllocationFailure =
          error.operation === "GitVcsDriver.createWorktree.createBranch";
        const isPotentialCandidateContention =
          isBranchAllocationFailure &&
          (error.reason === "branch_already_exists" ||
            error.reason === "branch_checked_out_in_worktree" ||
            error.reason === "ref_name_conflict" ||
            (error.reason === undefined && error.exitCode === 128));
        if (isPotentialCandidateContention) {
          const blockingPrefix = yield* findBlockingAncestorBranchPrefix(
            git,
            input.cwd,
            candidateBranch,
          );
          if (blockingPrefix !== null) {
            return yield* new DelegatedWorktreeError({
              code: "ref_namespace_conflict",
              detail:
                blockingPrefix === WORKTREE_BRANCH_PREFIX
                  ? formatEcRefNamespaceConflictMessage(candidateBranch)
                  : formatAncestorRefNamespaceConflictMessage(candidateBranch, blockingPrefix),
              cause: error,
            });
          }
          // Confirm local contention on the specific candidate before retrying so rejecting hooks propagate immediately.
          const contentionReason = yield* classifyCandidateRefContention(
            git,
            input.cwd,
            candidateBranch,
            error,
          );
          if (contentionReason !== null) {
            continue;
          }
        }
      }
      return yield* Effect.failCause(cause);
    }

    return yield* new DelegatedWorktreeError({
      code: "branch_allocation_exhausted",
      detail: `Unable to allocate a unique delegated worktree branch for "${baseBranch}" after ${maxAttempts} attempts (branches through "${lastCandidate}" already exist). Delete stale branches or specify a more specific task title.`,
    });
  },
);

export const provisionDelegatedWorktree = Effect.fn("delegatedWorktree.provision")(function* (
  git: DelegatedWorktreeBaseGit & DelegatedWorktreeCreateGit,
  input: ProvisionDelegatedWorktreeInput,
) {
  const base = yield* resolveDelegatedWorktreeBase(git, {
    cwd: input.cwd,
    explicitBaseRef: input.explicitBaseRef,
    explicitBaseCwd: input.explicitBaseCwd,
    requireExactCommitId: input.requireExactCommitId,
  });
  const baseBranch = buildDelegatedWorktreeBranchName({
    title: input.title,
    task: input.task,
    maxLength: input.maxSlugLength,
    fallbackToken: input.fallbackToken,
  });
  const created = yield* createDelegatedWorktreeWithRetry(git, {
    cwd: input.cwd,
    startRef: base.baseRef,
    baseRefName: base.baseRefName,
    baseBranch,
    path: input.path,
    maxAttempts: input.maxAttempts,
    createOptions: input.createOptions,
  });
  return {
    ...created,
    base,
  } satisfies ProvisionedDelegatedWorktree;
});

interface GitWorktreeListEntry {
  readonly path: string;
  readonly prunable: boolean;
}

function parseGitWorktreeListPorcelainZ(stdout: string): ReadonlyArray<GitWorktreeListEntry> {
  const entries: Array<GitWorktreeListEntry> = [];
  let currentPath: string | null = null;
  let currentPrunable = false;

  const flush = () => {
    if (currentPath !== null) {
      entries.push({ path: currentPath, prunable: currentPrunable });
    }
    currentPath = null;
    currentPrunable = false;
  };

  for (const field of stdout.split("\0")) {
    if (field.length === 0) {
      flush();
      continue;
    }
    if (field.startsWith("worktree ")) {
      flush();
      currentPath = field.slice("worktree ".length);
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      currentPrunable = true;
    }
  }
  flush();

  return entries;
}

export interface InspectPriorWorktreeSurvivalInput {
  readonly workspaceRoot: string;
  readonly priorWorktreePath: string;
  readonly fileSystem?: FileSystem.FileSystem | undefined;
  readonly path?: Path.Path | undefined;
}

function joinPathSegment(baseDir: string, segment: string, pathService: Path.Path): string {
  if (baseDir.startsWith("/") && !baseDir.startsWith("//")) {
    return `${baseDir.replace(/\/+$/, "")}/${segment}`;
  }
  return pathService.join(baseDir, segment);
}

function resolvePosixRelativePath(baseDir: string, target: string): string {
  const segments: Array<string> = [];
  for (const segment of `${baseDir}/${target}`.split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

function resolveRelativePath(baseDir: string, target: string, pathService: Path.Path): string {
  if (isAbsolutePath(target)) {
    return target;
  }
  if (baseDir.startsWith("/") && !baseDir.startsWith("//")) {
    return resolvePosixRelativePath(baseDir, target);
  }
  return pathService.resolve(baseDir, target);
}

function pathsIntersect(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const candidate of left) {
    if (right.has(candidate)) {
      return true;
    }
  }
  return false;
}

function isStrictSubpath(candidate: string, parentDir: string): boolean {
  const separator = parentDir.includes("\\") ? "\\" : "/";
  const prefix = parentDir.endsWith(separator) ? parentDir : `${parentDir}${separator}`;
  if (!candidate.startsWith(prefix)) {
    return false;
  }
  const relative = candidate.slice(prefix.length);
  if (relative.length === 0) {
    return false;
  }
  return !relative
    .split(separator)
    .some((segment) => segment.length === 0 || segment === "." || segment === "..");
}

function isPathUnderAny(
  candidatePaths: ReadonlySet<string>,
  parentPaths: ReadonlySet<string>,
): boolean {
  for (const candidate of candidatePaths) {
    for (const parent of parentPaths) {
      if (isStrictSubpath(candidate, parent)) {
        return true;
      }
    }
  }
  return false;
}

const collectComparablePaths = Effect.fn("delegatedWorktree.collectComparablePaths")(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  rawPath: string,
) {
  const paths = new Set<string>([normalizeProjectPathForComparison(rawPath)]);
  const resolved = yield* fs.realPath(rawPath).pipe(
    Effect.map(normalizeProjectPathForComparison),
    Effect.catchCause(() => Effect.succeed(null)),
  );
  if (resolved !== null) {
    paths.add(resolved);
    return paths;
  }
  const parentDir = pathService.dirname(rawPath);
  const leafName = pathService.basename(rawPath);
  if (parentDir !== rawPath && leafName.length > 0) {
    const resolvedParent = yield* fs.realPath(parentDir).pipe(
      Effect.map((realParent) =>
        normalizeProjectPathForComparison(joinPathSegment(realParent, leafName, pathService)),
      ),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (resolvedParent !== null) {
      paths.add(resolvedParent);
    }
  }
  return paths;
});

export const inspectPriorWorktreeSurvival = Effect.fn(
  "delegatedWorktree.inspectPriorWorktreeSurvival",
)(function* (
  git: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute">,
  input: InspectPriorWorktreeSurvivalInput,
) {
  const fs =
    input.fileSystem ??
    Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem)) ??
    (yield* FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer)));
  const pathService =
    input.path ??
    Option.getOrUndefined(yield* Effect.serviceOption(Path.Path)) ??
    (yield* Path.Path.pipe(Effect.provide(NodePath.layer)));

  const statOutcome = yield* fs.stat(input.priorWorktreePath).pipe(
    Effect.map((info) => ({ exists: true as const, type: info.type })),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed({ exists: false as const }),
    ),
    Effect.mapError(
      (error) =>
        new DelegatedWorktreeError({
          code: "worktree_inspection_failed",
          detail: `Failed to inspect prior worktree path "${input.priorWorktreePath}": ${error.message}.`,
          cause: error,
        }),
    ),
  );
  if (statOutcome.exists && statOutcome.type !== "Directory") {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Prior worktree path "${input.priorWorktreePath}" exists on disk as ${statOutcome.type} instead of a directory.`,
    });
  }
  const pathExists = statOutcome.exists;

  const listResult = yield* git
    .execute({
      operation: "delegatedWorktree.inspectPriorWorktree",
      cwd: input.workspaceRoot,
      args: ["worktree", "list", "--porcelain", "-z"],
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorktreeError({
            code: "worktree_inspection_failed",
            detail: `Failed to list registered worktrees in "${input.workspaceRoot}" while inspecting "${input.priorWorktreePath}": ${cause.detail}.`,
            cause,
          }),
      ),
    );
  if (Number(listResult.exitCode) !== 0) {
    const detail =
      listResult.stderr.trim() || `git worktree list exited with status ${listResult.exitCode}`;
    return yield* new DelegatedWorktreeError({
      code: "worktree_inspection_failed",
      detail: `Failed to list registered worktrees in "${input.workspaceRoot}" while inspecting "${input.priorWorktreePath}": ${detail}.`,
    });
  }
  if (listResult.stdoutTruncated === true) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_inspection_failed",
      detail: `Failed to list registered worktrees in "${input.workspaceRoot}" while inspecting "${input.priorWorktreePath}": git worktree list output was truncated.`,
    });
  }

  const entries = parseGitWorktreeListPorcelainZ(listResult.stdout);
  const comparableTargets = yield* collectComparablePaths(fs, pathService, input.priorWorktreePath);
  const workspaceRootPaths = yield* collectComparablePaths(fs, pathService, input.workspaceRoot);

  let matchingEntry: GitWorktreeListEntry | undefined;
  let matchingIndex = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (comparableTargets.has(normalizeProjectPathForComparison(entry.path))) {
      matchingEntry = entry;
      matchingIndex = index;
      break;
    }
    const resolvedEntry = yield* fs.realPath(entry.path).pipe(
      Effect.map(normalizeProjectPathForComparison),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (resolvedEntry !== null && comparableTargets.has(resolvedEntry)) {
      matchingEntry = entry;
      matchingIndex = index;
      break;
    }
  }

  if (!pathExists) {
    return {
      survives: false,
      pathExists: false,
      registered: matchingEntry !== undefined,
      prunable: matchingEntry?.prunable ?? false,
    } as const;
  }
  if (pathsIntersect(comparableTargets, workspaceRootPaths)) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Prior worktree path "${input.priorWorktreePath}" resolves to the workspace root "${input.workspaceRoot}" instead of an isolated linked Git worktree.`,
    });
  }
  if (matchingEntry === undefined || matchingEntry.prunable) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail:
        matchingEntry === undefined
          ? `Prior worktree path "${input.priorWorktreePath}" exists on disk as a directory but is not registered as a Git worktree of "${input.workspaceRoot}".`
          : `Prior worktree path "${input.priorWorktreePath}" exists on disk as a directory but its Git worktree registration in "${input.workspaceRoot}" is prunable.`,
    });
  }
  if (matchingIndex === 0) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Prior worktree path "${input.priorWorktreePath}" resolves to the main Git checkout "${matchingEntry.path}" instead of an isolated linked Git worktree.`,
    });
  }

  const parentCommonDirResult = yield* git
    .execute({
      operation: "delegatedWorktree.inspectPriorWorktree.parentCommonDir",
      cwd: input.workspaceRoot,
      args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorktreeError({
            code: "worktree_inspection_failed",
            detail: `Failed to resolve Git common directory in "${input.workspaceRoot}" while inspecting "${input.priorWorktreePath}": ${cause.detail}.`,
            cause,
          }),
      ),
    );
  if (parentCommonDirResult.stdoutTruncated === true) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_inspection_failed",
      detail: `Failed to resolve Git common directory in "${input.workspaceRoot}" while inspecting "${input.priorWorktreePath}": git rev-parse output was truncated.`,
    });
  }
  if (Number(parentCommonDirResult.exitCode) !== 0) {
    const detail =
      parentCommonDirResult.stderr.trim() ||
      `git rev-parse --git-common-dir exited with status ${parentCommonDirResult.exitCode}`;
    return yield* new DelegatedWorktreeError({
      code: "worktree_inspection_failed",
      detail: `Failed to resolve Git common directory in "${input.workspaceRoot}" while inspecting "${input.priorWorktreePath}": ${detail}.`,
    });
  }
  const parentCommonDirLines = parentCommonDirResult.stdout
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (parentCommonDirLines.length !== 1) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_inspection_failed",
      detail: `Unexpected git rev-parse --git-common-dir output in "${input.workspaceRoot}" while inspecting "${input.priorWorktreePath}".`,
    });
  }
  const parentCommonDir = parentCommonDirLines[0]!;

  // Avoid resolving HEAD so dirty and unborn checkouts still pass while independent clones fail.
  const worktreeIdentityResult = yield* git
    .execute({
      operation: "delegatedWorktree.inspectPriorWorktree.identity",
      cwd: input.priorWorktreePath,
      args: [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
      ],
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorktreeError({
            code: "worktree_inspection_failed",
            detail: `Failed to verify Git worktree metadata in "${input.priorWorktreePath}": ${cause.detail}.`,
            cause,
          }),
      ),
    );
  if (worktreeIdentityResult.stdoutTruncated === true) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_inspection_failed",
      detail: `Failed to verify Git worktree metadata in "${input.priorWorktreePath}": git rev-parse output was truncated.`,
    });
  }
  if (Number(worktreeIdentityResult.exitCode) !== 0) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Prior worktree path "${input.priorWorktreePath}" exists on disk but is not a valid Git checkout linked to "${input.workspaceRoot}".`,
    });
  }
  const identityLines = worktreeIdentityResult.stdout
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (identityLines.length !== 3) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Prior worktree path "${input.priorWorktreePath}" did not report valid Git worktree paths linked to "${input.workspaceRoot}".`,
    });
  }
  const [worktreeTopLevel, worktreeGitDir, worktreeCommonDir] = identityLines as [
    string,
    string,
    string,
  ];

  const worktreeTopLevelPaths = yield* collectComparablePaths(fs, pathService, worktreeTopLevel);
  if (!pathsIntersect(worktreeTopLevelPaths, comparableTargets)) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Prior worktree path "${input.priorWorktreePath}" is not the top-level Git checkout (resolved top-level "${worktreeTopLevel}").`,
    });
  }

  const parentCommonDirPaths = yield* collectComparablePaths(fs, pathService, parentCommonDir);
  const worktreeCommonDirPaths = yield* collectComparablePaths(fs, pathService, worktreeCommonDir);
  if (!pathsIntersect(worktreeCommonDirPaths, parentCommonDirPaths)) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Prior worktree path "${input.priorWorktreePath}" belongs to a different Git repository ("${worktreeCommonDir}") instead of "${parentCommonDir}".`,
    });
  }

  const worktreeGitDirPaths = yield* collectComparablePaths(fs, pathService, worktreeGitDir);
  const worktreesAdminPaths = yield* collectComparablePaths(
    fs,
    pathService,
    joinPathSegment(parentCommonDir, "worktrees", pathService),
  );
  if (!isPathUnderAny(worktreeGitDirPaths, worktreesAdminPaths)) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Prior worktree path "${input.priorWorktreePath}" does not point to a linked Git worktree administrative directory under "${parentCommonDir}".`,
    });
  }

  const gitdirFilePath = joinPathSegment(worktreeGitDir, "gitdir", pathService);
  const gitdirFileContent = yield* fs.readFileString(gitdirFilePath).pipe(
    Effect.map((content) => ({ found: true as const, content })),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed({ found: false as const }),
    ),
    Effect.mapError(
      (error) =>
        new DelegatedWorktreeError({
          code: "worktree_inspection_failed",
          detail: `Failed to read Git worktree admin link "${gitdirFilePath}": ${error.message}.`,
          cause: error,
        }),
    ),
  );
  if (!gitdirFileContent.found) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Git worktree administrative link "${gitdirFilePath}" is missing for "${input.priorWorktreePath}".`,
    });
  }
  const rawBacklink = gitdirFileContent.content.trim();
  if (rawBacklink.length === 0) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Git worktree administrative link "${gitdirFilePath}" is empty.`,
    });
  }
  const resolvedBacklink = resolveRelativePath(worktreeGitDir, rawBacklink, pathService);
  const backlinkPaths = yield* collectComparablePaths(fs, pathService, resolvedBacklink);
  const expectedDotGitPaths = yield* collectComparablePaths(
    fs,
    pathService,
    joinPathSegment(input.priorWorktreePath, ".git", pathService),
  );
  if (!pathsIntersect(backlinkPaths, expectedDotGitPaths)) {
    return yield* new DelegatedWorktreeError({
      code: "worktree_path_conflict",
      detail: `Git worktree administrative directory "${worktreeGitDir}" points to "${resolvedBacklink}" instead of "${input.priorWorktreePath}".`,
    });
  }

  return {
    survives: true,
    pathExists: true,
    registered: true,
    prunable: false,
  } as const;
});
