import { isAbsolutePath, normalizeProjectPathForComparison } from "@egresscode/shared/path";

interface LaunchRun {
  readonly ordinal?: number;
  readonly workspacePreparation?:
    | {
        readonly type: string;
        readonly root?: string | undefined;
      }
    | undefined;
}

/** The folder the thread's first launch bound, when that launch named one. */
export function launchBoundWorkspaceRoot(runs: ReadonlyArray<LaunchRun>): string | null {
  let best: { readonly ordinal: number; readonly root: string } | null = null;
  for (const run of runs) {
    const preparation = run.workspacePreparation;
    if (preparation === undefined) continue;
    if (preparation.type !== "root" && preparation.type !== "worktree") continue;
    const root = preparation.root?.trim();
    if (root === undefined || root.length === 0 || !isAbsolutePath(root)) continue;
    const ordinal = run.ordinal ?? Number.MAX_SAFE_INTEGER;
    if (best === null || ordinal < best.ordinal) best = { ordinal, root };
  }
  return best?.root ?? null;
}

/** Worktree checkout, then the bound root, then the project's primary folder. */
export function diffWorkspaceCwd(input: {
  readonly worktreePath: string | null | undefined;
  readonly boundWorkspaceRoot: string | null;
  readonly projectWorkspaceRoot: string | null | undefined;
}): string | undefined {
  if (input.worktreePath) return input.worktreePath;
  if (input.boundWorkspaceRoot && isAbsolutePath(input.boundWorkspaceRoot)) {
    return input.boundWorkspaceRoot;
  }
  return input.projectWorkspaceRoot ?? undefined;
}

export function sameWorkspaceRoot(left: string, right: string): boolean {
  return normalizeProjectPathForComparison(left) === normalizeProjectPathForComparison(right);
}
