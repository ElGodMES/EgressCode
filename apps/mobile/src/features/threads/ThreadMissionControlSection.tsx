import { formatDiffCount } from "@egresscode/client-runtime/diff-count";
import { scopeProjectRef, scopeThreadRef } from "@egresscode/client-runtime/environment";
import {
  deriveChecklistDagState,
  filterScratchpadEntries,
  normalizeScratchpadEntries,
  summarizeReservationConflicts,
  type ChecklistDagReadiness,
  type DerivedChecklistDagItem,
  type ExtractedVisualSnapshot,
  type ParsedScratchpadDisplayEntry,
  type ReservationConflictSummary,
} from "@egresscode/client-runtime/mission-control";
import type {
  AssetResource,
  CompletionReceiptSummary,
  EnvironmentId,
  ThreadId,
} from "@egresscode/contracts";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { StatusPill, type StatusTone } from "../../components/StatusPill";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { assetImageSource } from "../../lib/assetImageSource";
import { useAssetUrlState } from "../../state/assets";
import { useProject, useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useThreadWorktreePath } from "../../state/use-thread-detail";
import { useWorkspaceFileAssetUrlState } from "../files/workspaceFileAssetUrl";
import { isSafeSingleOriginSnapshotUri, type ReviewTaskPinInput } from "../review/reviewState";

const DEFAULT_VISIBLE_NOTES = 4;

export interface ThreadMissionControlSectionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenPinnedTaskDiff: (input: ReviewTaskPinInput) => void;
}

