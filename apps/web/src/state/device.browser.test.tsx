import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentAuthorizationError,
  EnvironmentId,
  ThreadId,
  type DeviceServiceState,
} from "@egresscode/contracts";
import { scopedThreadKey } from "@egresscode/client-runtime/environment";
import { EnvironmentRegistry } from "@egresscode/client-runtime/connection";
import { createDeviceEnvironmentAtoms } from "@egresscode/client-runtime/state/device";
import { Effect, Layer, Stream } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useEffect } from "react";

import { act, render } from "../../test/render";
import { DevicePanel } from "../components/device/DevicePanel";
import {
  startAgentOpenedPreviews,
  resetDeviceSessionBaselinesForTests,
} from "../components/preview/agentOpenedPreviews";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { deviceEnvironment, useDeviceState } from "./device";

vi.mock(import("./presentation"), async (original) => {
  const presentation = await original();
  const enabled = EnvironmentId.make("device-loading");
  const disabled = EnvironmentId.make("device-disabled");
  return {
    ...presentation,
    environmentPresentations: {
      ...presentation.environmentPresentations,
      serverConfigsAtom: Atom.make(
        new Map([
          [enabled, { settings: { enableDeviceSupport: true } }],
          [disabled, { settings: { enableDeviceSupport: false } }],
        ]),
      ) as unknown as typeof presentation.environmentPresentations.serverConfigsAtom,
    },
    environmentSummaries: {
      ...presentation.environmentSummaries,
      connectedEnvironmentIdsAtom: Atom.make([enabled, disabled]),
    },
  };
});
vi.mock(import("../hooks/useSettings"), () => ({
  getClientSettings: (() => ({ browserAutoShowFloatingPreview: true })) as never,
  useClientSettings: ((
    select: (settings: { browserAutoShowFloatingPreview: boolean }) => unknown,
  ) => select({ browserAutoShowFloatingPreview: true })) as never,
}));
vi.mock(import("./use-atom-command"), () => {
  const run = () => Promise.resolve({ _tag: "Success", value: {} });
  return { useAtomCommand: (() => run) as never };
});
vi.mock(import("../components/device/DeviceHostUpdates"), () => ({
  DeviceHostUpdates: () => null,
}));

it("baselines the first device snapshot without reopening dismissed devices", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const threadRef = {
    environmentId: EnvironmentId.make("device-loading"),
    threadId: ThreadId.make("thread"),
  };
  const threadKey = scopedThreadKey(threadRef);
  const snapshot: DeviceServiceState = {
    hosts: [],
    hostStatus: "ready",
    hostStatuses: {},
    devices: [
      {
        hostId: "local",
        id: "phone",
        platform: "ios",
        name: "Phone",
        version: "26",
        booted: true,
        physical: false,
      },
    ],
    sessions: [
      {
        threadId: threadRef.threadId,
        hostId: "local",
        deviceId: "phone",
        platform: "ios",
        openedAt: "2026-10-01T00:00:00Z",
      },
    ],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };
  const registry = appAtomRegistry;
  resetDeviceSessionBaselinesForTests();
  using _baselines = { [Symbol.dispose]: resetDeviceSessionBaselinesForTests };
  const stateAtom = Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial());
  using subscription = vi.spyOn(deviceEnvironment, "state").mockReturnValue(stateAtom);
  using _store = {
    [Symbol.dispose]: () => usePreviewMiniPlayerStore.getState().removeThread(threadRef),
  };
  using _following = { [Symbol.dispose]: startAgentOpenedPreviews() };
  let loaded = false;
  function Probe() {
    const device = useDeviceState(threadRef.environmentId);
    useEffect(() => {
      loaded = device.loaded;
    }, [device.loaded]);
    return null;
  }
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <Probe />
    </RegistryContext.Provider>,
  );
  const initiallyLoaded = loaded;
  await act(() => registry.set(stateAtom, AsyncResult.success(snapshot)));
  expect(usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]).toBeUndefined();
  expect(initiallyLoaded).toBe(false);
  expect(loaded).toBe(true);
  expect(subscription).not.toHaveBeenCalledWith(EnvironmentId.make("device-disabled"));

  await act(() => registry.set(stateAtom, AsyncResult.waiting(AsyncResult.success(snapshot))));
  expect(loaded).toBe(true);

  const nextDevice = { ...snapshot.devices[0]!, id: "tablet", name: "Tablet" };
  await act(() =>
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...snapshot,
        devices: [...snapshot.devices, nextDevice],
        sessions: [...snapshot.sessions, { ...snapshot.sessions[0]!, deviceId: nextDevice.id }],
        revision: 2,
      }),
    ),
  );
  expect(usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]?.source).toEqual({
    kind: "device",
    hostId: "local",
    deviceId: "tablet",
    platform: "ios",
    name: "Tablet",
  });
});

it("interrupts the live RPC subscription when Device is disabled", async () => {
  let opened = false;
  let interrupted = false;
  const followStream = () =>
    Stream.fromEffect(
      Effect.sync(() => {
        opened = true;
      }).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true;
          }),
        ),
      ),
    );
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
      followStream,
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
  );
  const live = createDeviceEnvironmentAtoms(runtime);
  using _subscription = vi.spyOn(deviceEnvironment, "state").mockImplementation(live.state);
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  function Probe({ enabled }: { enabled: boolean }) {
    useDeviceState(enabled ? EnvironmentId.make("device-loading") : null);
    return null;
  }
  const renderProbe = (enabled: boolean) => (
    <RegistryContext.Provider value={registry}>
      <Probe enabled={enabled} />
    </RegistryContext.Provider>
  );
  await using screen = await render(renderProbe(true));
  await vi.waitFor(() => expect(opened).toBe(true));
  await screen.rerender(renderProbe(false));
  await vi.waitFor(() => expect(interrupted).toBe(true));
});

it("reports a failed first device load and retries it", async () => {
  let attempts = 0;
  const stateAtom = Atom.make(
    (): AsyncResult.AsyncResult<DeviceServiceState, EnvironmentAuthorizationError> => {
      attempts += 1;
      return attempts === 1
        ? AsyncResult.fail(
            new EnvironmentAuthorizationError({
              requiredScope: "orchestration:read",
              message: "Device access denied",
            }),
          )
        : AsyncResult.success({
            hosts: [],
            hostStatus: "ready",
            hostStatuses: {},
            devices: [],
            sessions: [],
            onboardingCompleted: true,
            agentAccessEnabled: false,
            hubBasePath: "/api/device-hub",
            revision: 1,
          });
    },
  ).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using _subscription = vi.spyOn(deviceEnvironment, "state").mockReturnValue(stateAtom);
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <DevicePanel
        mode="embedded"
        threadRef={{
          environmentId: EnvironmentId.make("device-load-failure"),
          threadId: ThreadId.make("thread"),
        }}
        surface={{ id: "device", kind: "device" }}
        visible
        onDismissSetup={() => undefined}
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByRole("alert").getByText("Device access denied")).toBeVisible();

  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByRole("button", { name: "Refresh devices" })).toBeVisible();
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});
