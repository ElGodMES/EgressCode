import { ThreadId } from "@egresscode/contracts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  HttpBody,
  HttpClient,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { waitForBotThreadReply } from "./botWait.ts";

const threadId = ThreadId.make("thread-bot-wait");
const baselineAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const replyAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");

const makeRequest = () =>
  HttpServerRequest.fromWeb(new Request("http://127.0.0.1/bot/v1/wait", { method: "POST" }));

const mockRequestLayer = Layer.succeed(HttpServerRequest.HttpServerRequest, makeRequest());

const provideWait = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  layer: Layer.Layer<ThreadManagementService.ThreadManagementService>,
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

const startWaitingPost = () =>
  Effect.gen(function* () {
    const received = yield* Deferred.make<HttpServerRequest.HttpServerRequest>();
    const reply = yield* Deferred.make<void>();
    const responseBody = yield* Deferred.make<HttpServerResponse.HttpServerResponse>();
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(0),
      getThreadSnapshot: () =>
        Effect.succeed({
          projection: { messages: [] },
          snapshotSequence: 1,
        } as never),
      streamStoredEventsFrom: () =>
        Stream.fromEffect(
          Deferred.await(reply).pipe(
            Effect.as({
              event: {
                type: "message.updated",
                payload: {
                  id: "msg-reply",
                  role: "assistant",
                  text: "done",
                  createdAt: replyAt,
                  updatedAt: replyAt,
                },
              },
            } as never),
          ),
        ),
    });
    const services = yield* Layer.build(NodeHttpServer.layerTest);
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        expect(yield* request.json).toEqual({ timeoutMs: 30_000 });
        yield* Deferred.succeed(received, request);
        return yield* Deferred.await(responseBody);
      }).pipe(Effect.interruptible),
    ).pipe(Effect.provideContext(services));

    const client = yield* HttpClient.post("/bot/v1/wait", {
      body: HttpBody.jsonUnsafe({ timeoutMs: 30_000 }),
    }).pipe(Effect.provideContext(services), Effect.forkChild);
    const request = yield* Deferred.await(received);
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    const response = NodeHttpServerRequest.toServerResponse(request);
    const waiting = yield* Deferred.make<void>();
    const onWaitRegistration = (event: string | symbol) => {
      if (event === "close") Deferred.doneUnsafe(waiting, Effect.void);
    };
    incoming.on("newListener", onWaitRegistration);
    response.on("newListener", onWaitRegistration);
    // The server also interrupts its handler on close. Observe the waiter from the test fiber.
    const wait = yield* waitForBotThreadReply({ threadId, timeoutMs: 30_000 }).pipe(
      Effect.provide(threads),
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.tap((result) => Deferred.succeed(responseBody, HttpServerResponse.jsonUnsafe(result))),
      Effect.forkChild,
    );
    yield* Deferred.await(waiting).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          incoming.off("newListener", onWaitRegistration);
          response.off("newListener", onWaitRegistration);
        }),
      ),
    );
    return { client, reply, wait };
  });

it.live("returns a delayed reply after consuming the complete POST", () =>
  Effect.gen(function* () {
    const { client, reply } = yield* startWaitingPost();
    yield* Deferred.succeed(reply, undefined);
    const response = yield* Fiber.join(client);
    expect(response.status).toBe(200);
    expect(yield* response.json).toMatchObject({
      timedOut: false,
      message: { id: "msg-reply", text: "done" },
    });
  }),
);

it.live("interrupts the waiter when the client aborts after the complete POST", () =>
  Effect.gen(function* () {
    const { client, wait } = yield* startWaitingPost();
    yield* Fiber.interrupt(client);
    expect(Exit.hasInterrupts(yield* Fiber.await(wait))).toBe(true);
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
