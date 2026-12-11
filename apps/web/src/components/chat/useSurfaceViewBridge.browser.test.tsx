import { RegistryContext } from "@effect/atom-react";
import type { SurfaceOwnershipSnapshot } from "@egresscode/client-runtime/state/surfaceView";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
  type DeviceServiceState,
  type SurfaceReportInput,
  type SurfaceReportResult,
  type SurfaceSharingState,
  type SurfaceViewTarget,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import type { RightPanelSurface } from "../../rightPanelStore";
import { SurfaceSharingControl } from "./PanelLayoutControls";
import { DevicePanel, selectDevicePanelContent } from "../device/DevicePanel";
import FilePreviewPanel, { useFilePanelSurfaceDetail } from "../files/FilePreviewPanel";
import type { SelectedLineRange } from "@pierre/diffs";
import { toSurfaceView, useSurfaceViewBridge, type SurfaceDetail } from "./useSurfaceViewBridge";

const mocks = vi.hoisted(() => ({
  report: vi.fn(),
  clear: vi.fn(),
  permission: vi.fn(),
  ownership: vi.fn(),
  transport: vi.fn(),
  deviceState: vi.fn(),
}));

vi.mock("../../state/surfaceView", () => ({
  surfaceViewEnvironment: {
    report: { permissionAtom: mocks.permission },
    clear: {},
    ownership: mocks.ownership,
  },
}));
vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, transportSessionAtom: mocks.transport },
    useEnvironmentScope: () => true,
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { permissionAtom?: unknown }) =>
    command.permissionAtom ? mocks.report : mocks.clear,
}));

vi.mock(import("../../state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("../../state/device"), async (original) => ({
  ...(await original()),
  useDeviceState: mocks.deviceState,
}));
vi.mock(import("../device/DeviceWorkspace"), () => ({
  DeviceWorkspace: () => <div>Device workspace</div>,
}));
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: (_environmentId, _cwd, path) => {
    const isFolder = path === "/outside/folder";
    return {
      data:
        path && !isFolder
          ? {
              relativePath: path,
              contents: "one\ntwo\nthree",
              byteLength: 13,
              truncated: false,
            }
          : null,
      error: isFolder ? "Not a file" : null,
      readError: null,
      isPending: false,
      isNotFile: isFolder,
      isFile: !isFolder,
      refresh: () => undefined,
    };
  },
}));
vi.mock(
  import("../DiffWorkerPoolProvider"),
  () =>
    ({
      DiffWorkerPoolProvider: ({ children }: { children?: React.ReactNode }) => children,
    }) as never,
);
vi.mock(import("@pierre/diffs/react"), async (original) => ({
  ...(await original()),
  File: ({
    options,
  }: {
    options?: { onLineSelectionChange?: (range: SelectedLineRange) => void };
  }) => (
    <button onClick={() => options?.onLineSelectionChange?.({ start: 2, end: 3 })}>
      Select editor lines
    </button>
  ),
}));

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("thread");
const threadRef = { environmentId, threadId };
const projectId = ProjectId.make("project");
const terminal = {
  kind: "terminal",
  id: "terminal:a",
  resourceId: "a",
  activeTerminalId: "a",
  terminalIds: ["a", "b"],
} as const satisfies RightPanelSurface;
const file = {
  kind: "file",
  id: "file:src/file.ts",
  relativePath: "src/file.ts",
  revealLine: null,
  revealRequestId: 0,
} as const satisfies RightPanelSurface;
const pr = {
  kind: "pull-request",
  id: "pull-request:1",
  projectId,
  host: "example.com",
  repository: "org/repo",
  number: 1,
  detailTab: "guide",
} as const satisfies RightPanelSurface;
const map = (surface: RightPanelSurface | null, detail?: SurfaceDetail, isOpen = true) =>
  toSurfaceView({
    isOpen,
    surface,
    threadRef,
    projectId,
    previewRuntimeTabId: (id) => `live:${id}`,
    detail,
  });

