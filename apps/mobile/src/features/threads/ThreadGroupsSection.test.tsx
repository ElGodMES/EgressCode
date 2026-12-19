import { isValidElement, type ReactElement, type ReactNode } from "react";
import { EnvironmentId, ProjectId, ThreadId } from "@egresscode/contracts";
import type { EnvironmentThreadShell } from "@egresscode/client-runtime/state/shell";
import { scopedThreadKey, scopeThreadRef } from "@egresscode/client-runtime/environment";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../state/atom-registry";
import { createMobileThreadGroupStore, mobileThreadGroupStore } from "./threadGroupStore";

const reactState = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  reset() {
    this.states = [];
    this.cursor = 0;
  },
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = reactState.cursor++;
      if (!(index in reactState.states)) {
        reactState.states[index] =
          typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const setState = (next: unknown) => {
        reactState.states[index] =
          typeof next === "function"
            ? (next as (prev: unknown) => unknown)(reactState.states[index])
            : next;
      };
      return [reactState.states[index], setState];
    },
    useEffect: () => {},
  };
});

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: Parameters<typeof appAtomRegistry.get>[0]) => appAtomRegistry.get(atom),
}));

vi.mock("gt-react-native", () => ({
  useGT: () => (text: string, vars?: Record<string, unknown>) =>
    vars ? text.replace(/\{(\w+)\}/g, (_match, key: string) => String(vars[key] ?? "")) : text,
}));

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  View: "View",
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: "AppText",
  AppTextInput: "AppTextInput",
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: "SymbolView",
}));

vi.mock("../../components/ui/Button", () => ({
  Button: "Button",
}));

import { ThreadGroupsSection, type ThreadGroupsSectionProps } from "./ThreadGroupsSection";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const project1 = ProjectId.make("proj-1");

function makeThread(
  environmentId: typeof envA,
  id: string,
  title: string,
  overrides?: {
    readonly archivedAt?: string | null;
    readonly delegatedFrom?: ReturnType<typeof scopeThreadRef>;
  },
): EnvironmentThreadShell {
  return {
    environmentId,
    projectId: project1,
    id: ThreadId.make(id),
    title,
    branch: null,
    worktreePath: null,
    modelSelection: { provider: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: overrides?.archivedAt ?? null,
    delegatedFrom: overrides?.delegatedFrom,
    latestTurn: null,
    lastVisitedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasError: false,
    unread: false,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    settledAt: null,
    unsettledAt: null,
    settledOverride: null,
    snoozedAt: null,
    snoozedUntil: null,
    wokeAt: null,
    tags: [],
    parentThreadId: null,
  } as unknown as EnvironmentThreadShell;
}

function findByTestId(
  node: ReactNode,
  testID: string,
): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByTestId(child, testID);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) {
    return null;
  }
  const props = node.props as Record<string, unknown>;
  if (props.testID === testID) {
    return node as ReactElement<Record<string, unknown>>;
  }
  return findByTestId(props.children as ReactNode, testID);
}

function collectText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (!isValidElement(node)) return "";
  return collectText((node.props as Record<string, unknown>).children as ReactNode);
}

function renderSection(props: ThreadGroupsSectionProps): ReactNode {
  reactState.cursor = 0;
  return ThreadGroupsSection(props);
}

