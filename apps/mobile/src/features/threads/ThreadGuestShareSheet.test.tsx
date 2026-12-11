import {
  EnvironmentId,
  GuestShareId,
  ThreadId,
  type ThreadGuestShare,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, sharing, created } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  created: {
    share: undefined as ThreadGuestShare | null | undefined,
    updatedAt: "1970-01-01T00:00:00.000Z",
    command: vi.fn(),
  },
  sharing: {
    messages: [] as Array<{ status: "pending" | "dismissed" }>,
    enabled: true,
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  Share: {},
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => {} }),
  usePreventRemove: () => {},
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => {
  type FixtureAtom = { value?: unknown; read?: (get: (atom: FixtureAtom) => unknown) => unknown };
  const read = (atom: FixtureAtom): unknown => {
    if (atom.value === "config") {
      return new Map([["test", { settings: { guestSharingEnabled: sharing.enabled } }]]);
    }
    if (atom.value === "thread") {
      return {
        projection: {
          thread: {
            updatedAt: DateTime.makeUnsafe(created.updatedAt),
            guestShare:
              created.share !== undefined
                ? created.share
                : {
                    guestName: null,
                    expiresAt: "1970-01-01T00:00:01.000Z",
                    messages: sharing.messages,
                  },
          },
        },
      };
    }
    return atom.read ? atom.read(read) : atom.value;
  };
  return {
    useAtomValue: (atom: FixtureAtom, select?: (value: unknown) => unknown) =>
      select ? select(read(atom)) : read(atom),
  };
});
vi.mock("../../state/server", () => ({
  serverEnvironment: { createGuestShare: { permissionAtom: () => ({ value: true }) } },
  environmentServerConfigsAtom: { value: "config" },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    threadAtom: () => ({ value: "thread" }),
    statusAtom: () => ({ value: "ready" }),
    errorAtom: () => ({ value: null }),
  },
  threadEnvironment: { closeGuestShare: {} },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => created.command }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({
  confirm: ({ onConfirm }: { onConfirm: () => void }) => onConfirm(),
}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: () => true }));

import { ThreadGuestShareSheet } from "./ThreadGuestShareSheet";
import { ThreadGuestShareBar } from "./ThreadGuestShareBar";

it("shows a paused link while preserving the owner's ability to revoke it", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sharing.enabled = true;
  created.share = {
    id: GuestShareId.make("status"),
    host: "env.ec.test",
    createdAt: "1970-01-01T00:00:00.000Z",
    expiresAt: "1970-01-01T00:00:01.000Z",
    guestName: "Sam",
    messages: [],
  };
  created.command.mockClear().mockResolvedValue({ _tag: "Success", value: undefined });
  const container = document.createElement("div");
  const root = createRoot(container);
  const threadRef = {
    environmentId: EnvironmentId.make("test"),
    threadId: ThreadId.make("thread"),
  };
  const renderBar = () =>
    root.render(<ThreadGuestShareBar threadRef={threadRef} canOperateThread />);
  try {
    await act(renderBar);
    expect(container.textContent).toContain("Sam is a guest");
    sharing.enabled = false;
    await act(renderBar);
    expect(container.textContent).toContain("Guest link paused");
    await act(async () => container.querySelector("button")!.click());
    expect(created.command).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(container.textContent).toContain("Guest link expired");
  } finally {
    act(() => root.unmount());
    sharing.enabled = true;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("stops treating a retained guest link as active when it expires", async () => {
  sharing.messages = [];
  created.share = undefined;
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const renderSheet = () =>
    root.render(
      <ThreadGuestShareSheet
        route={{
          params: {
            environmentId: EnvironmentId.make("test"),
            threadId: ThreadId.make("thread"),
          },
        }}
      />,
    );
  try {
    await act(renderSheet);
    expect(container.textContent).toContain("A guest link is active.");
    expect(container.querySelector("button")?.textContent).toBe("Create new link");

    await act(() => vi.advanceTimersByTimeAsync(1000));

    expect(container.textContent).not.toContain("A guest link is active.");
    expect(container.querySelector("button")?.textContent).toBe("Create link");
    sharing.messages = [{ status: "pending" }];
    await act(renderSheet);
    expect(container.querySelector("button")?.disabled).toBe(true);
    expect(container.textContent).toContain("Send or dismiss pending guest messages");

    sharing.messages = [{ status: "dismissed" }];
    await act(renderSheet);
    expect(container.querySelector("button")?.disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(["expired", "stopped", "replaced", "redeemed"] as const)(
  "hides a created link after it is %s, while keeping it through projection catch-up",
  async (change) => {
    created.share = undefined;
    created.updatedAt = "1970-01-01T00:00:00.000Z";
    sharing.messages = [];
    const share: ThreadGuestShare = {
      id: GuestShareId.make("created"),
      host: "env.ec.test",
      createdAt: "1970-01-01T00:00:00.100Z",
      expiresAt: "1970-01-01T00:00:01.000Z",
      guestName: null,
      messages: [],
    };
    const url = "https://env.ec.test/guest#invite";
    created.command.mockResolvedValue({ _tag: "Success", value: { url, share } });
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const renderSheet = () =>
      root.render(
        <ThreadGuestShareSheet
          route={{
            params: {
              environmentId: EnvironmentId.make("test"),
              threadId: ThreadId.make("thread"),
            },
          }}
        />,
      );
    try {
      await act(renderSheet);
      await act(async () => container.querySelector("button")!.click());
      expect(container.textContent).toContain(url);
      created.share = share;
      created.updatedAt = share.createdAt;
      await act(renderSheet);
      expect(container.textContent).toContain(url);
      expect(container.textContent).toContain("Copy");
      if (change === "expired") {
        await act(() => vi.advanceTimersByTimeAsync(1000));
      } else {
        created.updatedAt = "1970-01-01T00:00:00.200Z";
        created.share =
          change === "redeemed"
            ? { ...share, guestName: "Sam" }
            : { ...share, id: GuestShareId.make("other") };
        if (change === "stopped") created.share = null;
        await act(renderSheet);
      }
      expect(container.textContent).not.toContain(url);
      expect(container.textContent).not.toContain("Copy");
      expect(container.textContent).not.toContain("Share");
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
      created.command.mockReset();
      created.share = undefined;
    }
  },
);
