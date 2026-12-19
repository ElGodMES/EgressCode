import { EnvironmentId, ThreadId } from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import {
  addThreadToGroup,
  createThreadGroup,
  decodeThreadGroupsState,
  EMPTY_THREAD_GROUPS_STATE,
  encodeThreadGroupsState,
  orderThreadGroups,
  parseThreadGroupsState,
  removeThreadFromGroup,
  removeThreadGroup,
  renameThreadGroup,
  resolveThreadGroupMembers,
  setThreadGroupPinned,
  THREAD_GROUP_MAX_NAME_LENGTH,
  THREAD_GROUPS_VERSION,
} from "./threadGroups.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const thread1 = scopeThreadRef(envA, ThreadId.make("thread-1"));
const thread2 = scopeThreadRef(envB, ThreadId.make("thread-1"));
const thread3 = scopeThreadRef(envB, ThreadId.make("thread-3"));

describe("threadGroups", () => {
  it("creates, renames, pins, unpins, and removes groups immutably", () => {
    const initial = EMPTY_THREAD_GROUPS_STATE;
    const withOne = createThreadGroup(initial, { id: "g1", name: "  Release prep  " });
    expect(initial.groups).toHaveLength(0);
    expect(withOne.groups).toEqual([
      { id: "g1", name: "Release prep", pinned: false, members: [] },
    ]);

    expect(createThreadGroup(withOne, { id: "g1", name: "Duplicate id" })).toBe(withOne);
    expect(createThreadGroup(withOne, { id: "g2", name: "   " })).toBe(withOne);

    const renamed = renameThreadGroup(withOne, "g1", "Ship 0.1.52");
    expect(renamed.groups[0]?.name).toBe("Ship 0.1.52");
    expect(withOne.groups[0]?.name).toBe("Release prep");
    expect(renameThreadGroup(renamed, "g1", "  ")).toBe(renamed);

    const withTwo = createThreadGroup(renamed, { id: "g2", name: "Follow-ups" });
    const pinned = setThreadGroupPinned(withTwo, "g2", true);
    expect(orderThreadGroups(pinned.groups).map((g) => g.id)).toEqual(["g2", "g1"]);

    const unpinned = setThreadGroupPinned(pinned, "g2", false);
    expect(orderThreadGroups(unpinned.groups).map((g) => g.id)).toEqual(["g1", "g2"]);

    const removed = removeThreadGroup(unpinned, "g1");
    expect(removed.groups.map((g) => g.id)).toEqual(["g2"]);
    expect(removeThreadGroup(removed, "missing")).toBe(removed);
  });

  it("dedupes members by scoped thread identity across environments without colliding thread IDs", () => {
    let state = createThreadGroup(EMPTY_THREAD_GROUPS_STATE, {
      id: "g1",
      name: "Cross-env",
      members: [thread1, thread1, thread2],
    });
    expect(state.groups[0]?.members).toEqual([thread1, thread2]);

    const duplicate = addThreadToGroup(
      state,
      "g1",
      scopeThreadRef(envA, ThreadId.make("thread-1")),
    );
    expect(duplicate).toBe(state);

    state = addThreadToGroup(state, "g1", thread3);
    expect(state.groups[0]?.members).toEqual([thread1, thread2, thread3]);

    state = removeThreadFromGroup(state, "g1", thread1);
    expect(state.groups[0]?.members).toEqual([thread2, thread3]);
  });

  it("retains unavailable memberships and omits hidden threads from resolution", () => {
    const state = createThreadGroup(EMPTY_THREAD_GROUPS_STATE, {
      id: "g1",
      name: "Active work",
      members: [thread1, thread2, thread3],
    });
    const visible = new Map([[scopedThreadKey(thread1), { title: "Thread 1" }]]);
    const hidden = new Set([scopedThreadKey(thread3)]);

    const resolved = resolveThreadGroupMembers(state.groups[0]!, visible, hidden);
    expect(resolved.available.map((item) => item.key)).toEqual([scopedThreadKey(thread1)]);
    expect(resolved.unavailable.map((item) => item.key)).toEqual([scopedThreadKey(thread2)]);
    expect(state.groups[0]?.members).toEqual([thread1, thread2, thread3]);
  });

  it("round-trips versioned state safely and recovers from malformed or future payloads", () => {
    const state = createThreadGroup(EMPTY_THREAD_GROUPS_STATE, {
      id: "g1",
      name: "x".repeat(THREAD_GROUP_MAX_NAME_LENGTH + 20),
      pinned: true,
      members: [thread1, thread2],
    });
    expect(state.groups[0]?.name.length).toBe(THREAD_GROUP_MAX_NAME_LENGTH);

    const encoded = encodeThreadGroupsState(state);
    expect(JSON.parse(encoded)).toMatchObject({ version: THREAD_GROUPS_VERSION });
    expect(parseThreadGroupsState(encoded)).toEqual({
      state,
      recovered: false,
      incompatibleVersion: false,
    });

    expect(parseThreadGroupsState(null)).toEqual({
      state: EMPTY_THREAD_GROUPS_STATE,
      recovered: false,
      incompatibleVersion: false,
    });
    expect(parseThreadGroupsState("{not-json")).toEqual({
      state: EMPTY_THREAD_GROUPS_STATE,
      recovered: true,
      incompatibleVersion: false,
    });
    expect(parseThreadGroupsState(JSON.stringify({ version: 99, groups: [] }))).toEqual({
      state: EMPTY_THREAD_GROUPS_STATE,
      recovered: true,
      incompatibleVersion: true,
    });

    const sanitized = decodeThreadGroupsState(
      JSON.stringify({
        version: THREAD_GROUPS_VERSION,
        groups: [
          { id: "", name: "Bad id", pinned: false, members: [] },
          {
            id: "g1",
            name: "  Valid  ",
            pinned: true,
            members: [
              { environmentId: "env-a", threadId: "thread-1" },
              { environmentId: "env-a", threadId: "thread-1" },
              { environmentId: "", threadId: "bad" },
            ],
          },
          { id: "g1", name: "Duplicate", pinned: false, members: [] },
        ],
      }),
    );
    expect(sanitized.groups).toEqual([
      { id: "g1", name: "Valid", pinned: true, members: [thread1] },
    ]);
  });
});
