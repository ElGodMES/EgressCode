import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import type { EnvironmentThreadShell } from "@egresscode/client-runtime/state/shell";
import { projectedSubagentsToRuntime } from "@egresscode/client-runtime/state/subagentRuntime";
import type {
  CompletionReceiptSummary,
  EnvironmentId,
  OrchestrationV2Subagent,
  ThreadId,
} from "@egresscode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { useClientSettings } from "../../hooks/useSettings";
import { handlePanelSelectionContextMenu } from "../../lib/selectionAddToChat";
import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadProjection, useQuietThreadShells } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { buildThreadRouteParams } from "../../threadRoutes";
import { SelectionAddToChatOffer } from "../selection/SelectionAddToChatOffer";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { MissionControlChecklistDag } from "./missionControl/MissionControlChecklistDag";
import {
  MissionControlChildRunsStrip,
  type MissionControlChildRun,
  type MissionControlChildRunStatus,
} from "./missionControl/MissionControlChildRunsStrip";
import { MissionControlReservationsBar } from "./missionControl/MissionControlReservationsBar";
import { MissionControlVisualScratchpad } from "./missionControl/MissionControlVisualScratchpad";

function shellRunStatus(shell: EnvironmentThreadShell): MissionControlChildRunStatus {
  const status = shell.runtime?.status ?? shell.latestRun?.status ?? "idle";
  switch (status) {
    case "queued":
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
    case "idle":
      return status;
    default:
      return "idle";
  }
}

function buildMissionControlChildRuns({
  environmentId,
  childShells,
  subagents,
  receipts,
}: {
  readonly environmentId: EnvironmentId;
  readonly childShells: ReadonlyArray<EnvironmentThreadShell>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly receipts: ReadonlyArray<CompletionReceiptSummary>;
}): ReadonlyArray<MissionControlChildRun> {
  const runtimeSubagents = projectedSubagentsToRuntime(subagents);
  const runtimeById = new Map(
    runtimeSubagents
      .filter((runtime) => runtime.parentAgentId === null)
      .map((runtime) => [runtime.id, runtime]),
  );
  const subagentByChildThreadId = new Map<
    ThreadId,
    { readonly runtime: (typeof runtimeSubagents)[number]; readonly raw: OrchestrationV2Subagent }
  >();
  for (const raw of subagents) {
    const runtime = runtimeById.get(raw.id);
    if (raw.childThreadId && runtime && !subagentByChildThreadId.has(raw.childThreadId)) {
      subagentByChildThreadId.set(raw.childThreadId, { runtime, raw });
    }
  }

  const receiptRoleByChildThreadId = new Map<string, string>();
  for (const receipt of receipts) {
    if (
      receipt.childThreadId &&
      receipt.ownerRole &&
      !receiptRoleByChildThreadId.has(receipt.childThreadId)
    ) {
      receiptRoleByChildThreadId.set(receipt.childThreadId, receipt.ownerRole);
    }
  }

  const runs: Array<MissionControlChildRun> = [];
  const seenThreadIds = new Set<string>();

  for (const shell of childShells) {
    seenThreadIds.add(shell.id);
    const matchedSubagent = subagentByChildThreadId.get(shell.id);
    const runtimeTitle = matchedSubagent?.runtime.title;
    const title =
      matchedSubagent?.raw.assignedRole !== undefined
        ? runtimeTitle || shell.title
        : shell.title || runtimeTitle;
    const role = matchedSubagent?.runtime.role ?? receiptRoleByChildThreadId.get(shell.id) ?? null;
    const status = shellRunStatus(shell);
    const startedAt =
      shell.runtime?.activityStartedAt ??
      shell.latestRun?.startedAt ??
      matchedSubagent?.runtime.startedAt ??
      shell.createdAt;
    const completedAt =
      shell.latestRun?.completedAt ?? matchedSubagent?.runtime.completedAt ?? null;
    runs.push({
      id: shell.id,
      environmentId: shell.environmentId,
      threadId: shell.id,
      subagentId: matchedSubagent?.raw.id ?? null,
      title: title || shell.id,
      role,
      status,
      startedAt,
      completedAt,
    });
  }

  for (const [childThreadId, { raw, runtime }] of subagentByChildThreadId) {
    if (seenThreadIds.has(childThreadId)) continue;
    runs.push({
      id: raw.id,
      environmentId,
      threadId: childThreadId,
      subagentId: raw.id,
      title: runtime.title || childThreadId,
      role: runtime.role ?? receiptRoleByChildThreadId.get(childThreadId) ?? null,
      status: runtime.status,
      startedAt: runtime.startedAt,
      completedAt: runtime.completedAt,
    });
  }

  return runs;
}

