import { formatDiffCount } from "@egresscode/client-runtime/diff-count";
import {
  extractEcWsReplaceEntryMeta,
  summarizeEcWsReplaceGroup,
  withFetchedEcWsReplaceTurnItem,
  formatEcWsReplaceGroupFileCount,
  formatEcWsReplaceGroupLabel,
  type EcWsReplaceWorkLogSegment,
} from "@egresscode/client-runtime/work-log/ec-ws-replace-groups";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { orchestrationEnvironment } from "../../state/orchestration";
import {
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
  toolCallLines,
} from "@egresscode/client-runtime/work-log/item-detail";
import { workEntryToolInput } from "@egresscode/client-runtime/work-log/presentation";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, PencilIcon, XIcon } from "lucide-react";
import { use, useState } from "react";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { TimelineRowCtx, WorkGroupViewCtx, type TimelineWorkEntry } from "./timelineRowContext";
import { ToolCallArgs, ToolDiffOutput } from "./ToolDiffOutput";
import { V2ItemInspector } from "./V2ItemInspector";
import { WorkLogDetails, WorkLogRow } from "./WorkLog";

export function EcWsReplaceGroupRow({
  segment,
  workspaceRoot,
  onToggleEntry,
  onContentReady,
}: {
  segment: Extract<EcWsReplaceWorkLogSegment<TimelineWorkEntry>, { kind: "ec-ws-replace-group" }>;
  workspaceRoot: string | undefined;
  onToggleEntry?: (collapsed: boolean) => void;
  onContentReady?: () => void;
}) {
  const groupView = use(WorkGroupViewCtx);
  const { id, summary, items } = segment;
  const [expanded, setExpanded] = useState(() => groupView?.state.expandedEntries.has(id) ?? false);
  const [hasExpanded, setHasExpanded] = useState(expanded);
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next) setHasExpanded(true);
    if (groupView) {
      if (next) groupView.state.expandedEntries.add(id);
      else groupView.state.expandedEntries.delete(id);
      groupView.onToggleEntry(!next, id);
    } else {
      onToggleEntry?.(!next);
    }
  };
  const onInitialOutputReady = () => {
    if (groupView) groupView.onContentReady?.(id);
    else onContentReady?.();
  };
  const view = { segment, workspaceRoot, expanded, toggle, onInitialOutputReady };
  const needsHydration =
    (expanded || (hasExpanded && (!summary.allHaveFilePaths || !summary.allHaveDiffStats))) &&
    items.some(
      (entry) => entry.projectedItem && turnItemNeedsDetailFetch(entry.projectedItem.item),
    );
  return needsHydration ? (
    <HydratedEcWsReplaceGroupRow {...view} />
  ) : (
    <EcWsReplaceGroupRowView {...view} />
  );
}

type GroupViewProps = Pick<
  Parameters<typeof EcWsReplaceGroupRow>[0],
  "segment" | "workspaceRoot"
> & {
  expanded: boolean;
  toggle: () => void;
  onInitialOutputReady: () => void;
};

function HydratedEcWsReplaceGroupRow(props: GroupViewProps) {
  const ctx = use(TimelineRowCtx);
  const summary = useAtomValue(
    Atom.make((get) =>
      summarizeEcWsReplaceGroup(
        props.segment.items.map((entry) => {
          const projected = entry.projectedItem;
          if (!projected || !turnItemNeedsDetailFetch(projected.item)) return entry;
          const input = {
            threadId: projected.sourceThreadId,
            itemId: projected.sourceItemId,
            revision: turnItemDetailRevision(projected.item),
          };
          const detail = get(
            ctx.turnItemSource?.detail(input) ??
              orchestrationEnvironment.turnItem({
                environmentId: ctx.activeThreadEnvironmentId,
                input,
              }),
          );
          return AsyncResult.isSuccess(detail) && detail.value.item?.type === projected.item.type
            ? withFetchedEcWsReplaceTurnItem(entry, detail.value.item)
            : entry;
        }),
        props.workspaceRoot,
      ),
    ),
  );
  return <EcWsReplaceGroupRowView {...props} segment={{ ...props.segment, summary }} />;
}

