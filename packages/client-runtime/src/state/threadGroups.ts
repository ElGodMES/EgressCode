import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@egresscode/contracts";
import * as Schema from "effect/Schema";
import { scopedThreadKey } from "../environment/scoped.ts";

export const THREAD_GROUPS_VERSION = 1 as const;
export const THREAD_GROUPS_STORAGE_KEY = "eccode:thread-groups:v1";
export const THREAD_GROUPS_EXPANDED_KEY = "eccode:thread-groups-expanded:v1";
export const THREAD_GROUP_MAX_NAME_LENGTH = 80;

export const ThreadGroupMemberSchema = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
});

export const ThreadGroupSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  pinned: Schema.Boolean,
  members: Schema.Array(ThreadGroupMemberSchema),
});

export const ThreadGroupDocumentSchema = Schema.Struct({
  version: Schema.Literal(THREAD_GROUPS_VERSION),
  groups: Schema.Array(ThreadGroupSchema),
});

export interface ThreadGroup {
  readonly id: string;
  readonly name: string;
  readonly pinned: boolean;
  readonly members: ReadonlyArray<ScopedThreadRef>;
}

export interface ThreadGroupState {
  readonly version: typeof THREAD_GROUPS_VERSION;
  readonly groups: ReadonlyArray<ThreadGroup>;
}

export interface ParsedThreadGroupsState {
  readonly state: ThreadGroupState;
  readonly recovered: boolean;
  /** True when the stored payload had a different version or unparseable non-empty content. */
  readonly incompatibleVersion: boolean;
}

export interface ResolvedThreadGroupMember<T> {
  readonly ref: ScopedThreadRef;
  readonly key: string;
  readonly thread: T;
}

export interface UnavailableThreadGroupMember {
  readonly ref: ScopedThreadRef;
  readonly key: string;
}

export interface ResolvedThreadGroupMembers<T> {
  readonly available: ReadonlyArray<ResolvedThreadGroupMember<T>>;
  readonly unavailable: ReadonlyArray<UnavailableThreadGroupMember>;
}

export const EMPTY_THREAD_GROUPS_STATE: ThreadGroupState = {
  version: THREAD_GROUPS_VERSION,
  groups: [],
};

const encodeDocument = Schema.encodeSync(Schema.fromJsonString(ThreadGroupDocumentSchema));
let fallbackIdCounter = 0;

