import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as IpcChannels from "./channels.ts";
import * as DesktopIpc from "./DesktopIpc.ts";
import { installRevealThreadPopout } from "./methods/window.ts";

it.effect("answers only the main window's top frame", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              main: Effect.succeedSome({
                webContents: { id: 1, mainFrame },
              } as unknown as Electron.BrowserWindow),
            }),
          ),
        ),
      ),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });
    yield* ipc.handleSync({
      channel: "desktop:prepare-thread-popout",
      handler: () => Effect.succeed("ec-thread-popout-0123456789abcdef0123456789abcdef"),
    });

    const senders = {
      app: { sender: { id: 1 }, senderFrame: mainFrame },
      appSubframe: { sender: { id: 1 }, senderFrame: {} },
      previewGuest: { sender: { id: 2 }, senderFrame: {} },
      popoutChild: { sender: { id: 3 }, senderFrame: {} },
    };
    const results: Record<string, unknown> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const event = { ...sender, returnValue: "unset" as unknown };
      const popoutEvent = { ...sender, returnValue: "unset" as unknown };
      sync.get("token-sync")!(event);
      sync.get("desktop:prepare-thread-popout")!(popoutEvent);
      results[name] = [
        yield* Effect.promise(() =>
          Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
        ),
        event.returnValue,
        popoutEvent.returnValue,
      ];
    }
    assert.deepEqual(results, {
      app: ["secret", "secret", "ec-thread-popout-0123456789abcdef0123456789abcdef"],
      appSubframe: ["rejected", undefined, undefined],
      previewGuest: ["rejected", undefined, undefined],
      popoutChild: ["rejected", undefined, undefined],
    });
  }),
);

it.effect(
  "installRevealThreadPopout restricts sync reveal to main top frame and fails closed",
  () =>
    Effect.gen(function* () {
      const mainFrame = {};
      const listeners = new Map<
        string,
        (event: Electron.IpcMainEvent, ...args: readonly unknown[]) => void
      >();
      const revealThreadPopout = vi.fn(
        (frameName: string) => frameName === "ec-thread-popout-0123456789abcdef0123456789abcdef",
      );
      const fakeIpcMain = {
        removeAllListeners: (channel: string) => {
          listeners.delete(channel);
          return fakeIpcMain as Electron.IpcMain;
        },
        on: (
          channel: string,
          listener: (event: Electron.IpcMainEvent, ...args: readonly unknown[]) => void,
        ) => {
          listeners.set(channel, listener);
          return fakeIpcMain as Electron.IpcMain;
        },
      } as Pick<Electron.IpcMain, "removeAllListeners" | "on">;
      const layer = Layer.mergeAll(
        Layer.mock(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome({
            webContents: { id: 1, mainFrame },
          } as unknown as Electron.BrowserWindow),
        }),
        Layer.mock(DesktopWindow.DesktopWindow, {
          revealThreadPopout: (frameName) => Effect.sync(() => revealThreadPopout(frameName)),
        }),
      );

      yield* installRevealThreadPopout(fakeIpcMain).pipe(Effect.provide(layer));
      const listener = listeners.get(IpcChannels.REVEAL_THREAD_POPOUT_CHANNEL);
      assert.isDefined(listener);

      const frameName = "ec-thread-popout-0123456789abcdef0123456789abcdef";
      const send = (sender: { sender: { id: number }; senderFrame: unknown }, raw: unknown) => {
        const event = { ...sender, returnValue: "unset" as unknown } as Electron.IpcMainEvent;
        listener!(event, raw);
        return event.returnValue;
      };

      assert.strictEqual(send({ sender: { id: 1 }, senderFrame: mainFrame }, frameName), true);
      assert.strictEqual(send({ sender: { id: 1 }, senderFrame: mainFrame }, "unknown"), false);
      assert.strictEqual(send({ sender: { id: 1 }, senderFrame: mainFrame }, 123), false);
      assert.strictEqual(send({ sender: { id: 1 }, senderFrame: {} }, frameName), undefined);
      assert.strictEqual(send({ sender: { id: 2 }, senderFrame: {} }, frameName), undefined);
      assert.strictEqual(send({ sender: { id: 3 }, senderFrame: {} }, frameName), undefined);
      assert.deepEqual(revealThreadPopout.mock.calls, [[frameName], ["unknown"]]);

      revealThreadPopout.mockImplementationOnce(() => {
        throw new Error("boom");
      });
      assert.strictEqual(send({ sender: { id: 1 }, senderFrame: mainFrame }, frameName), false);
    }),
);
