import { ThreadId } from "@egresscode/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpServerRequest } from "effect/http";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { waitForBotThreadReply } from "./botWait.ts";

const threadId = ThreadId.make("thread-bot-wait");
const baselineAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const replyAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");

const mockRequestLayer = Layer.succeed(HttpServerRequest.HttpServerRequest, {
  [HttpServerRequest.TypeId]: HttpServerRequest.TypeId,
  source: null,
  url: "http://127.0.0.1/bot/v1/wait",
  method: "POST",
  headers: {},
  remoteAddress: { _tag: "Some", value: "127.0.0.1" },
  cookies: {},
  params: {},
  fragment: null,
});

const provideWait = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  layer: Layer.Layer<unknown, unknown, unknown>,
) => effect.pipe(Effect.provide(layer), Effect.provide(mockRequestLayer));

it.effect("returns a reply that commits during listener registration", () =>
  Effect.gen(function* () {
    let reads = 0;
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(0),
      getThreadSnapshot: () =>
        Effect.sync(() => {
          reads += 1;
          if (reads === 1) {
            return {
              projection: {
                messages: [
                  {
                    id: "msg-base",
                    role: "user",
                    text: "hi",
                    createdAt: baselineAt,
                    updatedAt: baselineAt,
                  },
                ],
              },
              snapshotSequence: 1,
            } as never;
          }
          return {
            projection: {
              messages: [
                {
                  id: "msg-base",
                  role: "user",
                  text: "hi",
                  createdAt: baselineAt,
                  updatedAt: baselineAt,
                },
                {
                  id: "msg-reply",
                  role: "assistant",
                  text: "done",
                  createdAt: replyAt,
                  updatedAt: replyAt,
                },
              ],
            },
            snapshotSequence: 2,
          } as never;
        }),
      streamStoredEventsFrom: () => Stream.never,
    });
    const result = yield* provideWait(
      waitForBotThreadReply({ threadId, timeoutMs: 10_000 }),
      layer,
    );
    expect(result.timedOut).toBe(false);
    expect(result.message).toMatchObject({ id: "msg-reply", text: "done" });
  }),
);

it.effect("times out when no reply arrives", () =>
  Effect.gen(function* () {
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(0),
      getThreadSnapshot: () =>
        Effect.succeed({
          projection: { messages: [] },
          snapshotSequence: 1,
        } as never),
      streamStoredEventsFrom: () => Stream.never,
    });
    const fiber = yield* provideWait(
      waitForBotThreadReply({ threadId, timeoutMs: 2_000 }),
      layer,
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    const result = yield* Fiber.join(fiber);
    expect(result).toEqual({ message: null, timedOut: true });
  }),
);

it.effect("interrupting wait allows another wait to start", () =>
  Effect.gen(function* () {
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(0),
      getThreadSnapshot: () =>
        Effect.succeed({
          projection: { messages: [] },
          snapshotSequence: 1,
        } as never),
      streamStoredEventsFrom: () => Stream.never,
    });
    const fiber = yield* provideWait(
      waitForBotThreadReply({ threadId, timeoutMs: 60_000 }),
      layer,
    ).pipe(Effect.forkChild);
    yield* Fiber.interrupt(fiber);
    const again = yield* provideWait(waitForBotThreadReply({ threadId, timeoutMs: 0 }), layer).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust(1);
    const result = yield* Fiber.join(again);
    expect(result.timedOut).toBe(true);
  }),
);