describe("mobileThreadGroupStore", () => {
  beforeEach(() => {
    mobileThreadGroupStore.resetForTests();
  });

  it("persists create, rename, pin, add/remove member, and remove across reloads", async () => {
    let saved: string | null = null;
    const adapter = {
      read: vi.fn(async () => saved),
      write: vi.fn(async (contents: string) => {
        saved = contents;
      }),
    };
    let nextId = 0;
    const store = createMobileThreadGroupStore({
      adapter,
      createId: () => `group-${++nextId}`,
    });

    await store.load();
    expect(store.createGroup("Release")).toBe(true);
    expect(store.createGroup("Backlog")).toBe(true);
    expect(store.setGroupPinned("group-2", true)).toBe(true);
    expect(store.renameGroup("group-1", "Ship")).toBe(true);

    const refA = scopeThreadRef(envA, ThreadId.make("t-1"));
    const refB = scopeThreadRef(envB, ThreadId.make("t-1"));
    expect(store.addMember("group-1", refA)).toBe(true);
    expect(store.addMember("group-1", refA)).toBe(false);
    expect(store.addMember("group-1", refB)).toBe(true);
    await store.flush();

    expect(saved).toBeTruthy();

    const reloaded = createMobileThreadGroupStore({ adapter });
    await reloaded.load();
    const snapshot = appAtomRegistry.get(reloaded.atom);
    expect(snapshot.orderedGroups.map((g) => g.id)).toEqual(["group-2", "group-1"]);
    expect(snapshot.state.groups.find((g) => g.id === "group-1")?.members).toEqual([refA, refB]);
  });

  it("refuses to overwrite an incompatible future version", async () => {
    const future = JSON.stringify({ version: 42, groups: [] });
    const adapter = {
      read: vi.fn(async () => future),
      write: vi.fn(async () => undefined),
    };
    const store = createMobileThreadGroupStore({ adapter });
    await store.load();
    expect(store.createGroup("New")).toBe(false);
    await store.flush();
    expect(adapter.write).not.toHaveBeenCalled();
  });

  it("surfaces write failures without crashing", async () => {
    const adapter = {
      read: vi.fn(async () => null),
      write: vi.fn(async () => {
        throw new Error("disk full");
      }),
    };
    const store = createMobileThreadGroupStore({ adapter, createId: () => "g1" });
    await store.load();
    expect(store.createGroup("Work")).toBe(true);
    await store.flush();
    expect(appAtomRegistry.get(store.atom).error).toBe("write_failed");
  });
});