const cases: Array<[string, RightPanelSurface, SurfaceDetail | undefined, SurfaceViewTarget]> = [
  [
    "preview",
    { kind: "preview", id: "browser:1", resourceId: "1" },
    undefined,
    { kind: "preview", tabId: "live:1" },
  ],
  [
    "empty preview",
    { kind: "preview", id: "browser:new", resourceId: null },
    undefined,
    { kind: "preview" },
  ],
  ["terminal", terminal, undefined, { kind: "terminal", terminalId: "a", outputShared: false }],
  [
    "workspace root",
    { kind: "files", id: "files", folderTrail: "src" },
    undefined,
    { kind: "files" },
  ],
  ["folder", file, { kind: "files", path: "src" }, { kind: "files", path: "src" }],
  [
    "file",
    file,
    { kind: "file", path: "src/file.ts", lines: { start: 3, end: 5 } },
    { kind: "file", path: "src/file.ts", lines: { start: 3, end: 5 } },
  ],
  ["external file", { ...file, relativePath: "C:/external/file.ts" }, undefined, { kind: "file" }],
  ["diff", { kind: "diff", id: "diff" }, undefined, { kind: "diff" }],
  [
    "pull request fallback",
    pr,
    undefined,
    {
      kind: "pull-request",
      reference: { projectId, host: "example.com", repository: "org/repo", number: 1 },
      tab: "summary",
    },
  ],
  [
    "foreign pull request",
    { ...pr, environmentId: "foreign" },
    { kind: "pull-request", tab: "code" },
    { kind: "pull-request" },
  ],
  [
    "pull requests",
    { kind: "pull-requests", id: "pull-requests" },
    undefined,
    { kind: "pull-requests" },
  ],
  [
    "issue",
    { kind: "issue", id: "issue:1", tracker: "linear", projectId, scope: "team", key: "TEAM-1" },
    undefined,
    {
      kind: "issue",
      reference: { tracker: "linear" as never, projectId, scope: "team", key: "TEAM-1" },
    },
  ],
  ["device setup", { kind: "device", id: "device" }, undefined, { kind: "device" }],
  [
    "running device",
    { kind: "device", id: "device:1" },
    { kind: "device", target: { hostId: "host", deviceId: "phone" } },
    { kind: "device", target: { hostId: "host", deviceId: "phone" } },
  ],
  [
    "side chat",
    { kind: "side-chat", id: "side-chat:private", threadId: ThreadId.make("private") },
    undefined,
    { kind: "side-chat" },
  ],
];

it.each(cases)("maps the effective %s surface", (_name, surface, detail, active) => {
  expect(map(surface, detail)).toEqual({ state: "open", active });
});

it("omits retained tabs on close, attachment details, and tool call thread IDs", () => {
  expect(map(terminal, undefined, false)).toEqual({ state: "closed" });
  expect(map(null)).toEqual({ state: "open", active: null });
  expect(
    map(
      {
        ...file,
        id: "attachment:file",
        attachment: {
          type: "file",
          id: "file",
          name: "secret.txt",
          mimeType: "text/plain",
          sizeBytes: 1,
        },
      },
      { kind: "file", path: "secret.txt", lines: { start: 1, end: 2 } },
    ),
  ).toEqual({
    state: "open",
    active: { kind: "file" },
  });
  const itemId = TurnItemId.make("item");
  expect(
    toSurfaceView({
      isOpen: true,
      surface: { kind: "diff", id: "diff" },
      threadRef,
      projectId,
      diffSelection: {
        kind: "tool-call",
        itemId,
        threadId: ThreadId.make("foreign"),
        revision: "1",
      },
    }),
  ).toEqual({ state: "open", active: { kind: "diff", selection: { kind: "tool-call", itemId } } });
});

function Bridge({
  surface,
  supported,
  activeThread = threadId,
}: {
  surface: RightPanelSurface;
  supported: boolean;
  activeThread?: ThreadId;
}) {
  const { controls, leaseRef, reportRef } = useSurfaceViewBridge({
    threadRef: { environmentId, threadId: activeThread },
    projectId,
    supported,
    surface,
    isOpen: true,
  });
  return (
    <div ref={leaseRef}>
      <div ref={reportRef} data-testid="surface-sharing-controls">
        {controls ? <SurfaceSharingControl {...controls} /> : null}
      </div>
    </div>
  );
}

type OwnershipSession = NonNullable<SurfaceOwnershipSnapshot>[0];

