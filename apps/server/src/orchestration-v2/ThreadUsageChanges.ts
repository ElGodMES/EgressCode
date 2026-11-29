import {
  type ApplicationStoredEvent,
  OrchestrationV2GetThreadProjectionError,
  type ThreadId,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

function usageOwner(stored: ApplicationStoredEvent) {
  if (!("event" in stored)) return null;
  const { event } = stored;
  switch (event.type) {
    case "provider-turn.updated":
    case "thread.created":
    case "thread.deleted":
      return event.threadId;
    case "subagent.updated":
      return event.payload.threadId;
    default:
      return null;
  }
}

export function threadUsageChanges(
  threadId: ThreadId,
  events: Pick<
    OrchestrationEventStore["Service"],
    "latestApplicationSequence" | "streamProjectedApplicationEvents"
  >,
  readMembership: ProjectionStoreV2Shape["getThreadUsageMembership"],
) {
  return Stream.unwrap(
    Effect.gen(function* () {
      // Replay from before the membership read so a concurrent commit cannot fall between reads.
      const afterSequence = yield* events.latestApplicationSequence;
      let membership = yield* readMembership(threadId);
      const revisions = events
        .streamProjectedApplicationEvents({
          afterSequence,
          filter: (stored) => usageOwner(stored) !== null,
          project: (stored) => ({
            sequence: stored.sequence,
            owner: usageOwner(stored),
            type: "event" in stored ? stored.event.type : stored.type,
          }),
        })
        .pipe(
          Stream.filterEffect((fact) => {
            // A new row may complete an existing task edge even when its lineage names another parent.
            const candidates =
              fact.type === "thread.created" ? membership.pendingChildren : membership.members;
            if (fact.owner === null || !candidates.has(fact.owner)) return Effect.succeed(false);
            if (fact.type === "provider-turn.updated") return Effect.succeed(true);
            return readMembership(threadId).pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed({
                    members: new Set<ThreadId>(),
                    pendingChildren: new Set<ThreadId>(),
                  }),
              }),
              Effect.map((next) => {
                const previous = membership.members;
                membership = next;
                return previous.size !== next.members.size || !previous.isSubsetOf(next.members);
              }),
            );
          }),
          Stream.map(({ sequence }) => ({ sequence })),
          Stream.buffer({ capacity: 1, strategy: "sliding" }),
        );
      return Stream.concat(Stream.make({ sequence: afterSequence }), revisions);
    }),
  ).pipe(
    Stream.mapError(
      (cause) =>
        new OrchestrationV2GetThreadProjectionError({
          threadId,
          message: `Failed to subscribe to usage changes for thread ${threadId}`,
          cause,
        }),
    ),
  );
}
