// @effect-diagnostics globalDate:off -- The filename API takes a fixed local Date in these tests.
import {
  EnvironmentId,
  OrchestrationV2ConversationExport,
  ThreadId,
  type ScopedThreadRef,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  isThreadExportInFlight,
  runThreadConversationExport,
  subscribeToThreadExports,
} from "./exportThreadConversation";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  add: vi.fn<(options: { title?: unknown }) => string>(),
  update:
    vi.fn<
      (id: string, options: { actionProps?: { children?: unknown; onClick?: () => void } }) => void
    >(),
  close: vi.fn(),
}));

vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: { threadExport: { run: mocks.run, label: "thread-export" } },
}));
vi.mock("../components/ui/toast", async () => ({
  stackedThreadToast: (await import("../components/ui/toastHelpers")).stackedThreadToast,
  toastManager: { add: mocks.add, update: mocks.update, close: mocks.close },
}));

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const now = new Date(2026, 10, 21, 13, 7);
const timestamp = "2026-11-21T18:07:00.000Z";
const payload = Schema.decodeSync(OrchestrationV2ConversationExport)({
  schemaVersion: 1,
  exportedAt: timestamp,
  environmentId: threadRef.environmentId,
  thread: {
    threadId: threadRef.threadId,
    title: "Fix authentication",
    projectId: "project",
    projectTitle: "Project",
    workspaceRoot: "/repo",
    worktreePath: null,
    branch: null,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { rootThreadId: threadRef.threadId, parentThreadId: null, relationshipToParent: null },
    createdAt: timestamp,
    updatedAt: timestamp,
    turns: [],
  },
  teamWorkspace: null,
});

function setup() {
  vi.resetAllMocks();
  mocks.add.mockReturnValue("export-toast");
  mocks.run.mockResolvedValue(AsyncResult.success(payload));
  const anchor = { href: "", download: "", click: vi.fn() };
  const clipboardWrite = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  const revokeObjectURL = vi.fn();
  const createObjectURL = vi.fn<(blob: Blob) => string>().mockReturnValue("blob:export");
  const setTimeout = vi.fn<(callback: () => void, delay: number) => void>();
  vi.stubGlobal("document", { createElement: () => anchor });
  vi.stubGlobal("window", { setTimeout });
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  vi.stubGlobal("navigator", { clipboard: { writeText: clipboardWrite } });
  return { anchor, clipboardWrite, createObjectURL, revokeObjectURL, setTimeout };
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["export-markdown", "md", "text/markdown;charset=utf-8"],
  ["export-json", "json", "application/json;charset=utf-8"],
] as const)("downloads %s and updates its loading toast", async (mode, extension, mimeType) => {
  const { anchor, createObjectURL, revokeObjectURL, setTimeout } = setup();
  const pending = runThreadConversationExport(threadRef, mode, "Fallback", now);
  expect(mocks.add).toHaveBeenCalledExactlyOnceWith({
    type: "loading",
    title: "Exporting conversation…",
    data: { threadRef, actionLayout: "stacked-end" },
  });
  expect(mocks.update).not.toHaveBeenCalled();
  await pending;
  const filename = `fix-authentication-20261121-1307.${extension}`;
  expect(anchor.download).toBe(filename);
  expect(anchor.href).toBe("blob:export");
  expect(anchor.click).toHaveBeenCalledOnce();
  const blob = createObjectURL.mock.calls[0]![0];
  expect(blob.type).toBe(mimeType);
  const contents = await blob.text();
  if (extension === "json") {
    expect(JSON.parse(contents).thread.title).toBe("Fix authentication");
  } else {
    expect(contents).toContain("# Fix authentication");
  }
  expect(setTimeout).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 30_000);
  setTimeout.mock.calls[0]![0]();
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:export");
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith("export-toast", {
    type: "success",
    title: "Exported conversation",
    description: filename,
    data: { threadRef, actionLayout: "stacked-end" },
  });
});