function setup({ allowed = true, allowOutput = true, taken = false } = {}) {
  const registry = AtomRegistry.make();
  const session = {} as OwnershipSession;
  const ownershipSnapshot = (
    state: SurfaceSharingState | null,
    source = session,
  ): AsyncResult.AsyncResult<SurfaceOwnershipSnapshot, Error> =>
    AsyncResult.waiting(
      AsyncResult.success<SurfaceOwnershipSnapshot>(state === null ? null : [source, state]),
    );
  const transportSnapshot = (next: OwnershipSession | null) =>
    AsyncResult.waiting(AsyncResult.success(Option.fromNullishOr(next)));
  const ownership = Atom.make(
    ownershipSnapshot(
      taken ? { owner: "other", generation: "other-window" } : { owner: "none", generation: null },
    ),
  );
  const transport = Atom.make(transportSnapshot(session));
  const enabled = Atom.make(allowed);
  const outputDenied = Atom.make(false);
  const claim = Promise.withResolvers<SurfaceReportResult>();
  mocks.permission
    .mockReset()
    .mockImplementation((_environmentId, input?: SurfaceReportInput) =>
      input && !allowOutput ? outputDenied : enabled,
    );
  mocks.ownership.mockReset().mockReturnValue(ownership);
  mocks.transport.mockReset().mockReturnValue(transport);
  mocks.report
    .mockReset()
    .mockImplementation(({ input }: { input: SurfaceReportInput }) =>
      (input.action === "claim"
        ? claim.promise
        : Promise.resolve({ status: "accepted", generation: "active" })
      ).then(AsyncResult.success),
    );
  mocks.clear.mockReset().mockResolvedValue(AsyncResult.success({ cleared: true }));
  const replyToClaim = () => act(() => claim.resolve({ status: "accepted", generation: "active" }));
  const observe = (next: SurfaceSharingState, source = session) =>
    act(() => registry.set(ownership, ownershipSnapshot(next, source)));
  const setTransport = (next: OwnershipSession | null) =>
    act(() => registry.set(transport, transportSnapshot(next)));
  return {
    registry,
    ownership,
    transport,
    ownershipSnapshot,
    setTransport,
    replyToClaim,
    failClaim: () => act(() => claim.reject(new Error("lost claim reply"))),
    observe,
    acknowledge: async () => {
      await replyToClaim();
      await observe({ owner: "self", generation: "active" });
    },
    withRegistry: (content: React.ReactNode) => (
      <RegistryContext.Provider value={registry}>{content}</RegistryContext.Provider>
    ),
    view: (surface: RightPanelSurface = terminal, supported = true) => (
      <RegistryContext.Provider value={registry}>
        <Bridge surface={surface} supported={supported} />
      </RegistryContext.Provider>
    ),
  };
}

it("hides sharing controls without an ownership snapshot or transport", async () => {
  const { view, registry, ownership, ownershipSnapshot, observe, setTransport } = setup();
  await using screen = await render(view());
  const controls = screen.getByTestId("surface-sharing-controls");
  const share = screen.getByRole("button", { name: "Share panel with this thread" });
  const expectHidden = async () => {
    await expect.element(controls).toBeEmptyDOMElement();
    await expect.element(share).not.toBeInTheDocument();
  };

  await expect.element(share).toBeEnabled();
  await act(() => registry.set(ownership, AsyncResult.initial()));
  await expectHidden();
  await act(() => registry.set(ownership, ownershipSnapshot(null)));
  await expectHidden();
  await act(() => registry.set(ownership, AsyncResult.failure(Cause.fail(new Error("offline")))));
  await expectHidden();

  await observe({ owner: "none", generation: null });
  await expect.element(share).toBeEnabled();
  await setTransport(null);
  await expectHidden();
});

it("waits for fresh ownership after the transport reconnects", async () => {
  const { view, setTransport, observe, replyToClaim } = setup({ taken: true });
  await using screen = await render(view());
  const controls = screen.getByTestId("surface-sharing-controls");
  const takeover = screen.getByRole("button", { name: "Share from this window instead" });
  const share = screen.getByRole("button", { name: "Share panel with this thread" });
  const stop = screen.getByRole("button", { name: "Stop sharing panel" });

  await expect.element(takeover).toBeEnabled();
  await setTransport(null);
  await expect.element(controls).toBeEmptyDOMElement();
  const replacementSession = {} as OwnershipSession;
  await setTransport(replacementSession);
  await expect.element(controls).toBeEmptyDOMElement();
  await expect.element(takeover).not.toBeInTheDocument();
  await expect.element(share).not.toBeInTheDocument();
  await expect.element(stop).not.toBeInTheDocument();

  await observe({ owner: "none", generation: null }, replacementSession);
  await share.click();
  expect(mocks.report).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      action: "claim",
      threadId,
      expectedGeneration: null,
      view: { state: "open", active: { kind: "terminal", terminalId: "a", outputShared: false } },
    },
  });
  await replyToClaim();
  await observe({ owner: "self", generation: "active" }, replacementSession);
  await expect.element(stop).toBeEnabled();
});

it("shares only on request, ignores hidden documents and stationary panes, and resets terminal consent on pane switch", async () => {
  const { view, acknowledge } = setup();
  await using screen = await render(view());
  expect(mocks.report).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Updating panel sharing" }))
    .toBeDisabled();
  await acknowledge();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sharing panel");
  const output = screen.getByRole("button", { name: "Share this terminal's output" });
  await output.click();
  await expect.element(output).toHaveAttribute("aria-pressed", "true");
  await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(2));
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  await screen.rerender(view({ ...terminal, terminalIds: ["a", "b"] }));
  expect(mocks.report).toHaveBeenCalledTimes(2);
  expect(mocks.clear).not.toHaveBeenCalled();
  await screen.rerender(view({ ...terminal, activeTerminalId: "b" }));
  await expect.element(output).toHaveAttribute("aria-pressed", "false");
  await vi.waitFor(() =>
    expect(mocks.report).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        action: "update",
        threadId,
        generation: "active",
        sequence: 2,
        view: { state: "open", active: { kind: "terminal", terminalId: "b", outputShared: false } },
      },
    }),
  );
});