function ThreadDetailsScratchpadPanelContent({
  environmentId,
  threadId,
  refreshRevision,
  childShells,
  composerDraftTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly refreshRevision: string;
  readonly childShells: ReadonlyArray<EnvironmentThreadShell>;
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const panelRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const query = useEnvironmentQuery(
    orchestrationEnvironment.threadScratchpad({ environmentId, input: { threadId } }),
  );
  const olderNotesQuery = useEnvironmentQuery(
    cursor === null
      ? null
      : orchestrationEnvironment.threadScratchpad({ environmentId, input: { threadId, cursor } }),
  );
  const refreshQuery = query.refresh;
  const lastRefreshRevisionRef = useRef<string | null>(null);
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- refetch scratchpad on thread mount or workspace/child-run revision change
  useEffect(() => {
    if (lastRefreshRevisionRef.current === refreshRevision) return;
    lastRefreshRevisionRef.current = refreshRevision;
    void refreshQuery();
  }, [refreshQuery, refreshRevision]);

  if (query.isPending) {
    return (
      <ThreadDetailsSection
        headingId="thread-details-scratchpad-heading"
        title={gt("Checklist & Scratchpad")}
        showHeading={false}
      >
        <p className="px-2.5 py-1 text-xs text-muted-foreground">
          <T>Loading checklist…</T>
        </p>
      </ThreadDetailsSection>
    );
  }

  if (query.error) {
    return (
      <ThreadDetailsSection
        headingId="thread-details-scratchpad-heading"
        title={gt("Checklist & Scratchpad")}
        showHeading={false}
      >
        <p className="px-2.5 py-1 text-xs text-destructive break-words">{query.error}</p>
      </ThreadDetailsSection>
    );
  }

  const scratchpad = query.data;
  if (scratchpad === null) return null;

  const checklist = scratchpad.checklist;
  const reservations = scratchpad.reservations ?? [];
  const receipts = scratchpad.receipts ?? [];
  const notesPage = cursor === null ? scratchpad : olderNotesQuery.data;
  const notes = notesPage?.notes.trim() ?? "";
  const childRuns = buildMissionControlChildRuns({
    environmentId,
    childShells,
    subagents: projection?.subagents ?? [],
    receipts,
  });
  const hasActiveReservations = reservations.some((reservation) => reservation.releasedAt === null);
  const isEmpty =
    !scratchpad.exists &&
    checklist.length === 0 &&
    notes.length === 0 &&
    childRuns.length === 0 &&
    !hasActiveReservations;

  const checklistSource = checklist.map((item) => item.text).join("\n");

  const openFile = (filePath: string) => {
    useRightPanelStore.getState().openFile(threadRef, filePath);
  };

  const openThread = (targetThreadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, targetThreadId)),
    });
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-scratchpad-heading"
      title={gt("Checklist & Scratchpad")}
      showHeading={false}
    >
      <div
        ref={panelRef}
        className="min-w-0 max-w-full space-y-2.5 py-1"
        onContextMenu={(event) => {
          const inNotes =
            event.target instanceof Element &&
            event.target.closest("[data-thread-scratchpad-notes]");
          const kind = inNotes ? ("scratchpad" as const) : ("checklist" as const);
          handlePanelSelectionContextMenu({
            ...event,
            composerDraftTarget,
            surface: { kind, threadId },
            sourceText: kind === "scratchpad" ? notes : checklistSource,
          });
        }}
      >
        <SelectionAddToChatOffer
          rootRef={panelRef}
          composerDraftTarget={composerDraftTarget}
          surface={{ kind: "checklist", threadId }}
          getSourceText={() => checklistSource}
        />

        {isEmpty ? (
          <p className="px-2.5 text-xs text-muted-foreground">
            <T>No checklist or notes for this thread.</T>
          </p>
        ) : null}

        <MissionControlChildRunsStrip
          environmentId={environmentId}
          parentThreadId={threadId}
          runs={childRuns}
          onOpenThread={openThread}
        />

        <MissionControlReservationsBar
          environmentId={environmentId}
          threadId={threadId}
          reservations={reservations}
          onOpenFile={openFile}
        />

        <MissionControlChecklistDag
          environmentId={environmentId}
          threadId={threadId}
          checklist={checklist}
          receipts={receipts}
          timestampFormat={timestampFormat}
          onOpenFile={openFile}
          onOpenThread={openThread}
        />

        <MissionControlVisualScratchpad
          environmentId={environmentId}
          threadId={threadId}
          notesPage={notesPage}
          cursor={cursor}
          isOlderPending={olderNotesQuery.isPending}
          olderError={olderNotesQuery.error}
          timestampFormat={timestampFormat}
          onLoadOlder={setCursor}
          onShowLatest={() => setCursor(null)}
        />
      </div>
    </ThreadDetailsSection>
  );
}

export function ThreadDetailsScratchpadPanel({
  environmentId,
  threadId,
  workspaceMutationId,
  composerDraftTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceMutationId: string | null;
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  const shells = useQuietThreadShells();
  const childShells = shells.filter((shell) => {
    if (shell.lineage.sideChat === true) return false;
    const delegatedHere =
      shell.delegatedFrom?.threadId === threadId &&
      shell.delegatedFrom.environmentId === environmentId;
    const childHere =
      shell.environmentId === environmentId &&
      shell.lineage.parentThreadId === threadId &&
      shell.lineage.relationshipToParent === "subagent";
    return delegatedHere || childHere;
  });
  const childSignature = childShells
    .map((shell) => `${shell.id}:${String(shell.updatedAt)}`)
    .join("|");

  const refreshRevision = `${environmentId}:${threadId}:${workspaceMutationId ?? ""}:${childSignature}`;

  return (
    <ThreadDetailsScratchpadPanelContent
      key={`${environmentId}:${threadId}`}
      environmentId={environmentId}
      threadId={threadId}
      refreshRevision={refreshRevision}
      childShells={childShells}
      composerDraftTarget={composerDraftTarget}
    />
  );
}
