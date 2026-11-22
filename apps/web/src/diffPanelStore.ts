import type { ThreadStructureVisibleTurnItem } from "@egresscode/client-runtime/state/shell";
import { turnItemDetailRevision } from "@egresscode/client-runtime/work-log/item-detail";
import { scopedThreadKey } from "@egresscode/client-runtime/environment";
import type { RunId, ScopedThreadRef, ThreadId, TurnItemId } from "@egresscode/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

export interface ToolCallDiffTarget {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
}

export interface TaskDiffPinTarget {
  readonly checklistItemId: string;
  readonly taskLabel: string;
  readonly baseSha: string;
  readonly files: ReadonlyArray<string>;
  readonly root?: string | null;
  readonly verifyCmd?: string | null;
  readonly receiptId?: string | null;
  readonly includeAllWorkspaceFiles?: boolean;
}

export interface TaskPinDiffSelection {
  readonly kind: "task-pin";
  readonly checklistItemId: string;
  readonly taskLabel: string;
  readonly baseSha: string;
  readonly files: ReadonlyArray<string>;
  readonly root: string | null;
  readonly verifyCmd: string | null;
  readonly receiptId: string | null;
  readonly includeAllWorkspaceFiles: boolean;
}

export type DiffPanelSelection =
  | ({ kind: "tool-call" } & ToolCallDiffTarget)
  | { kind: "branch"; baseRef: string | null }
  | { kind: "unstaged" }
  | { kind: "commit"; sha: string; baseRef: string | null }
  | { kind: "turn"; turnId: RunId; filePath: string | null; revealRequestId: number }
  | TaskPinDiffSelection;

const DEFAULT_SELECTION: DiffPanelSelection = { kind: "branch", baseRef: null };

interface DiffPanelStoreState {
  byThreadKey: Record<string, DiffPanelSelection>;
  branchBaseRefByThreadKey: Record<string, string | null>;
  selectGitScope: (ref: ScopedThreadRef, scope: "branch" | "unstaged") => void;
  selectBranchBaseRef: (ref: ScopedThreadRef, baseRef: string | null) => void;
  selectToolCall: (ref: ScopedThreadRef, target: ToolCallDiffTarget) => void;
  selectTurn: (ref: ScopedThreadRef, turnId: RunId, filePath?: string) => void;
  selectCommit: (ref: ScopedThreadRef, sha: string) => void;
  selectTaskPin: (ref: ScopedThreadRef, pin: TaskDiffPinTarget) => void;
  setTaskPinIncludeAllFiles: (ref: ScopedThreadRef, includeAllWorkspaceFiles: boolean) => void;
  clearTaskPin: (ref: ScopedThreadRef) => void;
  reconcileTurnSelection: (ref: ScopedThreadRef, availableTurnIds: ReadonlyArray<RunId>) => void;
  removeThread: (ref: ScopedThreadRef) => void;
}

function normalizeBaseRef(baseRef: string | null): string | null {
  const normalized = baseRef?.trim();
  return normalized ? normalized : null;
}

function normalizeTaskPinFiles(files: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const file of files) {
    const trimmed = file.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function branchBaseRef(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey">,
  threadKey: string,
): string | null {
  const previous = state.byThreadKey[threadKey];
  return previous?.kind === "branch" || previous?.kind === "commit"
    ? previous.baseRef
    : (state.branchBaseRefByThreadKey[threadKey] ?? null);
}

export const useDiffPanelStore = create<DiffPanelStoreState>()(
  persist(
    (set) => ({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
      selectGitScope: (ref, scope) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          const previousBaseRef = branchBaseRef(state, threadKey);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]:
                scope === "branch"
                  ? { kind: "branch", baseRef: previousBaseRef }
                  : { kind: "unstaged" },
            },
            branchBaseRefByThreadKey:
              previous?.kind === "branch" || previous?.kind === "commit"
                ? { ...state.branchBaseRefByThreadKey, [threadKey]: previous.baseRef }
                : state.branchBaseRefByThreadKey,
          };
        }),
      selectBranchBaseRef: (ref, baseRef) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const normalizedBaseRef = normalizeBaseRef(baseRef);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "branch", baseRef: normalizedBaseRef },
            },
            branchBaseRefByThreadKey: {
              ...state.branchBaseRefByThreadKey,
              [threadKey]: normalizedBaseRef,
            },
          };
        }),
      selectToolCall: (ref, target) =>
        set((state) => ({
          byThreadKey: {
            ...state.byThreadKey,
            [scopedThreadKey(ref)]: { kind: "tool-call", ...target },
          },
        })),
      selectTurn: (ref, turnId, filePath) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                kind: "turn",
                turnId,
                filePath: filePath ?? null,
                revealRequestId: previous?.kind === "turn" ? previous.revealRequestId + 1 : 1,
              },
            },
          };
        }),
      selectCommit: (ref, sha) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const baseRef = branchBaseRef(state, threadKey);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "commit", sha, baseRef },
            },
            branchBaseRefByThreadKey: { ...state.branchBaseRefByThreadKey, [threadKey]: baseRef },
          };
        }),
      selectTaskPin: (ref, pin) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          const normalizedPin: TaskPinDiffSelection = {
            kind: "task-pin",
            checklistItemId: pin.checklistItemId.trim(),
            taskLabel: pin.taskLabel.trim(),
            baseSha: pin.baseSha.trim(),
            files: normalizeTaskPinFiles(pin.files),
            root: pin.root?.trim() || null,
            verifyCmd: pin.verifyCmd?.trim() || null,
            receiptId: pin.receiptId?.trim() || null,
            includeAllWorkspaceFiles: pin.includeAllWorkspaceFiles ?? false,
          };
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: normalizedPin,
            },
            branchBaseRefByThreadKey:
              previous?.kind === "branch" || previous?.kind === "commit"
                ? { ...state.branchBaseRefByThreadKey, [threadKey]: previous.baseRef }
                : state.branchBaseRefByThreadKey,
          };
        }),
      setTaskPinIncludeAllFiles: (ref, includeAllWorkspaceFiles) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          if (
            previous?.kind !== "task-pin" ||
            previous.includeAllWorkspaceFiles === includeAllWorkspaceFiles
          ) {
            return state;
          }
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                ...previous,
                includeAllWorkspaceFiles,
              },
            },
          };
        }),
      clearTaskPin: (ref) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "branch", baseRef: branchBaseRef(state, threadKey) },
            },
          };
        }),
      reconcileTurnSelection: (ref, availableTurnIds) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          const latestTurnId = availableTurnIds[0];
          if (
            previous?.kind !== "turn" ||
            latestTurnId === undefined ||
            availableTurnIds.includes(previous.turnId)
          ) {
            return state;
          }
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { ...previous, turnId: latestTurnId },
            },
          };
        }),
      removeThread: (ref) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          if (!(threadKey in state.byThreadKey) && !(threadKey in state.branchBaseRefByThreadKey)) {
            return state;
          }
          const { [threadKey]: _removed, ...byThreadKey } = state.byThreadKey;
          const { [threadKey]: _removedBaseRef, ...branchBaseRefByThreadKey } =
            state.branchBaseRefByThreadKey;
          return { byThreadKey, branchBaseRefByThreadKey };
        }),
    }),
    {
      name: "eccode:diff-panel-state:v1",
      version: 2,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        byThreadKey: state.byThreadKey,
        branchBaseRefByThreadKey: state.branchBaseRefByThreadKey,
      }),
    },
  ),
);

