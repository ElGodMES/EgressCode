import { useAtomValue } from "@effect/atom-react";
import { ecToolResultIndicatesFailure } from "@egresscode/client-runtime/ecToolSummary";
import {
  parseEcWsReadResult,
  parseEcWsReadSlicesFromWorkEntry,
  resolveEcWsReadTimestampMs,
  type ParsedEcWsReadSlice,
} from "@egresscode/client-runtime/work-log/ec-ws-read-slices";
import { formatEcWsReplaceGroupFileCount } from "@egresscode/client-runtime/work-log/ec-ws-replace-groups";
import {
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
} from "@egresscode/client-runtime/work-log/item-detail";
import {
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
  resolveWorkspaceFilePath,
} from "@egresscode/shared/path";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, EyeIcon, XIcon } from "lucide-react";
import { use, useState } from "react";
import { workEntryDisplayIndicatesToolFailure } from "../../session-logic";
import { orchestrationEnvironment } from "../../state/orchestration";
import { Button } from "../ui/button";
import { EcWsReadSlicePreview } from "./EcWsReadSlicePreview";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { buildToolCallExpandedBody } from "./TimelineWorkEntryRow.logic";
import type { WorkspaceReadSegment } from "./TimelineWorkGroupRows.logic";
import { TimelineRowCtx, WorkGroupViewCtx, type TimelineWorkEntry } from "./timelineRowContext";
import { V2ItemInspector } from "./V2ItemInspector";
import { WorkLogButton, WorkLogDetails } from "./WorkLog";

function readPathKey(path: string): string {
  const normalized = normalizeProjectPathForComparison(path);
  const separator = isWindowsAbsolutePath(normalized) ? "\\" : "/";
  const withoutDots = normalized
    .split(separator)
    .filter((segment) => segment !== ".")
    .join(separator);
  return normalizeProjectPathForComparison(
    withoutDots || (normalized.startsWith(separator) ? separator : ""),
  );
}

function describeRead(
  entry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  includeRecorded: boolean,
) {
  const item = entry.projectedItem?.item ?? entry.structuredPayload;
  const targets = parseEcWsReadSlicesFromWorkEntry(entry, { workspaceRoot });
  const roots = new Map(
    targets?.flatMap(({ cwd }) => (cwd === null ? [] : [[readPathKey(cwd), cwd] as const])),
  );
  const root =
    roots.size === 1 && targets?.every(({ cwd }) => cwd !== null)
      ? roots.values().next().value
      : undefined;
  const blocks =
    includeRecorded &&
    item?.type === "dynamic_tool" &&
    item.status === "completed" &&
    !item.outputOmitted &&
    !ecToolResultIndicatesFailure(item.output)
      ? parseEcWsReadResult(item.output, { workspaceRoot: root ?? workspaceRoot })
      : null;
  const recorded =
    blocks?.flatMap((block, index) => {
      if (block.kind !== "source" && block.kind !== "empty") return [];
      // The result array can include diagnostic blocks that are not in the request.
      const matchingTargets = targets?.filter(
        ({ rawPath, cwd }) =>
          cwd !== null &&
          readPathKey(resolveWorkspaceFilePath(rawPath, cwd)) ===
            readPathKey(resolveWorkspaceFilePath(block.slice.rawPath, cwd)),
      );
      const matchingRoots = new Set(matchingTargets?.map(({ cwd }) => readPathKey(cwd!)));
      const cwd = matchingRoots.size === 1 ? matchingTargets?.[0]?.cwd : undefined;
      return [{ index, slice: block.slice, cwd }];
    }) ?? [];
  return { entry, root, targets, recorded };
}

type ReadChoice = {
  entry: TimelineWorkEntry;
  key: string;
  label: string;
  root: string | undefined;
  sliceIndex: number | undefined;
  currentSlices: readonly ParsedEcWsReadSlice[];
};