it("keeps revocation visible until a failed automatic pane update recovers", async () => {
  const { view, acknowledge } = setup();
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await acknowledge();
  const output = screen.getByRole("button", { name: "Share this terminal's output" });
  await output.click();
  await expect.element(output).toHaveAttribute("aria-pressed", "true");

  const retry = Promise.withResolvers<AsyncResult.AsyncResult<SurfaceReportResult>>();
  mocks.report.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(retry.promise);
  await screen.rerender(view({ ...terminal, activeTerminalId: "b" }));
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Sharing panel · Updating panel sharing");
  await expect.element(screen.getByRole("button", { name: "Stop sharing panel" })).toBeEnabled();
  await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(4));
  expect(mocks.report).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      action: "update",
      threadId,
      generation: "active",
      sequence: 3,
      view: { state: "open", active: { kind: "terminal", terminalId: "b", outputShared: false } },
    },
  });
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Sharing panel · Updating panel sharing");
  await act(() => retry.resolve(AsyncResult.success({ status: "accepted", generation: "active" })));
  await expect.element(output).toHaveAttribute("aria-pressed", "false");
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sharing panel");
});

it("revokes output on the same pane after a lost grant reply", async () => {
  const { view, acknowledge } = setup();
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await acknowledge();
  const output = screen.getByRole("button", { name: "Share this terminal's output" });
  const retry = Promise.withResolvers<AsyncResult.AsyncResult<SurfaceReportResult>>();
  mocks.report
    .mockRejectedValueOnce(new Error("lost grant reply"))
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(retry.promise);
  await output.click();
  await vi.waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(4));
  expect(mocks.report).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      action: "update",
      threadId,
      generation: "active",
      sequence: 3,
      view: { state: "open", active: { kind: "terminal", terminalId: "a", outputShared: false } },
    },
  });
  const status = screen.getByRole("status");
  await expect.element(status).toHaveTextContent("Sharing panel · Updating panel sharing");
  await expect.element(screen.getByRole("button", { name: "Stop sharing panel" })).toBeEnabled();
  await expect.element(output).not.toBeInTheDocument();
  await act(() => retry.resolve(AsyncResult.success({ status: "accepted", generation: "active" })));
  await expect.element(output).toBeEnabled();
  expect(status.element().textContent).toBe("Sharing panel");
  await expect.element(output).toHaveAttribute("aria-pressed", "false");
  expect(mocks.report).toHaveBeenCalledTimes(4);
  await output.click();
  await expect.element(output).toHaveAttribute("aria-pressed", "true");
});