interface DiffPanelSessionStoreState {
  collapsedFileKeysByScopeKey: Record<string, ReadonlySet<string>>;
  updateCollapsedFileKeys: (
    scopeKey: string,
    defaults: ReadonlySet<string>,
    update: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => void;
  // Null follows the diffIgnoreWhitespace setting until the panel toggle is used.
  ignoreWhitespace: boolean | null;
  setIgnoreWhitespace: (ignoreWhitespace: boolean) => void;
  verifyRequestIdByThreadKey: Record<string, number>;
  requestVerifyDiff: (ref: ScopedThreadRef) => void;
  consumeVerifyRequest: (ref: ScopedThreadRef, requestId: number) => void;
}

// Session-only so folds and the whitespace toggle survive right-panel switches without
// changing reload defaults.
export const useDiffPanelSessionStore = create<DiffPanelSessionStoreState>()((set) => ({
  collapsedFileKeysByScopeKey: {},
  updateCollapsedFileKeys: (scopeKey, defaults, update) =>
    set((state) => {
      const current = state.collapsedFileKeysByScopeKey[scopeKey] ?? defaults;
      const next = update(current);
      if (next === current) return state;
      return {
        collapsedFileKeysByScopeKey: { ...state.collapsedFileKeysByScopeKey, [scopeKey]: next },
      };
    }),
  ignoreWhitespace: null,
  setIgnoreWhitespace: (ignoreWhitespace) => set({ ignoreWhitespace }),
  verifyRequestIdByThreadKey: {},
  requestVerifyDiff: (ref) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const nextRequestId = (state.verifyRequestIdByThreadKey[threadKey] ?? 0) + 1;
      return {
        verifyRequestIdByThreadKey: {
          ...state.verifyRequestIdByThreadKey,
          [threadKey]: nextRequestId,
        },
      };
    }),
  consumeVerifyRequest: (ref, requestId) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      if (state.verifyRequestIdByThreadKey[threadKey] !== requestId) return state;
      const { [threadKey]: _removed, ...verifyRequestIdByThreadKey } =
        state.verifyRequestIdByThreadKey;
      return { verifyRequestIdByThreadKey };
    }),
}));

export function selectThreadDiffPanelSelection(
  byThreadKey: Record<string, DiffPanelSelection>,
  ref: ScopedThreadRef | null | undefined,
): DiffPanelSelection {
  if (!ref) return DEFAULT_SELECTION;
  return byThreadKey[scopedThreadKey(ref)] ?? DEFAULT_SELECTION;
}

export function selectThreadBranchBaseRef(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey">,
  ref: ScopedThreadRef | null | undefined,
): string | null {
  return ref ? branchBaseRef(state, scopedThreadKey(ref)) : null;
}

export function resolveToolCallDiffTarget(
  target: ToolCallDiffTarget,
  items: ReadonlyArray<ThreadStructureVisibleTurnItem>,
): ToolCallDiffTarget {
  const row = items.find(
    (row) => row.sourceThreadId === target.threadId && row.sourceItemId === target.itemId,
  );
  if (row?.item.type !== "file_change") return target;
  const revision = turnItemDetailRevision(row.item);
  return revision === target.revision ? target : { ...target, revision };
}