export function createThreadGroupId(): string {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `group-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  fallbackIdCounter += 1;
  return `group-fallback-${fallbackIdCounter}`;
}

export function normalizeThreadGroupName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.slice(0, THREAD_GROUP_MAX_NAME_LENGTH);
}

function normalizeMemberRef(value: unknown): ScopedThreadRef | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const candidate = value as { environmentId?: unknown; threadId?: unknown };
  if (typeof candidate.environmentId !== "string" || typeof candidate.threadId !== "string") {
    return null;
  }
  const environmentId = candidate.environmentId.trim();
  const threadId = candidate.threadId.trim();
  if (environmentId.length === 0 || threadId.length === 0) {
    return null;
  }
  return {
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
  };
}

export function dedupeThreadGroupMembers(
  members: ReadonlyArray<ScopedThreadRef>,
): ReadonlyArray<ScopedThreadRef> {
  const seen = new Set<string>();
  const deduped: ScopedThreadRef[] = [];
  for (const member of members) {
    const normalized = normalizeMemberRef(member);
    if (!normalized) continue;
    const key = scopedThreadKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(normalized);
  }
  return deduped;
}

export function createThreadGroup(
  state: ThreadGroupState,
  input: {
    readonly id: string;
    readonly name: string;
    readonly pinned?: boolean;
    readonly members?: ReadonlyArray<ScopedThreadRef>;
  },
): ThreadGroupState {
  const id = input.id.trim();
  const name = normalizeThreadGroupName(input.name);
  if (id.length === 0 || name === null) {
    return state;
  }
  if (state.groups.some((group) => group.id === id)) {
    return state;
  }
  const group: ThreadGroup = {
    id,
    name,
    pinned: Boolean(input.pinned),
    members: dedupeThreadGroupMembers(input.members ?? []),
  };
  return {
    version: THREAD_GROUPS_VERSION,
    groups: [...state.groups, group],
  };
}

export function renameThreadGroup(
  state: ThreadGroupState,
  groupId: string,
  rawName: string,
): ThreadGroupState {
  const name = normalizeThreadGroupName(rawName);
  if (name === null) {
    return state;
  }
  let changed = false;
  const groups = state.groups.map((group) => {
    if (group.id !== groupId || group.name === name) {
      return group;
    }
    changed = true;
    return { ...group, name };
  });
  return changed ? { version: THREAD_GROUPS_VERSION, groups } : state;
}

export function setThreadGroupPinned(
  state: ThreadGroupState,
  groupId: string,
  pinned: boolean,
): ThreadGroupState {
  let changed = false;
  const groups = state.groups.map((group) => {
    if (group.id !== groupId || group.pinned === pinned) {
      return group;
    }
    changed = true;
    return { ...group, pinned };
  });
  return changed ? { version: THREAD_GROUPS_VERSION, groups } : state;
}

export function removeThreadGroup(state: ThreadGroupState, groupId: string): ThreadGroupState {
  const groups = state.groups.filter((group) => group.id !== groupId);
  if (groups.length === state.groups.length) {
    return state;
  }
  return { version: THREAD_GROUPS_VERSION, groups };
}

export function addThreadToGroup(
  state: ThreadGroupState,
  groupId: string,
  ref: ScopedThreadRef,
): ThreadGroupState {
  const normalized = normalizeMemberRef(ref);
  if (!normalized) {
    return state;
  }
  const targetKey = scopedThreadKey(normalized);
  let changed = false;
  const groups = state.groups.map((group) => {
    if (group.id !== groupId) {
      return group;
    }
    if (group.members.some((member) => scopedThreadKey(member) === targetKey)) {
      return group;
    }
    changed = true;
    return { ...group, members: [...group.members, normalized] };
  });
  return changed ? { version: THREAD_GROUPS_VERSION, groups } : state;
}

export function removeThreadFromGroup(
  state: ThreadGroupState,
  groupId: string,
  ref: ScopedThreadRef,
): ThreadGroupState {
  const targetKey = scopedThreadKey(ref);
  let changed = false;
  const groups = state.groups.map((group) => {
    if (group.id !== groupId) {
      return group;
    }
    const members = group.members.filter((member) => scopedThreadKey(member) !== targetKey);
    if (members.length === group.members.length) {
      return group;
    }
    changed = true;
    return { ...group, members };
  });
  return changed ? { version: THREAD_GROUPS_VERSION, groups } : state;
}

export function orderThreadGroups(groups: ReadonlyArray<ThreadGroup>): ReadonlyArray<ThreadGroup> {
  const pinned: ThreadGroup[] = [];
  const unpinned: ThreadGroup[] = [];
  for (const group of groups) {
    if (group.pinned) {
      pinned.push(group);
    } else {
      unpinned.push(group);
    }
  }
  return [...pinned, ...unpinned];
}

export function resolveThreadGroupMembers<T>(
  group: ThreadGroup,
  visibleThreadsByKey: ReadonlyMap<string, T>,
  hiddenThreadKeys?: ReadonlySet<string>,
): ResolvedThreadGroupMembers<T> {
  const available: ResolvedThreadGroupMember<T>[] = [];
  const unavailable: UnavailableThreadGroupMember[] = [];
  for (const ref of group.members) {
    const key = scopedThreadKey(ref);
    if (hiddenThreadKeys?.has(key)) {
      continue;
    }
    const thread = visibleThreadsByKey.get(key);
    if (thread !== undefined) {
      available.push({ ref, key, thread });
    } else {
      unavailable.push({ ref, key });
    }
  }
  return { available, unavailable };
}

export function encodeThreadGroupsState(state: ThreadGroupState): string {
  return encodeDocument({
    version: THREAD_GROUPS_VERSION,
    groups: state.groups.map((group) => ({
      id: group.id,
      name: group.name,
      pinned: group.pinned,
      members: group.members.map((member) => ({
        environmentId: member.environmentId,
        threadId: member.threadId,
      })),
    })),
  });
}

export function parseThreadGroupsState(raw: string | null | undefined): ParsedThreadGroupsState {
  if (raw == null || raw.trim().length === 0) {
    return { state: EMPTY_THREAD_GROUPS_STATE, recovered: false, incompatibleVersion: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: EMPTY_THREAD_GROUPS_STATE, recovered: true, incompatibleVersion: false };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { state: EMPTY_THREAD_GROUPS_STATE, recovered: true, incompatibleVersion: false };
  }
  const envelope = parsed as { version?: unknown; groups?: unknown };
  if (envelope.version !== THREAD_GROUPS_VERSION) {
    return { state: EMPTY_THREAD_GROUPS_STATE, recovered: true, incompatibleVersion: true };
  }
  if (!Array.isArray(envelope.groups)) {
    return { state: EMPTY_THREAD_GROUPS_STATE, recovered: true, incompatibleVersion: false };
  }

  const seenGroupIds = new Set<string>();
  const groups: ThreadGroup[] = [];
  let recovered = false;

  for (const rawGroup of envelope.groups) {
    if (typeof rawGroup !== "object" || rawGroup === null || Array.isArray(rawGroup)) {
      recovered = true;
      continue;
    }
    const candidate = rawGroup as {
      id?: unknown;
      name?: unknown;
      pinned?: unknown;
      members?: unknown;
    };
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const name =
      typeof candidate.name === "string" ? normalizeThreadGroupName(candidate.name) : null;
    if (id.length === 0 || name === null || seenGroupIds.has(id)) {
      recovered = true;
      continue;
    }
    if (candidate.pinned !== undefined && typeof candidate.pinned !== "boolean") {
      recovered = true;
    }
    const members: ScopedThreadRef[] = [];
    if (Array.isArray(candidate.members)) {
      const seenMembers = new Set<string>();
      for (const rawMember of candidate.members) {
        const ref = normalizeMemberRef(rawMember);
        if (!ref) {
          recovered = true;
          continue;
        }
        const key = scopedThreadKey(ref);
        if (seenMembers.has(key)) {
          recovered = true;
          continue;
        }
        seenMembers.add(key);
        members.push(ref);
      }
    } else if (candidate.members !== undefined) {
      recovered = true;
    }
    seenGroupIds.add(id);
    groups.push({
      id,
      name,
      pinned: candidate.pinned === true,
      members,
    });
  }

  return {
    state: {
      version: THREAD_GROUPS_VERSION,
      groups,
    },
    recovered,
    incompatibleVersion: false,
  };
}

export function decodeThreadGroupsState(raw: string | null | undefined): ThreadGroupState {
  return parseThreadGroupsState(raw).state;
}
