import { act, render, fakeTimers } from "../../../test/render";
import { type AuthSessionState, EnvironmentId } from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

const { runAtomCommand, getUnsavedFile } = vi.hoisted(() => ({
  runAtomCommand: vi.fn(),
  getUnsavedFile: vi.fn(),
}));
vi.mock(import("@egresscode/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));
// The real session atom boots the connection runtime, whose endless discovery poll
// would keep vi.runAllTimersAsync from ever draining once its timers are faked.
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const reactivity = await import("effect/reactivity");
  const signedOut = reactivity.Atom.make(reactivity.AsyncResult.initial<AuthSessionState>());
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: () => signedOut },
    readEnvironmentScope: () => true,
  };
});
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  confirmProjectFileQueryData: () => true,
  getUnsavedProjectFileQueryData: getUnsavedFile,
}));

import {
  changeFileSaveSession,
  flushFileSaveSession,
  useFileSaveSession,
  useFileSaveStatus,
} from "./fileSaveSessions";

const target = {
  environmentId: EnvironmentId.make("file-save-sessions-browser"),
  cwd: "/workspace",
  relativePath: "README.md",
};
const onPendingChange = vi.fn();

// The editor and rendered-markdown surfaces are different component types, so
// switching between them unmounts one session holder and mounts another.
function EditorSurface() {
  useFileSaveSession({ ...target }, onPendingChange);
  return <div>editor</div>;
}
function MarkdownSurface() {
  useFileSaveSession({ ...target }, onPendingChange);
  return <div>markdown</div>;
}

describe("file save sessions in React", () => {
  it("writes a pending draft once when the file switches surfaces under StrictMode", async () => {
    let finishWrite = () => {};
    runAtomCommand.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    getUnsavedFile.mockReset().mockReturnValue(null);
    await using screen = await render(
      <StrictMode>
        <EditorSurface />
      </StrictMode>,
      { router: false }, // no routes involved; the surfaces are bare effect hosts
    );
    using _timers = fakeTimers();
    // An edit lands in the query cache, unconfirmed until its write settles.
    getUnsavedFile.mockReturnValue({ contents: "draft" });
    changeFileSaveSession(target, "draft");

    await screen.rerender(
      <StrictMode>
        <MarkdownSurface />
      </StrictMode>,
    );
    finishWrite();
    getUnsavedFile.mockReturnValue(null);
    await vi.runAllTimersAsync();

    expect(runAtomCommand.mock.calls.map(([, , request]) => request)).toEqual([
      {
        environmentId: target.environmentId,
        input: { cwd: "/workspace", relativePath: "README.md", contents: "draft" },
      },
    ]);
    expect(onPendingChange).toHaveBeenLastCalledWith("README.md", false);
  });

  it("updates sibling status controls through pending, saving, error, and saved without rerendering the editor host", async () => {
    const statusTarget = {
      ...target,
      relativePath: "status.ts",
    };
    let finishFirstWrite = () => {};
    let finishRetryWrite = () => {};
    runAtomCommand
      .mockReset()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirstWrite = () =>
              resolve(AsyncResult.failure(Cause.fail(new Error("write failed"))));
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRetryWrite = () => resolve(AsyncResult.success(undefined));
          }),
      );
    getUnsavedFile.mockReset().mockReturnValue(null);

    const onEditorRender = vi.fn();
    function IsolatedEditorHost({ onRender }: { readonly onRender: () => void }) {
      onRender();
      useFileSaveSession(statusTarget, onPendingChange);
      return <div data-testid="editor-host">editor</div>;
    }
    function IsolatedStatusHost() {
      const status = useFileSaveStatus(statusTarget);
      return <div data-testid="save-status">{status}</div>;
    }

    await using screen = await render(
      <>
        <IsolatedStatusHost />
        <IsolatedEditorHost onRender={onEditorRender} />
      </>,
      { router: false }, // bare session and status hosts without routes
    );
    using _timers = fakeTimers();

    const statusEl = screen.getByTestId("save-status");
    await expect.element(statusEl).toHaveTextContent("idle");
    const rendersAfterMount = onEditorRender.mock.calls.length;

    await act(async () => {
      getUnsavedFile.mockReturnValue({ contents: "draft" });
      changeFileSaveSession(statusTarget, "draft");
    });
    await expect.element(statusEl).toHaveTextContent("pending");

    await act(async () => {
      flushFileSaveSession(statusTarget);
    });
    await expect.element(statusEl).toHaveTextContent("saving");

    await act(async () => {
      finishFirstWrite();
    });
    await expect.element(statusEl).toHaveTextContent("error");

    await act(async () => {
      flushFileSaveSession(statusTarget);
    });
    await expect.element(statusEl).toHaveTextContent("saving");

    await act(async () => {
      finishRetryWrite();
      getUnsavedFile.mockReturnValue(null);
    });
    await expect.element(statusEl).toHaveTextContent("saved");
    expect(onEditorRender).toHaveBeenCalledTimes(rendersAfterMount);
  });
});
