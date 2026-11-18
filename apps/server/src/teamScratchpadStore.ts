import { type ThreadId } from "@t3tools/contracts";
import {
  parseScratchpad,
  SCRATCHPAD_FILE_NAME,
  type ChecklistItemStatus,
} from "@t3tools/shared/scratchpad";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "./config.ts";
import { unavailable } from "./mcp/threadAccess.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";

export const TEAM_SCRATCHPAD_ROOT_DIR = "scratchpads";
export const TEAM_CHECKLIST_FILE_NAME = "checklist.md";

const MAX_LINEAGE_DEPTH = 8;
const TEAM_DIR_SLUG_MAX = 48;

/** Short content fingerprint shared by revision tags and per-team directory names. */
export const scratchpadContentHash = (content: string): string => {
  const bytes = new TextEncoder().encode(content);
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ byte, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`.slice(0, 12);
};

/**
 * One directory per top-level team thread under the environment's userdata, so
 * the pair never lands in a worktree, `git status`, or a changed-files list.
 * The name keeps a readable slug of the thread id plus a short hash so
 * sanitized collisions and long ids stay distinct.
 */
export const teamScratchpadDirName = (teamThreadId: string): string => {
  const slug = teamThreadId
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, TEAM_DIR_SLUG_MAX)
    .replace(/-+$/, "");
  return `${slug.length > 0 ? slug : "team"}-${scratchpadContentHash(teamThreadId)}`;
};

export interface TeamScratchpadScope {
  readonly teamThreadId: ThreadId;
  readonly dir: string;
  readonly scratchpadPath: string;
  readonly checklistPath: string;
}

/** The file pair a top-level team thread shares with its delegated descendants. */
export const teamScratchpadScope = Effect.fn("TeamScratchpadStore.teamScratchpadScope")(function* (
  teamThreadId: ThreadId,
) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const dir = path.join(
    config.stateDir,
    TEAM_SCRATCHPAD_ROOT_DIR,
    teamScratchpadDirName(teamThreadId),
  );
  return {
    teamThreadId,
    dir,
    scratchpadPath: path.join(dir, SCRATCHPAD_FILE_NAME),
    checklistPath: path.join(dir, TEAM_CHECKLIST_FILE_NAME),
  } satisfies TeamScratchpadScope;
});

/**
 * The top-level thread whose file pair `threadId` shares. Follows subagent
 * parent links and delegated origins only, so independent threads (including
 * forks) resolve to themselves; a missing or deleted ancestor stops the walk
 * at the last live shell. `null` when `threadId` itself is gone.
 */
export const resolveTeamThreadId = Effect.fn("TeamScratchpadStore.resolveTeamThreadId")(function* (
  threadId: ThreadId,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (shell === null || shell.deletedAt !== null) return null;
  let teamThreadId = shell.id;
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
    teamThreadId = parent.id;
  }
  return teamThreadId;
});

export const readScratchpadFile = Effect.fn("TeamScratchpadStore.readScratchpadFile")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const exists = yield* fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return { exists: false, raw: "" };
  const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
  return { exists: true, raw };
});

export interface TeamScratchpadChecklistItem {
  readonly id: string;
  readonly text: string;
  readonly status: ChecklistItemStatus;
  readonly owner?: string | undefined;
}

export interface TeamScratchpadContents {
  readonly teamThreadId: ThreadId;
  readonly exists: boolean;
  readonly notes: string;
  readonly checklist: ReadonlyArray<TeamScratchpadChecklistItem>;
}

/**
 * The panel's scoped read: the resolved team's notes plus its checklist rows.
 * An unknown or deleted thread reports an empty pair rather than a failure.
 */
export const readTeamScratchpad = Effect.fn("TeamScratchpadStore.readTeamScratchpad")(function* (
  threadId: ThreadId,
) {
  const teamThreadId = yield* resolveTeamThreadId(threadId);
  if (teamThreadId === null) {
    return {
      teamThreadId: threadId,
      exists: false,
      notes: "",
      checklist: [],
    } satisfies TeamScratchpadContents;
  }
  const scope = yield* teamScratchpadScope(teamThreadId);
  const scratchpad = yield* readScratchpadFile(scope.scratchpadPath);
  const checklistFile = yield* readScratchpadFile(scope.checklistPath);
  const notes = parseScratchpad(scratchpad.raw).notes;
  const checklist = parseScratchpad(checklistFile.raw).checklist;
  return {
    teamThreadId,
    exists: notes.length > 0 || checklist.length > 0,
    notes,
    checklist: checklist.map((item) => ({
      id: item.id,
      text: item.text,
      status: item.status,
      ...(item.owner !== undefined ? { owner: item.owner } : {}),
    })),
  } satisfies TeamScratchpadContents;
});

