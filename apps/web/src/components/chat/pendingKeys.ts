import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { PastedKey } from "./PastedSecretChips";

type Keys = readonly PastedKey[];
type SaveEntry = { draft: string; token?: symbol; error?: string };
const empty: Keys = [];
// Pending values and ephemeral save state survive composer remounts without entering drafts or undo.
const useKeys = create<ReadonlyMap<string, { draft: string; keys: Keys }>>(() => new Map());
const useSaveState = create<ReadonlyMap<string, SaveEntry>>(() => new Map());

function clearOwnerError(owner: string) {
  const entry = useSaveState.getState().get(owner);
  if (!entry || entry.error === undefined) return;
  useSaveState.setState((state) => {
    const current = state.get(owner);
    if (!current || current.error === undefined) return state;
    const next = new Map(state);
    if (current.token !== undefined) {
      next.set(owner, { draft: current.draft, token: current.token });
    } else {
      next.delete(owner);
    }
    return next;
  }, true);
}

export function isSavingPendingKeys(owner: string) {
  return useSaveState.getState().get(owner)?.token !== undefined;
}

export function isPendingKeySaveActive(owner: string, token: symbol) {
  return useSaveState.getState().get(owner)?.token === token;
}

export function pendingKeyError(owner: string) {
  return useSaveState.getState().get(owner)?.error ?? null;
}

export function usePendingKeySaveState(owner: string) {
  return useSaveState(
    useShallow((state) => {
      const entry = state.get(owner);
      return {
        saving: entry?.token !== undefined,
        error: entry?.error ?? null,
      };
    }),
  );
}

export function beginSavingPendingKeys(owner: string, draft?: string): symbol | null {
  const state = useSaveState.getState();
  if (state.get(owner)?.token !== undefined) return null;
  const token = Symbol();
  const next = new Map(state);
  next.set(owner, {
    draft: draft ?? useKeys.getState().get(owner)?.draft ?? owner,
    token,
  });
  useSaveState.setState(next, true);
  return token;
}

export function finishSavingPendingKeys(owner: string, token: symbol, error: string | null) {
  useSaveState.setState((state) => {
    const entry = state.get(owner);
    if (!entry || entry.token !== token) return state;
    const next = new Map(state);
    if (error !== null && useKeys.getState().has(owner)) {
      next.set(owner, { draft: entry.draft, error });
    } else {
      next.delete(owner);
    }
    return next;
  }, true);
}

export function usePendingKeyOwners() {
  return useKeys(useShallow((state) => new Set(state.keys())));
}

export function pendingKeyOwners() {
  return useKeys.getState().keys();
}

export function hasPendingKeys(owner: string) {
  return useKeys.getState().has(owner);
}

// Discarding a draft can leave a save in flight and a new key with the same numeric id.
export function isPendingKey(owner: string, key: PastedKey) {
  return useKeys.getState().get(owner)?.keys.includes(key) ?? false;
}

export function appendPendingKeys(current: Keys, incoming: readonly Omit<PastedKey, "id">[]): Keys {
  const firstId = (current.at(-1)?.id ?? 0) + 1;
  return [...current, ...incoming.map((key, index) => ({ ...key, id: firstId + index }))];
}

export function movePendingKeys(source: string, target: string) {
  const state = useKeys.getState();
  const entry = state.get(source);
  if (!entry || source === target) return false;
  const next = new Map(state);
  next.delete(source);
  next.set(target, {
    draft: target,
    keys: appendPendingKeys(state.get(target)?.keys ?? empty, entry.keys),
  });
  useKeys.setState(next, true);
  const saveState = useSaveState.getState();
  const sourceSave = saveState.get(source);
  if (sourceSave) {
    const nextSave = new Map(saveState);
    if (sourceSave.token !== undefined) {
      nextSave.set(source, { draft: sourceSave.draft, token: sourceSave.token });
    } else {
      nextSave.delete(source);
    }
    if (sourceSave.error !== undefined) {
      const targetSave = nextSave.get(target);
      if (targetSave?.error === undefined) {
        nextSave.set(target, {
          draft: target,
          ...(targetSave?.token !== undefined ? { token: targetSave.token } : {}),
          error: sourceSave.error,
        });
      }
    }
    useSaveState.setState(nextSave, true);
  }
  return true;
}

export function usePendingKeys(draft: string, owner: string) {
  const keys = useKeys((state) => state.get(owner)?.keys ?? empty);
  const update = (change: (current: Keys) => Keys, target = owner) => {
    let isEmpty = false;
    useKeys.setState((state) => {
      const next = new Map(state);
      const updated = change(state.get(target)?.keys ?? empty);
      isEmpty = updated.length === 0;
      if (updated.length)
        next.set(target, { draft: state.get(target)?.draft ?? target, keys: updated });
      else next.delete(target);
      return next;
    }, true);
    if (isEmpty) clearOwnerError(target);
  };
  return [keys, update] as const;
}

export function setPendingKeys(owner: string, keys: Keys, draft = owner) {
  useKeys.setState((state) => {
    const next = new Map(state);
    if (keys.length) next.set(owner, { draft, keys });
    else next.delete(owner);
    return next;
  }, true);
  if (keys.length === 0) clearOwnerError(owner);
}

export function clearPendingKeySaveStateWhere(matches: (draft: string, owner: string) => boolean) {
  const state = useKeys.getState();
  const saveState = useSaveState.getState();
  if (!saveState.size) return;
  const nextSave = new Map(
    [...saveState].filter(
      ([owner, entry]) => !matches(state.get(owner)?.draft ?? entry.draft, owner),
    ),
  );
  if (nextSave.size !== saveState.size) useSaveState.setState(nextSave, true);
}

export function clearPendingKeysWhere(matches: (draft: string, owner: string) => boolean) {
  clearPendingKeySaveStateWhere(matches);
  const state = useKeys.getState();
  if (state.size) {
    const nextKeys = new Map([...state].filter(([owner, entry]) => !matches(entry.draft, owner)));
    if (nextKeys.size !== state.size) useKeys.setState(nextKeys, true);
  }
}