export function ThreadMissionControlSection(props: ThreadMissionControlSectionProps) {
  const { environmentId, threadId, onOpenPinnedTaskDiff } = props;
  const gt = useGT();
  const environment = useEnvironmentPresentation(environmentId);
  const isConnected = environment.presentation?.connection.phase === "connected";
  const scratchpadQuery = useEnvironmentQuery(
    isConnected
      ? orchestrationEnvironment.threadScratchpad({
          environmentId,
          input: { threadId },
        })
      : null,
  );
  const threadRef = scopeThreadRef(environmentId, threadId);
  const threadShell = useThreadShell(threadRef);
  const projectRef = threadShell ? scopeProjectRef(environmentId, threadShell.projectId) : null;
  const project = useProject(projectRef);
  const worktreePath = useThreadWorktreePath(threadRef);
  const workspaceCwd = worktreePath ?? threadShell?.worktreePath ?? project?.workspaceRoot ?? null;

  const [selectedAuthor, setSelectedAuthor] = useState<string | null>(null);
  const [showAllNotes, setShowAllNotes] = useState(false);

  const scratchpad = scratchpadQuery.data;
  const checklist = scratchpad?.checklist ?? [];
  const receipts = scratchpad?.receipts ?? [];
  const reservations = scratchpad?.reservations ?? [];

  const dagItems = useMemo(
    () => deriveChecklistDagState(checklist, receipts),
    [checklist, receipts],
  );
  const linkedReceiptIds = useMemo(() => {
    const ids = new Set<string>();
    for (const dagItem of dagItems) {
      if (dagItem.receipt !== null) {
        ids.add(dagItem.receipt.id);
      }
    }
    return ids;
  }, [dagItems]);
  const unlinkedReceipts = useMemo(
    () => receipts.filter((receipt) => !linkedReceiptIds.has(receipt.id)),
    [linkedReceiptIds, receipts],
  );
  const conflicts = useMemo(() => summarizeReservationConflicts(reservations), [reservations]);
  const entries = useMemo(
    () =>
      scratchpad === null
        ? []
        : normalizeScratchpadEntries({
            notes: scratchpad.notes,
            ...(scratchpad.entries !== undefined ? { entries: scratchpad.entries } : {}),
          }).filter((entry) => entry.text.length > 0),
    [scratchpad],
  );
  const authors = useMemo(() => {
    const unique: Array<string> = [];
    for (const entry of entries) {
      if (entry.author !== null && !unique.includes(entry.author)) {
        unique.push(entry.author);
      }
    }
    return unique;
  }, [entries]);
  const effectiveAuthor =
    selectedAuthor !== null && authors.includes(selectedAuthor) ? selectedAuthor : null;
  const filteredEntries = useMemo(
    () => filterScratchpadEntries(entries, { author: effectiveAuthor }),
    [effectiveAuthor, entries],
  );
  const visibleEntries = showAllNotes
    ? filteredEntries
    : filteredEntries.slice(Math.max(0, filteredEntries.length - DEFAULT_VISIBLE_NOTES));
  const hiddenEntryCount = Math.max(0, filteredEntries.length - visibleEntries.length);

  const hasMissionControlContent =
    dagItems.length > 0 ||
    unlinkedReceipts.length > 0 ||
    conflicts.length > 0 ||
    entries.length > 0;

  if (!hasMissionControlContent) {
    return null;
  }

  const completedCount = dagItems.filter((item) => item.readiness === "completed").length;

  return (
    <View testID="thread-mission-control-section" className="gap-3 pb-4 pt-3">
      <View className="flex-row items-center justify-between">
        <Text className="text-xs font-ec-bold uppercase text-foreground-muted">
          <T>Mission Control</T>
        </Text>
        {dagItems.length > 0 ? (
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {gt("{completed} of {total} done", {
              completed: String(completedCount),
              total: String(dagItems.length),
            })}
          </Text>
        ) : null}
      </View>

      {conflicts.length > 0 ? <ReservationConflictNotice conflicts={conflicts} /> : null}

      {dagItems.length > 0 ? (
        <View className="overflow-hidden rounded-2xl border border-border bg-card">
          <View className="border-b border-border px-3.5 py-2">
            <Text className="text-2xs font-ec-bold uppercase text-foreground-muted">
              <T>Plan checklist</T>
            </Text>
          </View>
          {dagItems.map((dagItem, index) => (
            <ChecklistDagRow
              key={dagItem.item.id}
              dagItem={dagItem}
              workspaceCwd={workspaceCwd}
              isLast={index === dagItems.length - 1}
              onOpenPinnedTaskDiff={onOpenPinnedTaskDiff}
            />
          ))}
        </View>
      ) : null}

      {unlinkedReceipts.length > 0 ? (
        <View className="overflow-hidden rounded-2xl border border-border bg-card">
          <View className="border-b border-border px-3.5 py-2">
            <Text className="text-2xs font-ec-bold uppercase text-foreground-muted">
              <T>Completion receipts</T>
            </Text>
          </View>
          {unlinkedReceipts.map((receipt, index) => (
            <UnlinkedReceiptRow
              key={receipt.id}
              receipt={receipt}
              workspaceCwd={workspaceCwd}
              isLast={index === unlinkedReceipts.length - 1}
              onOpenPinnedTaskDiff={onOpenPinnedTaskDiff}
            />
          ))}
        </View>
      ) : null}

      {entries.length > 0 ? (
        <View className="gap-2">
          <View className="flex-row items-center justify-between">
            <Text className="text-2xs font-ec-bold uppercase text-foreground-muted">
              <T>Scratchpad notes</T>
            </Text>
            {scratchpad?.truncated ? (
              <StatusPill
                size="compact"
                label={gt("Truncated")}
                pillClassName="bg-warning"
                textClassName="text-warning-foreground"
              />
            ) : null}
          </View>

          {authors.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerClassName="gap-1.5"
            >
              <Chip
                size="small"
                selected={effectiveAuthor === null}
                label={gt("All authors")}
                onPress={() => setSelectedAuthor(null)}
              />
              {authors.map((author) => (
                <Chip
                  key={author}
                  size="small"
                  selected={effectiveAuthor === author}
                  label={author}
                  onPress={() => setSelectedAuthor(effectiveAuthor === author ? null : author)}
                />
              ))}
            </ScrollView>
          ) : null}

          {hiddenEntryCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowAllNotes(true)}
              className="self-start rounded-xl bg-subtle px-2.5 py-1 active:opacity-70"
            >
              <Text className="text-2xs font-ec-medium text-foreground-secondary">
                {gt(
                  "{count, plural, one {Show {count} earlier note} other {Show {count} earlier notes}}",
                  { count: hiddenEntryCount },
                )}
              </Text>
            </Pressable>
          ) : null}

          {visibleEntries.map((entry) => (
            <ScratchpadEntryCard
              key={`scratchpad-entry:${entry.index}`}
              entry={entry}
              environmentId={environmentId}
              threadId={threadId}
              workspaceCwd={workspaceCwd}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function ReservationConflictNotice(props: {
  readonly conflicts: ReadonlyArray<ReservationConflictSummary>;
}) {
  const gt = useGT();
  const overlappingPaths = useMemo(() => {
    const unique: Array<string> = [];
    for (const conflict of props.conflicts) {
      for (const path of conflict.overlappingPaths) {
        if (!unique.includes(path)) {
          unique.push(path);
        }
      }
    }
    return unique;
  }, [props.conflicts]);

  const ownerLabels = useMemo(() => {
    const unique: Array<string> = [];
    for (const conflict of props.conflicts) {
      const label =
        conflict.reservation.ownerLabel?.trim() || String(conflict.reservation.ownerThreadId);
      if (!unique.includes(label)) {
        unique.push(label);
      }
    }
    return unique;
  }, [props.conflicts]);

  const previewPaths = overlappingPaths.slice(0, 3).join(", ");
  const remainingPaths = Math.max(0, overlappingPaths.length - 3);

  return (
    <View
      testID="mission-control-reservation-conflict"
      className="gap-1.5 rounded-2xl border border-warning-border bg-warning px-3.5 py-3"
    >
      <View className="flex-row items-center gap-2">
        <SymbolView
          name="exclamationmark.triangle"
          size={14}
          tintColorClassName="accent-warning-foreground"
        />
        <Text className="text-xs font-ec-bold text-warning-foreground">
          {gt(
            "{count, plural, one {{count} file reservation conflict} other {{count} file reservation conflicts}}",
            { count: overlappingPaths.length },
          )}
        </Text>
      </View>
      {ownerLabels.length > 0 ? (
        <Text className="text-xs leading-normal text-warning-foreground">
          {gt("Overlapping owners: {owners}", { owners: ownerLabels.join(", ") })}
        </Text>
      ) : null}
      {previewPaths.length > 0 ? (
        <Text numberOfLines={2} className="font-mono text-2xs text-warning-foreground">
          {remainingPaths > 0
            ? gt("{paths} (+{count} more)", {
                paths: previewPaths,
                count: String(remainingPaths),
              })
            : previewPaths}
        </Text>
      ) : null}
    </View>
  );
}

function readinessTone(readiness: ChecklistDagReadiness, gt: ReturnType<typeof useGT>): StatusTone {
  switch (readiness) {
    case "completed":
      return {
        label: gt("Done", { $context: "checklist DAG readiness" }),
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-emerald-600-400",
      };
    case "in_progress":
      return {
        label: gt("In progress", { $context: "checklist DAG readiness" }),
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-sky-600-400",
      };
    case "ready":
      return {
        label: gt("Ready", { $context: "checklist DAG readiness" }),
        pillClassName: "bg-subtle",
        textClassName: "text-primary-text",
      };
    case "blocked":
      return {
        label: gt("Blocked", { $context: "checklist DAG readiness" }),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
  }
}

function receiptStatusTone(
  status: CompletionReceiptSummary["status"],
  gt: ReturnType<typeof useGT>,
): StatusTone {
  switch (status) {
    case "passed":
      return {
        label: gt("Receipt passed"),
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-emerald-600-400",
      };
    case "failed":
      return {
        label: gt("Receipt failed"),
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-rose-600-400",
      };
    case "partial":
      return {
        label: gt("Receipt partial"),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
  }
}

function ChecklistDagRow(props: {
  readonly dagItem: DerivedChecklistDagItem;
  readonly workspaceCwd: string | null;
  readonly isLast: boolean;
  readonly onOpenPinnedTaskDiff: (input: ReviewTaskPinInput) => void;
}) {
  const { dagItem, workspaceCwd, isLast, onOpenPinnedTaskDiff } = props;
  const gt = useGT();
  const { item, readiness, blockingIds, receipt } = dagItem;
  const baseSha = receipt?.baseSha ?? item.baseSha ?? null;
  const scopedFiles = receipt && receipt.files.length > 0 ? receipt.files : (item.files ?? []);
  const canOpenPinnedDiff = baseSha !== null;
  const tone = readinessTone(readiness, gt);
  const receiptTone = receipt ? receiptStatusTone(receipt.status, gt) : null;

  const statusSymbol =
    readiness === "completed"
      ? "checkmark.circle.fill"
      : readiness === "in_progress"
        ? "circle.inset.filled"
        : readiness === "blocked"
          ? "clock"
          : "circle";
  const statusTint =
    readiness === "completed"
      ? "accent-adaptive-emerald-600-400"
      : readiness === "in_progress"
        ? "accent-adaptive-sky-600-400"
        : readiness === "blocked"
          ? "accent-warning-foreground"
          : "accent-icon-muted";

  const handleOpenDiff = () => {
    if (baseSha === null) return;
    onOpenPinnedTaskDiff({
      checklistItemId: item.id,
      taskLabel: item.text,
      baseSha,
      files: scopedFiles,
      root: receipt?.root ?? item.root ?? workspaceCwd,
      verifyCmd: item.verifyCmd ?? null,
      receipt,
    });
  };

  const rowContent = (
    <View
      className={
        isLast
          ? "flex-row items-start gap-2.5 px-3.5 py-3"
          : "flex-row items-start gap-2.5 border-b border-border px-3.5 py-3"
      }
    >
      <View className="pt-0.5">
        <SymbolView name={statusSymbol} size={15} tintColorClassName={statusTint} />
      </View>
      <View className="min-w-0 flex-1 gap-1.5">
        <Text numberOfLines={3} className="text-xs font-ec-medium leading-normal text-foreground">
          {item.text}
        </Text>

        <View className="flex-row flex-wrap items-center gap-1.5">
          <StatusPill
            size="compact"
            label={tone.label}
            pillClassName={tone.pillClassName}
            textClassName={tone.textClassName}
          />
          {item.owner ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs font-ec-medium text-foreground-secondary">
                {item.owner}
              </Text>
            </View>
          ) : null}
          {receiptTone !== null ? (
            <StatusPill
              size="compact"
              label={receiptTone.label}
              pillClassName={receiptTone.pillClassName}
              textClassName={receiptTone.textClassName}
            />
          ) : null}
          {receipt !== null ? (
            <View className="flex-row items-center gap-1">
              <Text className="text-2xs font-ec-bold text-adaptive-emerald-700-300">
                +{formatDiffCount(receipt.additions)}
              </Text>
              <Text className="text-2xs font-ec-bold text-adaptive-rose-700-300">
                -{formatDiffCount(receipt.deletions)}
              </Text>
            </View>
          ) : null}
        </View>

        {blockingIds.length > 0 ? (
          <Text numberOfLines={1} className="text-2xs text-foreground-muted">
            {gt("Waiting on: {ids}", { ids: blockingIds.join(", ") })}
          </Text>
        ) : null}

        {canOpenPinnedDiff ? (
          <View className="flex-row items-center gap-1 pt-0.5">
            <SymbolView name="file.diff" size={12} tintColorClassName="accent-primary" />
            <Text className="text-2xs font-ec-bold text-primary-text">
              <T>Open task diff</T>
            </Text>
          </View>
        ) : null}
      </View>
      {canOpenPinnedDiff ? (
        <View className="pt-1">
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
        </View>
      ) : null}
    </View>
  );

  if (!canOpenPinnedDiff) {
    return rowContent;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Open task diff for {task}", { task: item.text })}
      onPress={handleOpenDiff}
      className="active:bg-subtle"
    >
      {rowContent}
    </Pressable>
  );
}

function UnlinkedReceiptRow(props: {
  readonly receipt: CompletionReceiptSummary;
  readonly workspaceCwd: string | null;
  readonly isLast: boolean;
  readonly onOpenPinnedTaskDiff: (input: ReviewTaskPinInput) => void;
}) {
  const { receipt, workspaceCwd, isLast, onOpenPinnedTaskDiff } = props;
  const gt = useGT();
  const tone = receiptStatusTone(receipt.status, gt);
  const label = receipt.ownerRole?.trim() || receipt.checklistItemId?.trim() || String(receipt.id);
  const canOpenPinnedDiff = receipt.baseSha !== null;

  const handlePress = () => {
    if (receipt.baseSha === null) return;
    onOpenPinnedTaskDiff({
      checklistItemId: receipt.checklistItemId ?? String(receipt.id),
      taskLabel: label,
      baseSha: receipt.baseSha,
      files: receipt.files,
      root: receipt.root || workspaceCwd,
      receipt,
    });
  };

  const body = (
    <View
      className={
        isLast
          ? "flex-row items-center justify-between gap-2 px-3.5 py-2.5"
          : "flex-row items-center justify-between gap-2 border-b border-border px-3.5 py-2.5"
      }
    >
      <View className="min-w-0 flex-1 gap-1">
        <Text numberOfLines={1} className="text-xs font-ec-medium text-foreground">
          {label}
        </Text>
        <View className="flex-row flex-wrap items-center gap-1.5">
          <StatusPill
            size="compact"
            label={tone.label}
            pillClassName={tone.pillClassName}
            textClassName={tone.textClassName}
          />
          <Text className="text-2xs text-foreground-muted">
            {gt("{count, plural, one {{count} file} other {{count} files}}", {
              count: receipt.files.length,
            })}
          </Text>
          <Text className="text-2xs font-ec-bold text-adaptive-emerald-700-300">
            +{formatDiffCount(receipt.additions)}
          </Text>
          <Text className="text-2xs font-ec-bold text-adaptive-rose-700-300">
            -{formatDiffCount(receipt.deletions)}
          </Text>
        </View>
      </View>
      {canOpenPinnedDiff ? (
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
      ) : null}
    </View>
  );

  if (!canOpenPinnedDiff) {
    return body;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Open task diff for {task}", { task: label })}
      onPress={handlePress}
      className="active:bg-subtle"
    >
      {body}
    </Pressable>
  );
}

function ScratchpadEntryCard(props: {
  readonly entry: ParsedScratchpadDisplayEntry;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceCwd: string | null;
}) {
  const { entry, environmentId, threadId, workspaceCwd } = props;
  const noteBody = entry.body.length > 0 ? entry.body : entry.heading === null ? entry.text : "";

  return (
    <View className="gap-2 rounded-2xl border border-border bg-card px-3.5 py-3">
      {entry.author !== null || entry.timestamp !== null ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          {entry.author !== null ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs font-ec-bold text-foreground-secondary">
                {entry.author}
              </Text>
            </View>
          ) : (
            <View />
          )}
          {entry.timestamp !== null ? (
            <Text className="text-2xs tabular-nums text-foreground-muted">{entry.timestamp}</Text>
          ) : null}
        </View>
      ) : null}

      {entry.heading !== null ? (
        <Text numberOfLines={2} className="text-xs font-ec-bold text-foreground">
          {entry.heading}
        </Text>
      ) : null}

      {noteBody.length > 0 ? (
        <Text numberOfLines={6} className="text-xs leading-normal text-foreground-secondary">
          {noteBody}
        </Text>
      ) : null}

      {entry.snapshots.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerClassName="gap-2 pt-1"
        >
          {entry.snapshots.map((snapshot) => (
            <ScratchpadSnapshotThumbnail
              key={
                snapshot.kind === "attachment"
                  ? `attachment:${snapshot.attachmentId}`
                  : snapshot.kind === "workspace-file"
                    ? `workspace-file:${snapshot.path}`
                    : `unsupported-local-path:${snapshot.rawPath}`
              }
              snapshot={snapshot}
              environmentId={environmentId}
              threadId={threadId}
              workspaceCwd={workspaceCwd}
            />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

function ScratchpadSnapshotThumbnail(props: {
  readonly snapshot: ExtractedVisualSnapshot;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceCwd: string | null;
}) {
  const { snapshot, environmentId, threadId, workspaceCwd } = props;
  if (snapshot.kind === "attachment") {
    return (
      <AttachmentSnapshotThumbnail
        environmentId={environmentId}
        attachmentId={snapshot.attachmentId}
        title={snapshot.title}
      />
    );
  }
  if (snapshot.kind === "workspace-file") {
    return (
      <WorkspaceFileSnapshotThumbnail
        environmentId={environmentId}
        threadId={threadId}
        workspaceCwd={workspaceCwd}
        relativePath={snapshot.path}
        title={snapshot.title}
      />
    );
  }
  return <SnapshotPlaceholderCard title={snapshot.title} unsupportedLocalPath />;
}

function AttachmentSnapshotThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly title: string;
}) {
  const resource = useMemo<AssetResource>(
    () => ({
      _tag: "attachment",
      attachmentId: props.attachmentId,
      disposition: "inline",
    }),
    [props.attachmentId],
  );
  const asset = useAssetUrlState(props.environmentId, resource);
  if (asset._tag !== "Success" || !isSafeSingleOriginSnapshotUri(asset.url)) {
    return <SnapshotPlaceholderCard title={props.title} />;
  }
  const source = assetImageSource(props.environmentId, resource, asset.url, asset.fileRevision);
  return <ResolvedSnapshotCard source={source} title={props.title} />;
}

function WorkspaceFileSnapshotThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceCwd: string | null;
  readonly relativePath: string;
  readonly title: string;
}) {
  const asset = useWorkspaceFileAssetUrlState({
    cwd: props.workspaceCwd,
    environmentId: props.environmentId,
    relativePath: props.relativePath,
    threadId: props.threadId,
  });
  if (
    asset._tag !== "Success" ||
    asset.resource === null ||
    !isSafeSingleOriginSnapshotUri(asset.url)
  ) {
    return <SnapshotPlaceholderCard title={props.title} />;
  }
  const source = assetImageSource(
    props.environmentId,
    asset.resource,
    asset.url,
    asset.fileRevision,
  );
  return <ResolvedSnapshotCard source={source} title={props.title} />;
}

function ResolvedSnapshotCard(props: {
  readonly source: ReturnType<typeof assetImageSource>;
  readonly title: string;
}) {
  return (
    <View className="w-28 overflow-hidden rounded-xl border border-border bg-subtle">
      <Image
        accessible
        accessibilityLabel={props.title}
        source={props.source}
        contentFit="cover"
        style={{ width: 112, height: 72 }}
      />
      <View className="px-2 py-1">
        <Text numberOfLines={1} className="text-2xs text-foreground-muted">
          {props.title}
        </Text>
      </View>
    </View>
  );
}

function SnapshotPlaceholderCard(props: {
  readonly title: string;
  readonly unsupportedLocalPath?: boolean;
}) {
  const gt = useGT();
  return (
    <View
      testID={
        props.unsupportedLocalPath
          ? "mission-control-unsupported-local-snapshot"
          : "mission-control-snapshot-placeholder"
      }
      className="w-28 overflow-hidden rounded-xl border border-border bg-subtle"
    >
      <View style={{ width: 112, height: 72 }} className="items-center justify-center gap-1 px-2">
        <SymbolView name="photo" size={16} tintColorClassName="accent-icon-muted" />
        {props.unsupportedLocalPath ? (
          <Text numberOfLines={2} className="text-center text-2xs text-foreground-muted">
            {gt("Local path unavailable")}
          </Text>
        ) : null}
      </View>
      <View className="border-t border-border px-2 py-1">
        <Text numberOfLines={1} className="text-2xs text-foreground-muted">
          {props.title}
        </Text>
      </View>
    </View>
  );
}