it("retries Stop after it interrupts a failed automatic pane revocation", async () => {
  const { view, acknowledge, observe } = setup();
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await acknowledge();
  const output = screen.getByRole("button", { name: "Share this terminal's output" });
  await output.click();
  await expect.element(output).toHaveAttribute("aria-pressed", "true");

  {
    using _timers = fakeTimers();
    mocks.report.mockRejectedValueOnce(new Error("offline"));
    await screen.rerender(view({ ...terminal, activeTerminalId: "b" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(mocks.report).toHaveBeenCalledTimes(3);

    mocks.clear.mockRejectedValue(new Error("offline"));
    const stop = screen.getByRole("button", { name: "Stop sharing panel" }).element();
    expect(stop).toBeEnabled();
    await act(() => {
      if (stop instanceof HTMLButtonElement) stop.click();
    });
    const release = { environmentId, input: { threadId, generation: "active" } };
    expect(mocks.clear).toHaveBeenCalledExactlyOnceWith(release);

    mocks.clear.mockResolvedValue(AsyncResult.success({ cleared: true }));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(mocks.clear.mock.calls).toEqual([[release], [release]]);
    expect(mocks.report).toHaveBeenCalledTimes(3);
  }
  await observe({ owner: "none", generation: null });
  await expect
    .element(screen.getByRole("button", { name: "Share panel with this thread" }))
    .toBeEnabled();
});

it.each(["acknowledged", "lost", "lost after navigation", "lost before self"] as const)(
  "retries the old thread's release with a %s claim reply while the new thread shares",
  async (reply) => {
    const { view, acknowledge, failClaim, observe, registry, ownershipSnapshot, withRegistry } =
      setup();
    const nextThread = ThreadId.make("next");
    const nextOwner = Atom.make(ownershipSnapshot({ owner: "none", generation: null }));
    const originalOwner = mocks.ownership();
    mocks.ownership.mockImplementation(({ input }: { input: { threadId: ThreadId } }) =>
      input.threadId === nextThread ? nextOwner : originalOwner,
    );
    await using screen = await render(view());
    await screen.getByRole("button", { name: "Share panel with this thread" }).click();
    const output = screen.getByRole("button", { name: "Share this terminal's output" });
    if (reply === "lost") {
      await observe({ owner: "self", generation: "active" });
      await failClaim();
      await expect.element(output).not.toBeInTheDocument();
    } else if (reply === "acknowledged") {
      await acknowledge();
      await output.click();
      await expect.element(output).toHaveAttribute("aria-pressed", "true");
    }
    if (reply === "lost" || reply === "acknowledged") {
      await expect
        .element(screen.getByRole("button", { name: "Stop sharing panel" }))
        .toBeEnabled();
    }

    const retry = Promise.withResolvers<{ cleared: boolean }>();
    mocks.clear
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => retry.promise.then(AsyncResult.success));
    await screen.rerender(
      withRegistry(<Bridge surface={terminal} supported activeThread={nextThread} />),
    );
    if (reply === "lost after navigation") {
      await observe({ owner: "self", generation: "active" });
      expect(mocks.clear).not.toHaveBeenCalled();
      await failClaim();
      expect(mocks.clear).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId, generation: "active" },
      });
    }
    if (reply === "lost before self") {
      await failClaim();
      expect(mocks.clear).not.toHaveBeenCalled();
    }
    mocks.report.mockResolvedValueOnce(
      AsyncResult.success({ status: "accepted", generation: "next-lease" }),
    );
    await screen.getByRole("button", { name: "Share panel with this thread" }).click();
    await act(() =>
      registry.set(nextOwner, ownershipSnapshot({ owner: "self", generation: "next-lease" })),
    );
    await expect.element(screen.getByRole("button", { name: "Stop sharing panel" })).toBeEnabled();
    if (reply === "lost before self") {
      await observe({ owner: "self", generation: "active" });
      expect(mocks.clear).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId, generation: "active" },
      });
    }
    await vi.waitFor(() => expect(mocks.clear).toHaveBeenCalledTimes(2));
    await act(() => retry.resolve({ cleared: true }));
    const oldRelease = { environmentId, input: { threadId, generation: "active" } };
    expect(mocks.clear.mock.calls).toEqual([[oldRelease], [oldRelease]]);
    await expect.element(screen.getByRole("button", { name: "Stop sharing panel" })).toBeEnabled();
    await output.click();
    await expect.element(output).toHaveAttribute("aria-pressed", "true");
    expect(mocks.report).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ threadId: nextThread, generation: "next-lease" }),
      }),
    );
  },
);

it.each(["return to A", "fail on A", "replacement before failure"] as const)(
  "resolves a detached claim when the sequence is %s",
  async (sequence) => {
    const { view, failClaim, observe, registry, ownershipSnapshot, withRegistry } = setup();
    const nextThread = ThreadId.make("next");
    const originalOwner = mocks.ownership();
    const nextOwner = Atom.make(ownershipSnapshot({ owner: "none", generation: null }));
    mocks.ownership.mockImplementation(({ input }: { input: { threadId: ThreadId } }) =>
      input.threadId === nextThread ? nextOwner : originalOwner,
    );

    await using screen = await render(view());
    const share = screen.getByRole("button", { name: "Share panel with this thread" });
    const stop = screen.getByRole("button", { name: "Stop sharing panel" });
    const originalNode = registry.getNodes().get(originalOwner);
    const transportNode = registry.getNodes().get(mocks.transport());
    if (!originalNode || !transportNode) throw new Error("Expected live subscriptions");
    const liveTransportSubscribers = transportNode.listeners.size;

    await share.click();
    if (sequence === "fail on A") await failClaim();
    await screen.rerender(
      withRegistry(<Bridge surface={terminal} supported activeThread={nextThread} />),
    );
    if (sequence === "replacement before failure") {
      await observe({ owner: "other", generation: "replacement" });
    }
    if (sequence !== "fail on A") await failClaim();

    if (sequence === "return to A") {
      await screen.rerender(view());
      mocks.report.mockResolvedValueOnce(
        AsyncResult.success({ status: "accepted", generation: "new-lease" }),
      );
      await share.click();
      await observe({ owner: "self", generation: "new-lease" });
      await expect.element(stop).toBeEnabled();
      expect(registry.getNodes().get(originalOwner)?.listeners.size).toBe(1);
      expect(mocks.clear).not.toHaveBeenCalled();
    } else if (sequence === "fail on A") {
      mocks.report.mockResolvedValueOnce(
        AsyncResult.success({ status: "accepted", generation: "next-lease" }),
      );
      await share.click();
      await act(() =>
        registry.set(nextOwner, ownershipSnapshot({ owner: "self", generation: "next-lease" })),
      );
      await observe({ owner: "self", generation: "late-lease" });
      expect(mocks.clear).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId, generation: "late-lease" },
      });
      await expect.element(stop).toBeEnabled();
      expect(registry.getNodes().get(originalOwner)?.listeners.size ?? 0).toBe(0);
    } else {
      expect(originalNode.listeners.size).toBe(0);
      expect(mocks.clear).not.toHaveBeenCalled();
    }
    expect(transportNode.listeners.size).toBe(liveTransportSubscribers);
  },
);