function EcWsReplaceGroupRowView({
  segment: { id, items, summary },
  workspaceRoot,
  expanded,
  toggle,
  onInitialOutputReady,
}: GroupViewProps) {
  const ctx = use(TimelineRowCtx);
  const m = useMessages();
  const gt = useGT();
  const fileCount = formatEcWsReplaceGroupFileCount(summary.fileCount, m);
  const sharedRootArgs =
    expanded && summary.sharedRoot
      ? toolCallLines({ args: { root: summary.sharedRoot } }).args
      : null;
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <WorkLogRow
      data-work-entry-id={id}
      data-ws-replace-group-id={id}
      data-ws-replace-group-count={summary.editCount}
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      onClick={toggle}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " "))
          return;
        event.preventDefault();
        toggle();
      }}
      icon={<PencilIcon className="size-3.5 text-muted-foreground" />}
      label={
        <span className="inline-flex max-w-full items-baseline gap-x-2">
          <span className="truncate">{formatEcWsReplaceGroupLabel(summary, m)}</span>
          {fileCount !== null ? (
            <span className="text-xs text-muted-foreground">{fileCount}</span>
          ) : null}
          {summary.hasDiffStats ? (
            <span className="space-x-1 text-xs tabular-nums">
              <span className="text-diff-addition">+{formatDiffCount(summary.additions)}</span>
              <span className="text-diff-deletion">-{formatDiffCount(summary.deletions)}</span>
            </span>
          ) : null}
          {summary.hasFailure && summary.failedCount < summary.editCount ? (
            <span className="text-xs text-destructive">
              {gt("{count} failed", { count: summary.failedCount })}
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
          {summary.hasFailure ? <XIcon aria-hidden className="size-3 text-destructive" /> : null}
          <Chevron aria-hidden className="size-3.5" />
        </span>
      }
    >
      {expanded ? (
        <WorkLogDetails kind="panel">
          {sharedRootArgs ? (
            <div className="mb-2.5 text-xs" data-ws-replace-group-root>
              <ToolCallArgs args={sharedRootArgs} renderCodeBlock={renderEditArgumentBlock} />
            </div>
          ) : null}
          {items.map((workEntry, index) => (
            <div
              key={workEntry.id}
              className={
                index === 0 ? "mb-2.5" : "mb-2.5 border-t border-border/40 pt-2.5 last:mb-0"
              }
            >
              {workEntry.projectedItem ? (
                <V2ItemInspector
                  projectedItem={workEntry.projectedItem}
                  environmentId={ctx.activeThreadEnvironmentId}
                  cwd={ctx.markdownCwd}
                  workspaceRoot={workspaceRoot}
                  sharedEditRoot={summary.sharedRoot}
                  onOpenToolDiff={ctx.onOpenToolDiff}
                  onImageExpand={ctx.onImageExpand}
                  source={ctx.turnItemSource}
                  onInitialOutputReady={onInitialOutputReady}
                />
              ) : (
                <UnprojectedEditDetails workEntry={workEntry} sharedEditRoot={summary.sharedRoot} />
              )}
            </div>
          ))}
        </WorkLogDetails>
      ) : null}
    </WorkLogRow>
  );
}

function renderEditArgumentBlock(value: string) {
  return <pre className="whitespace-pre-wrap">{value}</pre>;
}

function UnprojectedEditDetails({
  workEntry,
  sharedEditRoot,
}: {
  workEntry: TimelineWorkEntry;
  sharedEditRoot: string | null;
}) {
  const meta = extractEcWsReplaceEntryMeta(workEntry);
  const { outputText, parsedDiff, failed, inProgress } = meta;
  const toolName = workEntry.toolTitle ?? "ec_ws_replace";
  const call = toolCallLines({
    toolName: "ec_ws_replace",
    args: workEntryToolInput(workEntry),
    output: outputText,
    parsedDiff,
    sharedEditRoot,
    failed,
    ...(inProgress ? { status: "running" } : {}),
  });
  return (
    <div className="space-y-1.5 text-xs">
      {call.args ? (
        <ToolCallArgs
          args={call.args}
          toolName={toolName}
          renderCodeBlock={renderEditArgumentBlock}
        />
      ) : null}
      {call.argsText ? <pre className="whitespace-pre-wrap">{call.argsText}</pre> : null}
      {parsedDiff ? (
        <ToolDiffOutput diff={parsedDiff} />
      ) : outputText ? (
        <pre className="whitespace-pre-wrap">{outputText}</pre>
      ) : null}
    </div>
  );
}
