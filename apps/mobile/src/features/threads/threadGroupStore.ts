import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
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
  type ThreadGroup,
  type ThreadGroupState,
} from "@egresscode/client-runtime/state/thread-groups";
import { writeFileAtomically } from "../../lib/atomic-file";
import { SerializedAsyncQueue } from "../../lib/serialized-async-queue";
import { appAtomRegistry } from "../../state/atom-registry";

export type MobileThreadGroupError = "read_failed" | "write_failed" | "incompatible_version" | null;

export interface MobileThreadGroupStoreSnapshot {
  readonly state: ThreadGroupState;
  readonly orderedGroups: ReadonlyArray<ThreadGroup>;
  readonly ready: boolean;
  readonly error: MobileThreadGroupError;
  readonly writeBlocked: boolean;
}

export interface MobileThreadGroupFileAdapter {
  read(): Promise<string | null>;
  write(contents: string): Promise<void>;
}

const defaultFileAdapter: MobileThreadGroupFileAdapter = {
  read: async () => {
    const { Directory, File, Paths } = await import("expo-file-system");
    const directory = new Directory(Paths.document, "thread-groups");
    directory.create({ idempotent: true, intermediates: true });
    const file = new File(directory, "groups.json");
    if (!file.exists) {
      return null;
    }
    return file.text();
  },
  write: async (contents: string) => {
    const { Directory, File, Paths } = await import("expo-file-system");
    const directory = new Directory(Paths.document, "thread-groups");
    directory.create({ idempotent: true, intermediates: true });
    const file = new File(directory, "groups.json");
    await writeFileAtomically(file, contents);
  },
};

function makeSnapshot(
  state: ThreadGroupState,
  ready: boolean,
  error: MobileThreadGroupError,
  writeBlocked: boolean,
): MobileThreadGroupStoreSnapshot {
  return {
    state,
    orderedGroups: orderThreadGroups(state.groups),
    ready,
    error,
    writeBlocked,
  };
}

export function createMobileThreadGroupStore(options?: {
  readonly adapter?: MobileThreadGroupFileAdapter;
  readonly createId?: () => string;
}) {
  const adapter = options?.adapter ?? defaultFileAdapter;
  const createId = options?.createId ?? createThreadGroupId;
  const atom = Atom.make<MobileThreadGroupStoreSnapshot>(
    makeSnapshot(EMPTY_THREAD_GROUPS_STATE, false, null, false),
  ).pipe(Atom.keepAlive);
  const queue = new SerializedAsyncQueue();
  let loading: Promise<void> | null = null;
  let savedState: ThreadGroupState = EMPTY_THREAD_GROUPS_STATE;

  const setSnapshot = (next: MobileThreadGroupStoreSnapshot) => {
    appAtomRegistry.set(atom, next);
  };

  const load = () => {
    if (loading) return loading;
    loading = (async () => {
      try {
        const raw = await adapter.read();
        const parsed = parseThreadGroupsState(raw);
        savedState = parsed.state;
        setSnapshot(
          makeSnapshot(
            parsed.state,
            true,
            parsed.incompatibleVersion ? "incompatible_version" : null,
            parsed.incompatibleVersion,
          ),
        );
      } catch {
        setSnapshot(makeSnapshot(EMPTY_THREAD_GROUPS_STATE, false, "read_failed", true));
        loading = null;
      }
    })();
    return loading;
  };

  const persistLatest = () =>
    queue.run(async () => {
      const current = appAtomRegistry.get(atom);
      if (!current.ready || current.writeBlocked || current.state === savedState) {
        return;
      }
      const targetState = current.state;
      try {
        await adapter.write(encodeThreadGroupsState(targetState));
        savedState = targetState;
        const latest = appAtomRegistry.get(atom);
        if (latest.error === "write_failed") {
          setSnapshot(makeSnapshot(latest.state, latest.ready, null, latest.writeBlocked));
        }
      } catch {
        const latest = appAtomRegistry.get(atom);
        setSnapshot(makeSnapshot(latest.state, latest.ready, "write_failed", latest.writeBlocked));
      }
    });

  const commit = (transform: (current: ThreadGroupState) => ThreadGroupState): boolean => {
    const current = appAtomRegistry.get(atom);
    if (!current.ready || current.writeBlocked) {
      return false;
    }
    const nextState = transform(current.state);
    if (nextState === current.state) {
      return false;
    }
    setSnapshot(makeSnapshot(nextState, true, current.error, false));
    void persistLatest();
    return true;
  };

  const flush = () => persistLatest();

  const resetForTests = () => {
    loading = null;
    savedState = EMPTY_THREAD_GROUPS_STATE;
    setSnapshot(makeSnapshot(EMPTY_THREAD_GROUPS_STATE, false, null, false));
  };

  return {
    atom,
    load,
    flush,
    createGroup: (name: string) => {
      const id = createId();
      return commit((state) => createThreadGroup(state, { id, name }));
    },
    renameGroup: (groupId: string, name: string) =>
      commit((state) => renameThreadGroup(state, groupId, name)),
    setGroupPinned: (groupId: string, pinned: boolean) =>
      commit((state) => setThreadGroupPinned(state, groupId, pinned)),
    removeGroup: (groupId: string) => commit((state) => removeThreadGroup(state, groupId)),
    addMember: (groupId: string, ref: ScopedThreadRef) =>
      commit((state) => addThreadToGroup(state, groupId, ref)),
    removeMember: (groupId: string, ref: ScopedThreadRef) =>
      commit((state) => removeThreadFromGroup(state, groupId, ref)),
    resetForTests,
  };
}

export const mobileThreadGroupStore = createMobileThreadGroupStore();

const hydrateMobileThreadGroupsAtom = Atom.make(() => {
  void mobileThreadGroupStore.load();
  return true;
});

export function useMobileThreadGroups() {
  useAtomValue(hydrateMobileThreadGroupsAtom);
  const snapshot = useAtomValue(mobileThreadGroupStore.atom);
  return {
    ...snapshot,
    createGroup: mobileThreadGroupStore.createGroup,
    renameGroup: mobileThreadGroupStore.renameGroup,
    setGroupPinned: mobileThreadGroupStore.setGroupPinned,
    removeGroup: mobileThreadGroupStore.removeGroup,
    addMember: mobileThreadGroupStore.addMember,
    removeMember: mobileThreadGroupStore.removeMember,
  };
}
