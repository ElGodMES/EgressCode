import { useSyncExternalStore } from "react";
import type { ScopedThreadRef } from "@egresscode/contracts";
import {
  addThreadToGroup,
  createThreadGroup,
  createThreadGroupId,
  EMPTY_THREAD_GROUPS_STATE,
  encodeThreadGroupsState,
  orderThreadGroups,
  parseThreadGroupsState,
  removeThreadFromGroup,
  removeThreadGroup,
  renameThreadGroup,
  setThreadGroupPinned,
  THREAD_GROUPS_STORAGE_KEY,
  type ThreadGroup,
  type ThreadGroupState,
} from "@egresscode/client-runtime/state/thread-groups";

export type ThreadGroupStoreError = "read_failed" | "write_failed" | "incompatible_version" | null;

export interface ThreadGroupSnapshot {
  readonly state: ThreadGroupState;
  readonly orderedGroups: ReadonlyArray<ThreadGroup>;
  readonly error: ThreadGroupStoreError;
  readonly writeBlocked: boolean;
}

export interface ThreadGroupStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getBrowserStorage(): ThreadGroupStorageAdapter | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function makeSnapshot(
  state: ThreadGroupState,
  error: ThreadGroupStoreError,
  writeBlocked: boolean,
): ThreadGroupSnapshot {
  return {
    state,
    orderedGroups: orderThreadGroups(state.groups),
    error,
    writeBlocked,
  };
}

function createThreadGroupStore(options?: {
  readonly storage?: ThreadGroupStorageAdapter | null;
  readonly storageKey?: string;
  readonly createId?: () => string;
}) {
  const storageKey = options?.storageKey ?? THREAD_GROUPS_STORAGE_KEY;
  const createId = options?.createId ?? createThreadGroupId;
  const resolveStorage = () =>
    options && "storage" in options ? options.storage : getBrowserStorage();

  const listeners = new Set<() => void>();
  let initialized = false;
  let lastRaw: string | null | undefined = undefined;
  let snapshot: ThreadGroupSnapshot = makeSnapshot(EMPTY_THREAD_GROUPS_STATE, null, false);

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const refreshFromStorage = (force: boolean) => {
    const storage = resolveStorage();
    if (!storage) {
      initialized = true;
      lastRaw = undefined;
      if (
        snapshot.state === EMPTY_THREAD_GROUPS_STATE &&
        snapshot.error === null &&
        !snapshot.writeBlocked
      ) {
        return;
      }
      snapshot = makeSnapshot(EMPTY_THREAD_GROUPS_STATE, null, false);
      return;
    }
    try {
      const raw = storage.getItem(storageKey);
      initialized = true;
      if (
        !force &&
        lastRaw !== undefined &&
        raw === lastRaw &&
        snapshot.error !== "read_failed" &&
        snapshot.error !== "write_failed"
      ) {
        return;
      }
      const parsed = parseThreadGroupsState(raw);
      lastRaw = raw;
      snapshot = makeSnapshot(
        parsed.state,
        parsed.incompatibleVersion ? "incompatible_version" : null,
        parsed.incompatibleVersion,
      );
    } catch {
      initialized = true;
      lastRaw = undefined;
      if (snapshot.error === "read_failed" && snapshot.writeBlocked) {
        return;
      }
      snapshot = makeSnapshot(EMPTY_THREAD_GROUPS_STATE, "read_failed", true);
    }
  };

  const ensureInitialized = () => {
    if (initialized) return;
    refreshFromStorage(false);
  };

  const commit = (nextState: ThreadGroupState): boolean => {
    ensureInitialized();
    if (snapshot.writeBlocked) {
      return false;
    }
    if (nextState === snapshot.state) {
      return false;
    }
    const storage = resolveStorage();
    let error: ThreadGroupStoreError = null;
    if (storage) {
      try {
        const encoded = encodeThreadGroupsState(nextState);
        storage.setItem(storageKey, encoded);
        lastRaw = encoded;
      } catch {
        error = "write_failed";
        lastRaw = undefined;
      }
    } else {
      lastRaw = undefined;
    }
    snapshot = makeSnapshot(nextState, error, false);
    emit();
    return true;
  };

  const reload = () => {
    refreshFromStorage(true);
    emit();
  };

  const handleStorageEvent = (event: StorageEvent) => {
    if (event.key !== null && event.key !== storageKey) {
      return;
    }
    reload();
  };

  const subscribe = (listener: () => void) => {
    const isFirstSubscriber = listeners.size === 0;
    if (!initialized || isFirstSubscriber) {
      refreshFromStorage(false);
    }
    listeners.add(listener);
    if (isFirstSubscriber && typeof window !== "undefined" && !(options && "storage" in options)) {
      window.addEventListener("storage", handleStorageEvent);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        if (typeof window !== "undefined" && !(options && "storage" in options)) {
          window.removeEventListener("storage", handleStorageEvent);
        }
        initialized = false;
      }
    };
  };

  const getSnapshot = () => {
    ensureInitialized();
    return snapshot;
  };

  return {
    getSnapshot,
    subscribe,
    reload,
    createGroup: (name: string) => {
      ensureInitialized();
      const id = createId();
      return commit(createThreadGroup(snapshot.state, { id, name }));
    },
    renameGroup: (groupId: string, name: string) => {
      ensureInitialized();
      return commit(renameThreadGroup(snapshot.state, groupId, name));
    },
    setGroupPinned: (groupId: string, pinned: boolean) => {
      ensureInitialized();
      return commit(setThreadGroupPinned(snapshot.state, groupId, pinned));
    },
    removeGroup: (groupId: string) => {
      ensureInitialized();
      return commit(removeThreadGroup(snapshot.state, groupId));
    },
    addMember: (groupId: string, ref: ScopedThreadRef) => {
      ensureInitialized();
      return commit(addThreadToGroup(snapshot.state, groupId, ref));
    },
    removeMember: (groupId: string, ref: ScopedThreadRef) => {
      ensureInitialized();
      return commit(removeThreadFromGroup(snapshot.state, groupId, ref));
    },
    resetForTests: () => {
      initialized = false;
      lastRaw = undefined;
      snapshot = makeSnapshot(EMPTY_THREAD_GROUPS_STATE, null, false);
      emit();
    },
  };
}

export const threadGroupStore = createThreadGroupStore();

export function useThreadGroups() {
  const snapshot = useSyncExternalStore(
    threadGroupStore.subscribe,
    threadGroupStore.getSnapshot,
    threadGroupStore.getSnapshot,
  );
  return {
    ...snapshot,
    createGroup: threadGroupStore.createGroup,
    renameGroup: threadGroupStore.renameGroup,
    setGroupPinned: threadGroupStore.setGroupPinned,
    removeGroup: threadGroupStore.removeGroup,
    addMember: threadGroupStore.addMember,
    removeMember: threadGroupStore.removeMember,
  };
}