describe("ThreadGroupsSection", () => {
  beforeEach(() => {
    reactState.reset();
    mobileThreadGroupStore.resetForTests();
  });

  it("navigates available members, retains unavailable ones, and hides hidden ones", () => {
    const threadA = makeThread(envA, "t-1", "Alpha");
    const threadB = makeThread(envB, "t-2", "Hidden");
    const offlineRef = scopeThreadRef(envB, ThreadId.make("offline"));
    const onSelectThread = vi.fn();

    appAtomRegistry.set(mobileThreadGroupStore.atom, {
      state: {
        version: 1,
        groups: [
          {
            id: "g1",
            name: "Focus",
            pinned: true,
            members: [
              scopeThreadRef(envA, threadA.id),
              scopeThreadRef(envB, threadB.id),
              offlineRef,
            ],
          },
        ],
      },
      orderedGroups: [
        {
          id: "g1",
          name: "Focus",
          pinned: true,
          members: [scopeThreadRef(envA, threadA.id), scopeThreadRef(envB, threadB.id), offlineRef],
        },
      ],
      ready: true,
      error: null,
      writeBlocked: false,
    });

    const props: ThreadGroupsSectionProps = {
      threads: [threadA, threadB],
      hiddenThreadKeys: new Set([scopedThreadKey(scopeThreadRef(envB, threadB.id))]),
      selectedThreadKey: scopedThreadKey(scopeThreadRef(envA, threadA.id)),
      environmentLabelById: new Map([
        [envA, "Local"],
        [envB, "Remote"],
      ]),
      onSelectThread,
    };

    const collapsedTree = renderSection(props);
    const toggle = findByTestId(collapsedTree, "mobile-thread-groups-toggle");
    expect(toggle).not.toBeNull();
    (toggle!.props.onPress as () => void)();

    const expandedTree = renderSection(props);
    const alphaKey = scopedThreadKey(scopeThreadRef(envA, threadA.id));
    const member = findByTestId(expandedTree, `mobile-thread-group-member-${alphaKey}`);
    expect(member).not.toBeNull();
    (member!.props.onPress as () => void)();
    expect(onSelectThread).toHaveBeenCalledWith(threadA);

    const offlineKey = scopedThreadKey(offlineRef);
    expect(
      findByTestId(expandedTree, `mobile-thread-group-unavailable-${offlineKey}`),
    ).not.toBeNull();
    expect(collectText(expandedTree)).not.toContain("Hidden");
    expect(appAtomRegistry.get(mobileThreadGroupStore.atom).state.groups[0]?.members).toEqual([
      scopeThreadRef(envA, threadA.id),
      scopeThreadRef(envB, threadB.id),
      offlineRef,
    ]);
  });

  it("treats archived shells as unavailable while retaining membership", () => {
    const threadA = makeThread(envA, "t-1", "Alpha");
    const archivedThread = makeThread(envA, "t-archived", "Archived", {
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    const archivedRef = scopeThreadRef(envA, archivedThread.id);
    const archivedKey = scopedThreadKey(archivedRef);

    appAtomRegistry.set(mobileThreadGroupStore.atom, {
      state: {
        version: 1,
        groups: [
          {
            id: "g1",
            name: "Archive check",
            pinned: false,
            members: [archivedRef],
          },
          {
            id: "g2",
            name: "Target",
            pinned: false,
            members: [],
          },
        ],
      },
      orderedGroups: [
        {
          id: "g1",
          name: "Archive check",
          pinned: false,
          members: [archivedRef],
        },
        {
          id: "g2",
          name: "Target",
          pinned: false,
          members: [],
        },
      ],
      ready: true,
      error: null,
      writeBlocked: false,
    });

    const props: ThreadGroupsSectionProps = {
      threads: [threadA, archivedThread],
      selectedThreadKey: archivedKey,
      environmentLabelById: new Map([[envA, "Local"]]),
      onSelectThread: vi.fn(),
    };

    const collapsedTree = renderSection(props);
    (findByTestId(collapsedTree, "mobile-thread-groups-toggle")!.props.onPress as () => void)();
    const expandedTree = renderSection(props);

    expect(
      findByTestId(expandedTree, `mobile-thread-group-unavailable-${archivedKey}`),
    ).not.toBeNull();
    expect(findByTestId(expandedTree, `mobile-thread-group-member-${archivedKey}`)).toBeNull();
    expect(collectText(expandedTree)).not.toContain("Add current thread");
    expect(appAtomRegistry.get(mobileThreadGroupStore.atom).state.groups[0]?.members).toEqual([
      archivedRef,
    ]);
  });

  it("adds the selected delegated child thread ref rather than its parent", () => {
    const parentThread = makeThread(envA, "t-parent", "Parent");
    const childThread = makeThread(envA, "t-child", "Child", {
      delegatedFrom: scopeThreadRef(envA, parentThread.id),
    });
    const childRef = scopeThreadRef(envA, childThread.id);
    const childKey = scopedThreadKey(childRef);

    appAtomRegistry.set(mobileThreadGroupStore.atom, {
      state: {
        version: 1,
        groups: [{ id: "g1", name: "Delegated", pinned: false, members: [] }],
      },
      orderedGroups: [{ id: "g1", name: "Delegated", pinned: false, members: [] }],
      ready: true,
      error: null,
      writeBlocked: false,
    });

    const props: ThreadGroupsSectionProps = {
      threads: [parentThread, childThread],
      selectedThreadKey: childKey,
      environmentLabelById: new Map([[envA, "Local"]]),
      onSelectThread: vi.fn(),
    };

    const collapsedTree = renderSection(props);
    (findByTestId(collapsedTree, "mobile-thread-groups-toggle")!.props.onPress as () => void)();
    const expandedTree = renderSection(props);

    const findButtonByLabel = (
      node: ReactNode,
      label: string,
    ): ReactElement<Record<string, unknown>> | null => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const found = findButtonByLabel(child, label);
          if (found) return found;
        }
        return null;
      }
      if (!isValidElement(node)) return null;
      const nodeProps = node.props as Record<string, unknown>;
      if (node.type === "Button" && nodeProps.label === label) {
        return node as ReactElement<Record<string, unknown>>;
      }
      return findButtonByLabel(nodeProps.children as ReactNode, label);
    };

    const addButton = findButtonByLabel(expandedTree, "Add current thread");
    expect(addButton).not.toBeNull();
    (addButton!.props.onPress as () => void)();

    expect(appAtomRegistry.get(mobileThreadGroupStore.atom).state.groups[0]?.members).toEqual([
      childRef,
    ]);
  });
});
