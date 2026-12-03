import { toServerClock } from "@egresscode/client-runtime/clock";
import type { EnvironmentId } from "@egresscode/contracts";
import { formatDuration } from "@egresscode/shared/orchestrationTimingCopy";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { isEcWsReadWorkEntry } from "@egresscode/client-runtime/work-log/ec-ws-read-slices";
import {
  groupConsecutiveEcWsReplaceEntries,
  type EcWsReplaceWorkLogSegment,
} from "@egresscode/client-runtime/work-log/ec-ws-replace-groups";
import type { TimelineWorkEntry } from "./timelineRowContext";

export type WorkspaceReadSegment = {
  readonly kind: "ec-ws-read-group";
  readonly id: string;
  readonly items: readonly [TimelineWorkEntry, TimelineWorkEntry, ...TimelineWorkEntry[]];
};

export type WorkGroupSegment = EcWsReplaceWorkLogSegment<TimelineWorkEntry> | WorkspaceReadSegment;

export function groupWorkEntries(
  entries: readonly TimelineWorkEntry[],
  workspaceRoot: string | undefined,
  readOrigins: ReadonlyMap<string, string> | undefined,
): WorkGroupSegment[] {
  const segments = groupConsecutiveEcWsReplaceEntries(entries, (entry) => entry, workspaceRoot);
  if (!readOrigins?.size) return segments;
  const originOf = (segment: (typeof segments)[number] | undefined) =>
    segment?.kind === "entry" && isEcWsReadWorkEntry(segment.item)
      ? readOrigins.get(segment.id)
      : undefined;
  const result: WorkGroupSegment[] = [];
  for (let index = 0; index < segments.length;) {
    const first = segments[index]!;
    const second = segments[index + 1];
    const origin = originOf(first);
    if (
      origin &&
      first.kind === "entry" &&
      second?.kind === "entry" &&
      originOf(second) === origin
    ) {
      const items: [TimelineWorkEntry, TimelineWorkEntry, ...TimelineWorkEntry[]] = [
        first.item,
        second.item,
      ];
      index += 2;
      for (
        let next = segments[index];
        next?.kind === "entry" && originOf(next) === origin;
        next = segments[++index]
      ) {
        items.push(next.item);
      }
      result.push({ kind: "ec-ws-read-group", id: "ec-ws-read-group:" + origin, items });
    } else {
      result.push(first);
      index += 1;
    }
  }
  return result;
}

export function formatWorkingTimerNow(startIso: string, environmentId: EnvironmentId): string {
  const startedAtMs = Date.parse(startIso);
  if (!Number.isFinite(startedAtMs)) {
    return m(msg("{seconds}s", { seconds: 0 }));
  }

  const elapsedSeconds = Math.max(
    0,
    Math.floor((toServerClock(environmentId, Date.now()) - startedAtMs) / 1000),
  );
  if (elapsedSeconds < 60) {
    return m(msg("{seconds}s", { seconds: elapsedSeconds }));
  }

  return formatDuration(elapsedSeconds * 1_000, m);
}