it.each(["self", "other"] as const)(
  "ignores a stale takeover replay after navigation until %s ownership arrives",
  async (owner) => {
    const { view, failClaim, observe, registry, ownershipSnapshot, withRegistry } = setup({
      taken: true,
    });
    const nextThread = ThreadId.make("next");
    const originalOwner = mocks.ownership();
    const nextOwner = Atom.make(ownershipSnapshot({ owner: "none", generation: null }));
    mocks.ownership.mockImplementation(({ input }: { input: { threadId: ThreadId } }) =>
      input.threadId === nextThread ? nextOwner : originalOwner,
    );

    await using screen = await render(view());
    const originalNode = registry.getNodes().get(originalOwner);
    const transportNode = registry.getNodes().get(mocks.transport());
    if (!originalNode || !transportNode) throw new Error("Expected live subscriptions");
    const liveTransportSubscribers = transportNode.listeners.size;

    await screen.getByRole("button", { name: "Share from this window instead" }).click();
    await failClaim();
    await screen.rerender(
      withRegistry(<Bridge surface={terminal} supported activeThread={nextThread} />),
    );
    mocks.report.mockResolvedValueOnce(
      AsyncResult.success({ status: "accepted", generation: "next-lease" }),
    );
    await screen.getByRole("button", { name: "Share panel with this thread" }).click();
    await act(() =>
      registry.set(nextOwner, ownershipSnapshot({ owner: "self", generation: "next-lease" })),
    );

    expect(originalNode.listeners.size).toBe(1);
    expect(transportNode.listeners.size).toBe(liveTransportSubscribers + 1);
    expect(mocks.clear).not.toHaveBeenCalled();
    await observe({ owner, generation: owner === "self" ? "active" : "third-window" });
    if (owner === "self") {
      expect(mocks.clear).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId, generation: "active" },
      });
    } else {
      expect(mocks.clear).not.toHaveBeenCalled();
    }
    await expect.element(screen.getByRole("button", { name: "Stop sharing panel" })).toBeEnabled();
    expect(originalNode.listeners.size).toBe(0);
    expect(transportNode.listeners.size).toBe(liveTransportSubscribers);
  },
);

it("removes the old ownership watcher when another window takes over after a lost reply", async () => {
  const { view, failClaim, observe, registry, ownershipSnapshot, withRegistry } = setup();
  const nextThread = ThreadId.make("next");
  const originalOwner = mocks.ownership();
  const nextOwner = Atom.make(ownershipSnapshot({ owner: "none", generation: null }));
  mocks.ownership.mockImplementation(({ input }: { input: { threadId: ThreadId } }) =>
    input.threadId === nextThread ? nextOwner : originalOwner,
  );

  await using screen = await render(view());
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await screen.rerender(
    withRegistry(<Bridge surface={terminal} supported activeThread={nextThread} />),
  );
  await failClaim();
  const transportNode = registry.getNodes().get(mocks.transport());
  const originalNode = registry.getNodes().get(originalOwner);
  expect(originalNode?.listeners.size).toBe(1);
  if (!transportNode) throw new Error("Expected the active transport to be subscribed");
  const transportSubscribers = transportNode.listeners.size;

  await observe({ owner: "other", generation: "replacement" });
  expect(originalNode?.listeners.size).toBe(0);
  expect(transportNode.listeners.size).toBe(transportSubscribers - 1);
  expect(mocks.clear).not.toHaveBeenCalled();
});

it.each(["disconnect", "replacement"] as const)(
  "ignores ownership from a different session before detached release ends on transport %s",
  async (change) => {
    const { view, failClaim, observe, registry, ownership, transport, setTransport, withRegistry } =
      setup();
    await using screen = await render(view());
    await screen.getByRole("button", { name: "Share panel with this thread" }).click();
    await screen.rerender(withRegistry(null));
    await failClaim();

    const ownershipNode = registry.getNodes().get(ownership);
    const transportNode = registry.getNodes().get(transport);
    expect(ownershipNode?.listeners.size).toBe(1);
    expect(transportNode?.listeners.size).toBe(1);
    const replacementSession = {} as OwnershipSession;
    await observe({ owner: "self", generation: "replacement" }, replacementSession);
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(ownershipNode?.listeners.size).toBe(1);
    expect(transportNode?.listeners.size).toBe(1);

    await setTransport(change === "disconnect" ? null : replacementSession);
    expect(ownershipNode?.listeners.size).toBe(0);
    expect(transportNode?.listeners.size).toBe(0);
    expect(mocks.clear).not.toHaveBeenCalled();
  },
);