it("copies Markdown with one toast and uses the fallback title for an empty payload title", async () => {
  const { clipboardWrite, anchor } = setup();
  mocks.run.mockResolvedValue(
    AsyncResult.success({ ...payload, thread: { ...payload.thread, title: "" } }),
  );

  await runThreadConversationExport(threadRef, "copy-markdown", "Fallback title", now);

  expect(clipboardWrite).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("| **Thread ID** | `thread` |"),
  );
  expect(anchor.click).not.toHaveBeenCalled();
  expect(mocks.add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "loading", title: "Copying conversation…" }),
  );
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith(
    "export-toast",
    expect.objectContaining({
      type: "success",
      title: "Copied Markdown to clipboard",
      description: "Fallback title",
    }),
  );
});

it("ignores duplicate exports for the same thread while allowing another environment", async () => {
  setup();
  const otherRef = { ...threadRef, environmentId: EnvironmentId.make("primary") };
  const first = Promise.withResolvers<ReturnType<typeof AsyncResult.success<typeof payload>>>();
  mocks.run.mockReturnValueOnce(first.promise);
  const observed: boolean[] = [];
  const unsubscribe = subscribeToThreadExports(() =>
    observed.push(isThreadExportInFlight(threadRef)),
  );
  const pending = runThreadConversationExport(threadRef, "export-markdown", "Fallback", now);
  try {
    expect(isThreadExportInFlight(threadRef)).toBe(true);
    await runThreadConversationExport(threadRef, "export-json", "Fallback", now);
    await runThreadConversationExport(otherRef, "export-json", "Fallback", now);
    expect(mocks.add).toHaveBeenCalledTimes(2);
    expect(mocks.run.mock.calls.map(([, target]) => target)).toEqual(
      [threadRef, otherRef].map(({ environmentId, threadId }) => ({
        environmentId,
        input: { threadId },
      })),
    );
    expect(isThreadExportInFlight(otherRef)).toBe(false);
    expect(isThreadExportInFlight(threadRef)).toBe(true);
    first.resolve(AsyncResult.success(payload));
    await pending;
    expect(observed).toEqual([true, true, true, false]);
  } finally {
    first.resolve(AsyncResult.success(payload));
    unsubscribe();
    await pending;
  }
});

it("offers to download the same Markdown when the clipboard write is rejected", async () => {
  const { anchor, clipboardWrite, createObjectURL } = setup();
  clipboardWrite.mockRejectedValue(new Error("Clipboard denied"));
  await runThreadConversationExport(threadRef, "copy-markdown", "Fallback", now);
  expect(mocks.add).toHaveBeenCalledOnce();
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith("export-toast", {
    type: "error",
    title: "Failed to copy conversation",
    description: "Failed to copy conversation Markdown to the clipboard.",
    data: { threadRef, actionLayout: "stacked-end" },
    actionProps: { children: "Download .md", onClick: expect.any(Function) },
  });
  expect(anchor.click).not.toHaveBeenCalled();
  mocks.update.mock.calls[0]![1].actionProps?.onClick?.();
  expect(anchor.download).toBe("fix-authentication-20261121-1307.md");
  expect(anchor.click).toHaveBeenCalledOnce();
  expect(await createObjectURL.mock.calls[0]![0].text()).toBe(clipboardWrite.mock.calls[0]![0]);
  expect(mocks.close).toHaveBeenCalledExactlyOnceWith("export-toast");
});

it("reports export failures without offering a clipboard recovery action", async () => {
  const { anchor } = setup();
  mocks.run.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Connection lost"))));
  await runThreadConversationExport(threadRef, "export-json", "Fallback", now);
  expect(mocks.add).toHaveBeenCalledOnce();
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith("export-toast", {
    type: "error",
    title: "Failed to export conversation",
    description: "Connection lost",
    data: { threadRef, actionLayout: "stacked-end" },
  });
  expect(anchor.click).not.toHaveBeenCalled();
  expect(isThreadExportInFlight(threadRef)).toBe(false);
});

it("closes the loading toast and releases the thread when the command is interrupted", async () => {
  setup();
  mocks.run.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  await runThreadConversationExport(threadRef, "export-markdown", "Fallback", now);
  expect(mocks.close).toHaveBeenCalledExactlyOnceWith("export-toast");
  expect(mocks.update).not.toHaveBeenCalled();
  expect(isThreadExportInFlight(threadRef)).toBe(false);
});
