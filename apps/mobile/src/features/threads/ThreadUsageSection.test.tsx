import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadUsage,
  type ScopedThreadRef,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const { threadUsageAtom } = vi.hoisted(() => ({ threadUsageAtom: vi.fn() }));
vi.mock("../../state/threads", () => ({ threadUsageAtom }));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

import { ThreadUsageSection } from "./ThreadUsageSection";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("test-environment"),
  threadId: ThreadId.make("test-thread"),
};
const otherThread = { ...threadRef, threadId: ThreadId.make("other-thread") };

const completeUsage: OrchestrationV2ThreadUsage = {
  turnCount: 2,
  countedTurns: 2,
  timedTurns: 2,
  inputTokens: 1_200,
  outputTokens: 300,
  durationMs: 12_000,
  cachedInputTokens: 200,
  reasoningTokens: 20,
  otherTokens: 0,
  costAmount: null,
  costCurrency: null,
};

const emptyUsage: OrchestrationV2ThreadUsage = {
  turnCount: 0,
  countedTurns: 0,
  timedTurns: 0,
  inputTokens: null,
  outputTokens: null,
  durationMs: null,
  cachedInputTokens: 0,
  reasoningTokens: 0,
  otherTokens: 0,
  costAmount: null,
  costCurrency: null,
};

class ThreadUsageRequestError extends Schema.TaggedError<
  ThreadUsageRequestError,
  { readonly brand: unique symbol }
>()("ThreadUsageRequestError", { cause: Schema.Defect() }) {}

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const requests = new Map<ThreadId, PromiseWithResolvers<OrchestrationV2ThreadUsage>>();
  // Let the previous thread's response settle even after the component switches away.
  const queries = Atom.family((threadId: ThreadId) =>
    Atom.make(
      Effect.tryPromise({
        try: () => {
          const request = Promise.withResolvers<OrchestrationV2ThreadUsage>();
          requests.set(threadId, request);
          return request.promise;
        },
        catch: (cause) => new ThreadUsageRequestError({ cause }),
      }),
    ).pipe(Atom.keepAlive),
  );
  threadUsageAtom.mockImplementation((ref: ScopedThreadRef) => queries(ref.threadId));
  const container = document.createElement("div");
  const root = createRoot(container);
  function render(ref: ScopedThreadRef) {
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ThreadUsageSection threadRef={ref} />
        </RegistryContext.Provider>,
      ),
    );
  }
  render(threadRef);
  return {
    container,
    render,
    refresh(ref: ScopedThreadRef) {
      act(() => registry.refresh(queries(ref.threadId)));
    },
    async succeed(ref: ScopedThreadRef, usage: OrchestrationV2ThreadUsage) {
      await act(async () => requests.get(ref.threadId)!.resolve(usage));
      expect(AsyncResult.getOrElse(registry.get(queries(ref.threadId)), () => null)).toEqual(usage);
    },
    async fail(ref: ScopedThreadRef) {
      await act(async () => requests.get(ref.threadId)!.reject(new Error("Not Found")));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      threadUsageAtom.mockReset();
      vi.unstubAllGlobals();
    },
  };
}

describe("ThreadUsageSection", () => {
  it("shows combined tokens without double-counting cached input or reasoning tokens", async () => {
    using screen = setup();
    await screen.succeed(threadRef, {
      ...completeUsage,
      costAmount: 0.0125,
      costCurrency: "USD",
      cacheSavingsUsd: 0.0012,
      cacheSavingsTurns: 1,
    });
    expect(screen.container.innerHTML).toContain("Input tokens</span><span>1,200");
    expect(screen.container.innerHTML).toContain("Cached input (in input)</span><span>200");
    expect(screen.container.innerHTML).toContain("Output tokens</span><span>300");
    expect(screen.container.innerHTML).toContain("Reasoning (in output)</span><span>20");
    expect(screen.container.innerHTML).toContain("Total tokens</span><span>1,500");
    expect(screen.container.innerHTML).toContain("Turn time</span><span>12s");
    expect(screen.container.innerHTML).toContain("Cost</span><span>$0.01");
    expect(screen.container.innerHTML).toContain("Cache savings</span><span>≈$0.0012 (1/2)");
  });

  it("keeps the selected thread's partial usage when the previous thread responds late", async () => {
    using screen = setup();
    screen.render(otherThread);
    expect(screen.container.textContent).toContain("Loading usage");

    await screen.succeed(otherThread, {
      ...completeUsage,
      turnCount: 4,
      countedTurns: 1,
      timedTurns: 3,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheRecordedTurns: 1,
      outputTokens: null,
      durationMs: 0,
    });
    const partialView = screen.container.innerHTML;
    expect(partialView).toContain("Input tokens</span><span>0");
    expect(partialView).toContain("Cached input (in input)</span><span>0");
    expect(partialView).toContain("Output tokens</span><span>Not recorded");
    expect(partialView).not.toContain("Total tokens");
    expect(partialView).toContain("Turn time</span><span>0ms");
    expect(partialView).toContain("Tokens reported for 1 of 4 turns.");
    expect(partialView).toContain("Time recorded for 3 of 4 turns.");

    await screen.succeed(threadRef, completeUsage);
    expect(screen.container.innerHTML).toBe(partialView);
  });

  it("shows unavailable when the initial request fails", async () => {
    using screen = setup();
    expect(screen.container.textContent).toContain("Loading usage");
    await screen.fail(threadRef);
    expect(screen.container.textContent).toContain("Thread usage is unavailable.");
  });

  it.each([
    { state: "recorded", usage: completeUsage, visible: "Total tokens" },
    { state: "empty", usage: emptyUsage, visible: "No provider turns recorded yet." },
  ])("hides the previous $state result when a refresh fails", async ({ usage, visible }) => {
    using screen = setup();
    await screen.succeed(threadRef, usage);
    expect(screen.container.textContent).toContain(visible);

    screen.refresh(threadRef);
    expect(screen.container.textContent).toContain(visible);
    await screen.fail(threadRef);

    expect(screen.container.textContent).toContain("Thread usage is unavailable.");
    expect(screen.container.textContent).not.toContain(visible);

    screen.refresh(threadRef);
    expect(screen.container.textContent).toContain("Loading usage");
    expect(screen.container.textContent).not.toContain(visible);
    await screen.succeed(threadRef, usage);
    expect(screen.container.textContent).toContain(visible);
  });
});