export function EcWsReadGroupRow({
  segment: { id, items },
  workspaceRoot,
  onToggleEntry,
  onContentReady,
}: {
  segment: WorkspaceReadSegment;
  workspaceRoot: string | undefined;
  onToggleEntry?: (collapsed: boolean) => void;
  onContentReady?: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const groupView = use(WorkGroupViewCtx);
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(() => groupView?.state.expandedEntries.has(id) ?? false);
  const [selection, setSelection] = useState<string>();
  const { activeThreadEnvironmentId: environmentId, turnItemSource: source } = ctx;
  const root = workspaceRoot ?? ctx.markdownCwd;
  const reads = useAtomValue(
    Atom.make((get) =>
      items.map((entry) => {
        const projected = entry.projectedItem;
        if (!expanded || !projected || !turnItemNeedsDetailFetch(projected.item)) {
          return describeRead(entry, root, expanded);
        }
        const input = {
          threadId: projected.sourceThreadId,
          itemId: projected.sourceItemId,
          revision: turnItemDetailRevision(projected.item),
        };
        const detail = get(
          source?.detail(input) ?? orchestrationEnvironment.turnItem({ environmentId, input }),
        );
        const item = AsyncResult.isSuccess(detail) ? detail.value.item : null;
        if (item?.type !== projected.item.type) return describeRead(entry, root, true);
        return describeRead(
          {
            ...entry,
            structuredPayload: item,
            projectedItem: { ...projected, item },
          },
          root,
          true,
        );
      }),
    ),
  );
  const knownPaths = reads.flatMap(({ targets }) => targets ?? []);
  const fileCount = reads.every(({ targets }) => targets?.length)
    ? new Set(
        knownPaths.map(({ rawPath, cwd }) =>
          JSON.stringify([
            cwd === null ? null : readPathKey(cwd),
            readPathKey(cwd === null ? rawPath : resolveWorkspaceFilePath(rawPath, cwd)),
          ]),
        ),
      ).size
    : null;
  const count = items.length;
  const failed = items.filter(workEntryDisplayIndicatesToolFailure).length;
  const label =
    failed === count
      ? gt("Failed to read workspace files ({count})", { count })
      : items.some(({ toolLifecycleStatus }) => toolLifecycleStatus === "inProgress")
        ? gt("Reading workspace files ({count})", { count })
        : gt("Read workspace files ({count})", { count });
  const structuredReads = reads.filter(({ recorded }) => recorded.length > 0);
  const sharedRoot = structuredReads[0]?.root;
  const showSharedRoot =
    sharedRoot !== undefined &&
    structuredReads.every(
      ({ root, recorded }) =>
        root !== undefined &&
        readPathKey(root) === readPathKey(sharedRoot) &&
        recorded.every(({ cwd }) => cwd !== undefined),
    );
  const choices = expanded
    ? reads.flatMap<ReadChoice>(({ entry, recorded, root, targets }, index) =>
        recorded.length > 0
          ? recorded.map(({ index: sliceIndex, slice, cwd }) => ({
              entry,
              key: JSON.stringify([entry.id, sliceIndex]),
              label:
                !showSharedRoot && cwd !== undefined
                  ? `${cwd} · ${slice.chipLabel}`
                  : slice.chipLabel,
              root,
              sliceIndex,
              currentSlices: cwd === undefined ? [] : [{ ...slice, cwd }],
            }))
          : [
              {
                entry,
                key: JSON.stringify([entry.id, null]),
                label: gt("{label} ({count})", { label: entry.label, count: index + 1 }),
                root,
                sliceIndex: undefined,
                currentSlices: targets ?? [],
              },
            ],
      )
    : [];
  const active = choices.find(({ key }) => key === selection) ?? choices[0];
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  const ready = () => {
    if (groupView) groupView.onContentReady?.(id);
    else onContentReady?.();
  };
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (groupView) {
      if (next) groupView.state.expandedEntries.add(id);
      else groupView.state.expandedEntries.delete(id);
      groupView.onToggleEntry(!next, id);
    } else {
      onToggleEntry?.(!next);
    }
  };

  return (
    <div data-work-entry-id={id} data-ws-read-group-id={id} data-ws-read-group-count={count}>
      <WorkLogButton
        aria-expanded={expanded}
        onClick={toggle}
        icon={<EyeIcon className="size-3.5 text-muted-foreground" />}
        label={
          <span className="inline-flex max-w-full items-baseline gap-x-2">
            <span className="truncate">{label}</span>
            {fileCount === null ? null : (
              <span className="text-xs text-muted-foreground">
                {formatEcWsReplaceGroupFileCount(fileCount, m)}
              </span>
            )}
            {failed > 0 && failed < count ? (
              <span className="text-xs text-destructive">
                {gt("{count} failed", { count: failed })}
              </span>
            ) : null}
          </span>
        }
        trailing={
          <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
            <TimelineRowTimestamp
              createdAt={items[0].createdAt}
              timestampFormat={ctx.timestampFormat}
            />
            {failed > 0 ? <XIcon aria-hidden className="size-3 text-destructive" /> : null}
            <Chevron aria-hidden className="size-3.5" />
          </span>
        }
      />
      {expanded && active ? (
        <WorkLogDetails kind="panel">
          <div className="ms-7 space-y-2">
            {showSharedRoot ? (
              <p className="break-all font-mono text-xs text-muted-foreground" dir="ltr">
                {sharedRoot}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-1">
              {choices.map((choice) => (
                <Button
                  key={choice.key}
                  type="button"
                  size="xs"
                  variant={choice.key === active.key ? "secondary" : "outline"}
                  aria-pressed={choice.key === active.key}
                  onClick={() => setSelection(choice.key)}
                >
                  <span className="truncate font-mono" dir="ltr">
                    {choice.label}
                  </span>
                </Button>
              ))}
            </div>
            {active.entry.projectedItem ? (
              <V2ItemInspector
                key={active.entry.id}
                projectedItem={active.entry.projectedItem}
                environmentId={environmentId}
                cwd={ctx.markdownCwd}
                workspaceRoot={active.root ?? root}
                onOpenToolDiff={ctx.onOpenToolDiff}
                onImageExpand={ctx.onImageExpand}
                source={source}
                hideReadRoot={showSharedRoot && active.sliceIndex !== undefined}
                readSliceIndex={active.sliceIndex}
                onInitialOutputReady={ready}
              />
            ) : (
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap text-xs">
                {buildToolCallExpandedBody(active.entry, root, active.entry.label, null, m)}
              </pre>
            )}
            {active.currentSlices.length > 0 ? (
              <CurrentReadPreview
                key={active.key}
                entry={active.entry}
                slices={active.currentSlices}
                onContentReady={ready}
              />
            ) : null}
          </div>
        </WorkLogDetails>
      ) : null}
    </div>
  );
}

function CurrentReadPreview({
  entry,
  slices,
  onContentReady,
}: {
  entry: TimelineWorkEntry;
  slices: readonly ParsedEcWsReadSlice[];
  onContentReady: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const item = entry.projectedItem?.item ?? entry.structuredPayload;
  return (
    <EcWsReadSlicePreview
      slices={slices}
      environmentId={ctx.activeThreadEnvironmentId}
      threadRef={ctx.threadRef}
      workspaceRoot={ctx.workspaceRoot ?? ctx.markdownCwd}
      resolvedTheme={ctx.resolvedTheme}
      toolCallTimestampMs={resolveEcWsReadTimestampMs({
        completedAt: item?.completedAt,
        updatedAt: item?.updatedAt,
        startedAt: item?.startedAt,
        createdAt: entry.createdAt,
      })}
      isGuestView={ctx.turnItemSource !== undefined}
      onContentReady={onContentReady}
    />
  );
}
