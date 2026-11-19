import {
  fileBasename,
  isAbsolutePath,
  isHostPath,
  normalizeProjectPathForComparison,
  workspaceRelativeFilePath,
} from "@egresscode/shared/path";

export interface FileExplorerRoot {
  /** Passed to `FileBrowserPanel` as `cwd`. */
  readonly cwd: string;
  /** Section label: the root's basename, or the full path when it has none. */
  readonly label: string;
  /**
   * Entries join to absolute host paths instead of workspace-relative ones, matching the
   * panel's host-folder mode: no expand-all, and search filters loaded folders only.
   */
  readonly host: boolean;
}

/**
 * The project root first, then each configured `additionalWorkspaceRoots` entry in order.
 * Duplicates of the project root or of each other collapse on the comparison-normalized path.
 * Non-absolute entries are skipped: the server resolves them against its own cwd, which is not
 * a root the user meant to attach, and agents filter them the same way.
 */
export function resolveFileExplorerRoots(input: {
  readonly workspaceRoot: string;
  readonly additionalRoots: ReadonlyArray<string>;
}): ReadonlyArray<FileExplorerRoot> {
  const seen = new Set([normalizeProjectPathForComparison(input.workspaceRoot)]);
  const roots: FileExplorerRoot[] = [
    {
      cwd: input.workspaceRoot,
      label: fileBasename(input.workspaceRoot) || input.workspaceRoot,
      host: false,
    },
  ];
  for (const root of input.additionalRoots) {
    const trimmed = root.trim();
    if (!isAbsolutePath(trimmed)) continue;
    const key = normalizeProjectPathForComparison(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({ cwd: trimmed, label: fileBasename(trimmed) || trimmed, host: true });
  }
  return roots;
}

/**
 * A relative selection stays within the primary root. An absolute one (a host file opened from
 * an additional-root tree) reveals only inside the root containing it.
 */
export function explorerSelectedPathForRoot(input: {
  readonly relativePath: string | null;
  readonly root: FileExplorerRoot;
}): string | null {
  const { relativePath, root } = input;
  if (relativePath === null) return null;
  if (!isHostPath(relativePath)) return root.host ? null : relativePath;
  return workspaceRelativeFilePath(relativePath, root.cwd);
}
