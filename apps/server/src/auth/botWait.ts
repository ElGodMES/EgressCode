import type { ThreadId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpServerRequest } from "effect/http";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  findNewBotWaitReply,
  type BotConversationMessageWire,
  isBotWaitReplyMessage,
  mapBotConversationMessage,
} from "./botThreadApi.ts";

const isThreadNotFound = (error: unknown) =>
  Predicate.hasProperty(error, "cause") &&
  Predicate.hasProperty(error.cause, "_tag") &&
  error.cause._tag === "ProjectionStoreThreadNotFoundError";

export const waitForBotThreadReply = Effect.fn("environment.bot.waitForBotThreadReply")(
  function* (input: { readonly threadId: ThreadId; readonly timeoutMs: number }) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const request = yield* HttpServerRequest.HttpServerRequest;

    const loadMessages = () =>
      threads.getThreadSnapshot(input.threadId).pipe(
        Effect.map((snapshot) => snapshot.projection.messages),
        Effect.catchIf((error) => !isThreadNotFound(error), Effect.die),
      );

    const baselineMessages = yield* loadMessages();
    const baselineIds = new Set(baselineMessages.map((message) => message.id));
    const afterSequence = yield* threads.getThreadEventSequence(input.threadId);

    const mailbox = yield* Queue.unbounded<BotConversationMessageWire>();

    const listener = yield* Stream.runForEach(
      threads.streamStoredEventsFrom({ threadId: input.threadId, afterSequence }),
      (stored) => {
        if (
          stored.event.type === "message.updated" &&
          isBotWaitReplyMessage(stored.event.payload, baselineIds)
        ) {
          return Queue.offer(mailbox, mapBotConversationMessage(stored.event.payload));
        }
        return Effect.void;
      },
    ).pipe(Effect.forkChild);

    const disconnect = Effect.callback<never, never>((resume) => {
      try {
        const response = NodeHttpServerRequest.toServerResponse(request);
        const onClose = () => {
          if (!response.writableEnded) resume(Effect.interrupt);
        };
        if (response.destroyed) {
          onClose();
          return Effect.void;
        }
        response.once("close", onClose);
        return Effect.sync(() => {
          response.off("close", onClose);
        });
      } catch {
        return Effect.void;
      }
    });

    const afterListen = yield* loadMessages();
    const immediate = findNewBotWaitReply(afterListen, baselineIds);
    if (immediate !== null) {
      yield* Fiber.interrupt(listener);
      return { message: immediate, timedOut: false };
    }

    const result = yield* Effect.raceAllFirst([
      Queue.take(mailbox).pipe(Effect.map((message) => ({ message, timedOut: false as const }))),
      Effect.sleep(input.timeoutMs).pipe(Effect.as({ message: null, timedOut: true as const })),
      disconnect,
    ]).pipe(Effect.ensuring(Fiber.interrupt(listener)));
    return result;
  },
);