it.each([
  [false, true],
  [true, false],
])("omits sharing when the capability or grant is absent", async (supported, allowed) => {
  const { view } = setup({ allowed });
  await using screen = await render(view(terminal, supported));
  await expect
    .element(screen.getByRole("button", { name: "Share panel with this thread" }))
    .not.toBeInTheDocument();
  expect(mocks.ownership).not.toHaveBeenCalled();
});

it("takes over the observed generation with terminal output off, then clears its own generation", async () => {
  const { view, acknowledge } = setup({ taken: true });
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Share from this window instead" }).click();
  expect(mocks.report).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      action: "claim",
      threadId,
      expectedGeneration: "other-window",
      view: { state: "open", active: { kind: "terminal", terminalId: "a", outputShared: false } },
    },
  });
  await acknowledge();
  await screen.getByRole("button", { name: "Stop sharing panel" }).click();
  expect(mocks.clear).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { threadId, generation: "active" },
  });
});

it.each([
  ["self", true],
  ["self", false],
  ["other", true],
  ["other", false],
] as const)("reconciles %s ownership with observe first = %s", async (owner, observeFirst) => {
  const { view, replyToClaim, observe } = setup();
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  const ownership = { owner, generation: owner === "self" ? "active" : "replacement" };
  if (observeFirst) await observe(ownership);
  await replyToClaim();
  if (!observeFirst) await observe(ownership);
  const available = owner === "self" ? "Stop sharing panel" : "Share from this window instead";
  const action = screen.getByRole("button", { name: available });
  await expect.element(action).toBeEnabled();
  if (owner === "other") {
    await action.click();
    expect(mocks.report).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: "claim", expectedGeneration: "replacement" }),
      }),
    );
  }
});

it("shows acknowledged sharing through delayed and failed clear and terminal revocation", async () => {
  const { view, acknowledge, observe } = setup();
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await acknowledge();
  const output = screen.getByRole("button", { name: "Share this terminal's output" });
  await output.click();
  await expect.element(output).toHaveAttribute("aria-pressed", "true");

  const failure = AsyncResult.failure(Cause.fail(new Error("offline")));
  const revoke = Promise.withResolvers<typeof failure>();
  mocks.report.mockReturnValueOnce(revoke.promise);
  await output.click();
  await expect.element(output).toHaveAttribute("aria-pressed", "true");
  await expect.element(output).toBeDisabled();
  const stop = screen.getByRole("button", { name: "Stop sharing panel" });
  await expect.element(stop).toBeEnabled();
  await act(() => revoke.resolve(failure));
  await expect.element(output).toBeEnabled();
  await expect.element(output).toHaveAttribute("aria-pressed", "true");

  const clear = Promise.withResolvers<typeof failure>();
  mocks.clear.mockReturnValueOnce(clear.promise);
  const status = screen.getByRole("status");
  await stop.click();
  await expect.element(status).toHaveTextContent("Sharing panel");
  await expect.element(output).toHaveAttribute("aria-pressed", "true");
  await expect.element(output).toBeDisabled();
  await act(() => clear.resolve(failure));
  await expect.element(stop).toBeEnabled();
  await expect.element(status).toHaveTextContent("Sharing panel");
  await expect.element(output).toHaveAttribute("aria-pressed", "true");

  const revoked = AsyncResult.success({ status: "accepted", generation: "active" });
  const retryRevoke = Promise.withResolvers<typeof revoked>();
  mocks.report.mockReturnValueOnce(retryRevoke.promise);
  await output.click();
  await expect.element(output).toHaveAttribute("aria-pressed", "true");
  await act(() => retryRevoke.resolve(revoked));
  await expect.element(output).toHaveAttribute("aria-pressed", "false");

  const cleared = AsyncResult.success({ cleared: true });
  const retryClear = Promise.withResolvers<typeof cleared>();
  mocks.clear.mockReturnValueOnce(retryClear.promise);
  await stop.click();
  await expect.element(status).toHaveTextContent("Sharing panel");
  await act(() => retryClear.resolve(cleared));
  await expect.element(status).not.toBeInTheDocument();
  await observe({ owner: "none", generation: null });
  await expect
    .element(screen.getByRole("button", { name: "Share panel with this thread" }))
    .toBeEnabled();
});

function DeviceBridge({ state }: { state: DeviceServiceState }) {
  const target = { hostId: "local", deviceId: "phone", platform: "ios", name: "Phone" } as const;
  const surface = { kind: "device", id: "device", target } as const;
  const { activeDevice, activeSession } = selectDevicePanelContent(state, true, threadId, target);
  const { controls, leaseRef, reportRef } = useSurfaceViewBridge({
    threadRef,
    projectId,
    supported: true,
    surface,
    isOpen: true,
    detail:
      activeDevice && activeSession
        ? {
            kind: "device",
            target: { hostId: activeSession.hostId, deviceId: activeSession.deviceId },
          }
        : undefined,
  });
  return (
    <div ref={leaseRef}>
      <div ref={reportRef}>{controls && <SurfaceSharingControl {...controls} />}</div>
      <DevicePanel
        mode="embedded"
        threadRef={threadRef}
        surface={surface}
        visible
        onDismissSetup={() => undefined}
      />
    </div>
  );
}

it("reports only the device kind when setup replaces an existing matching session", async () => {
  const { withRegistry, acknowledge } = setup();
  const state: DeviceServiceState = {
    hosts: [
      {
        id: "local",
        kind: "local",
        label: "This Mac",
        platforms: [{ platform: "ios", available: true }],
        hubInstalled: true,
        agentDeviceInstalled: true,
      },
    ],
    hostStatus: "ready",
    hostStatuses: {},
    devices: [
      {
        hostId: "local",
        id: "phone",
        name: "Phone",
        platform: "ios",
        version: "iOS 19",
        booted: true,
        physical: false,
      },
    ],
    sessions: [
      {
        threadId,
        hostId: "local",
        deviceId: "phone",
        platform: "ios",
        openedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };
  mocks.deviceState.mockReturnValue({ state, loaded: true });
  await using screen = await render(withRegistry(<DeviceBridge state={state} />));
  await expect.element(screen.getByText("Device workspace")).toBeInTheDocument();
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await acknowledge();
  expect(mocks.report).toHaveBeenLastCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        view: {
          state: "open",
          active: { kind: "device", target: { hostId: "local", deviceId: "phone" } },
        },
      }),
    }),
  );
  const setupState = { ...state, onboardingCompleted: false };
  mocks.deviceState.mockReturnValue({ state: setupState, loaded: true });
  await screen.rerender(withRegistry(<DeviceBridge state={setupState} />));
  await expect.element(page.getByText("Set up devices")).toBeInTheDocument();
  await expect.element(screen.getByText("Device workspace")).not.toBeInTheDocument();
  expect(mocks.report).toHaveBeenLastCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ view: { state: "open", active: { kind: "device" } } }),
    }),
  );
});

function FileBridge({ surface }: { surface: Extract<RightPanelSurface, { kind: "file" }> }) {
  const cwd = "/workspace";
  const detail = useFilePanelSurfaceDetail(environmentId, cwd, projectId, surface);
  const { controls, leaseRef, reportRef, onLines } = useSurfaceViewBridge({
    threadRef,
    projectId,
    supported: true,
    surface,
    isOpen: true,
    workspaceRoot: cwd,
    detail,
  });
  return (
    <div ref={leaseRef}>
      <div ref={reportRef}>{controls && <SurfaceSharingControl {...controls} />}</div>
      <FilePreviewPanel
        environmentId={environmentId}
        cwd={cwd}
        projectName="Project"
        projectId={projectId}
        relativePath={surface.relativePath}
        threadRef={threadRef}
        composerDraftTarget={threadRef}
        keybindings={[]}
        availableEditors={[]}
        openInShortcutEnabled={false}
        revealLine={surface.revealLine}
        revealRequestId={surface.revealRequestId}
        onOpenFile={() => undefined}
        onNavigateFolder={() => undefined}
        folderTrail={undefined}
        onPendingChange={() => undefined}
        onSurfaceLines={onLines}
        selectedFilePending={false}
        workspaceMutationId={null}
      />
    </div>
  );
}

it("drops editor lines on same-file reveal and omits an external folder's path", async () => {
  const { withRegistry, acknowledge } = setup();
  await using screen = await render(withRegistry(<FileBridge surface={file} />));
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await acknowledge();
  await screen.getByRole("button", { name: "Select editor lines" }).click();
  const expectView = (active: SurfaceViewTarget) =>
    expect(mocks.report).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ view: { state: "open", active } }),
      }),
    );
  expectView({ kind: "file", path: file.relativePath, lines: { start: 2, end: 3 } });

  await screen.rerender(withRegistry(<FileBridge surface={{ ...file, revealRequestId: 1 }} />));
  expectView({ kind: "file", path: file.relativePath });
  await screen.rerender(
    withRegistry(
      <FileBridge
        surface={{
          ...file,
          id: "file:/outside/folder",
          relativePath: "/outside/folder",
        }}
      />,
    ),
  );
  await expect
    .element(screen.getByRole("button", { name: "Select editor lines" }))
    .not.toBeInTheDocument();
  expectView({ kind: "file" });
});

it("checks terminal read permission separately", async () => {
  const { view, acknowledge } = setup({ allowOutput: false });
  await using screen = await render(view());
  await screen.getByRole("button", { name: "Share panel with this thread" }).click();
  await acknowledge();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sharing panel");
  await expect
    .element(screen.getByRole("button", { name: "Share this terminal's output" }))
    .not.toBeInTheDocument();
});
