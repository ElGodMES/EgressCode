import { orchestrationEnvironment } from "~/state/orchestration";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  buildChecklistHierarchyTree,
  checkoutVerificationStatus,
  deriveAdaptiveDecisionViewModel,
  deriveChecklistDagState,
  deriveExecutionModeTransitionViewModels,
  deriveExecutionTelemetryViewModel,
  flattenVisibleChecklistTree,
  summarizeVerificationEvidence,
  type AdaptiveDecisionViewModel,
  type ChecklistDagExecutionStatus,
  type DerivedChecklistDagItem,
  type DerivedChecklistTreeNode,
  type ExecutionModeTransitionInput,
  type ExecutionModeTransitionViewModel,
  type ExecutionTelemetryViewModel,
} from "@egresscode/client-runtime/mission-control";
import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import { derivePhysicalProjectKeyFromPath } from "@egresscode/client-runtime/state/project-grouping";
import { Link } from "@tanstack/react-router";
import type {
  AdaptiveExecutionDecision,
  ChecklistCapRequest,
  CompletionReceiptSummary,
  EnvironmentId,
  ExecutionModeTransitionDirection,
  ExecutionTelemetrySnapshot,
  OrchestrationV2FileReservationMode,
  OrchestrationV2ThreadScratchpad,
  OrchestrationV2ThreadScratchpadItem,
  ReservationConflictMode,
  ResolvedExecutionMode,
  ScopedThreadRef,
  ThreadId,
  TimestampFormat,
  VerificationEvidenceKind,
} from "@egresscode/contracts";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleDotIcon,
  CircleIcon,
  CopyIcon,
  FileCodeIcon,
  FolderIcon,
  ListCollapseIcon,
  ReceiptTextIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XCircleIcon,
} from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";

import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useUiStateStore } from "~/uiStateStore";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { simMemoryEnvironment } from "~/state/simMemory";
import { resolveMemoryProjectScope } from "../../CommandPalette.logic";
import {
  buildMemoryLedgerRecordSearch,
  resolveDistilledLessonRecord,
} from "../../settings/simMemory/simMemoryLedger.logic";
import { useSettingsProjectGroups } from "../../settings/useSettingsProjectGroups";
import { CompletionReceiptDrawer } from "../../diffs/CompletionReceiptDrawer";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { MiddleTruncate } from "../../ui/middle-truncate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

function ChecklistCapDecision({
  request,
  itemText,
  environmentId,
  threadId,
}: {
  readonly request: ChecklistCapRequest;
  readonly itemText: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const command = orchestrationEnvironment.decideChecklistCapExtension;
  const canDecide = useAtomValue(command.permissionAtom(environmentId));
  const decide = useAtomCommand(command);
  const refresh = useAtomRefresh(
    orchestrationEnvironment.threadScratchpad({ environmentId, input: { threadId } }),
  );
  const [busy, setBusy] = useState(false);
  const [decisionFailed, setDecisionFailed] = useState(false);
  async function submit(decision: "approve" | "decline") {
    setBusy(true);
    setDecisionFailed(false);
    try {
      const result = await decide({
        environmentId,
        input: {
          threadId: request.threadId,
          checklistItemId: request.checklistItemId,
          requestId: request.requestId,
          decision,
        },
      });
      setDecisionFailed(result._tag === "Failure");
    } finally {
      if (request.threadId !== threadId) refresh();
      setBusy(false);
    }
  }
  const amounts = gt("Additional reviews: {reviews}. Additional fixes: {fixes}.", {
    reviews: String(request.grant.reviewIncrement),
    fixes: String(request.grant.fixIncrement),
  });
  const status =
    request.status === "pending"
      ? gt("Awaiting approval")
      : request.status === "declined"
        ? gt("Declined")
        : request.status === "stale"
          ? gt("Expired")
          : request.continuationPending
            ? gt("Approved, waiting to resume")
            : gt("Approved");
  return (
    <div className="space-y-1 rounded-md border p-2 text-xs wrap-anywhere">
      <p className="font-medium">
        {itemText} ({request.checklistItemId}) · {status}
      </p>
      <p>{amounts}</p>
      {request.allowance?.fixes && (
        <p>
          {gt("Fixes at request: {used}/{limit} used. Proposed limit: {proposed}.", {
            used: String(request.allowance.fixes.used),
            limit: String(request.allowance.fixes.limit),
            proposed: String(request.allowance.fixes.proposedLimit),
          })}
        </p>
      )}
      {request.allowance?.extensions && (
        <p>
          {gt("Extensions at request: {used}/{limit} used. Proposed limit: {proposed}.", {
            used: String(request.allowance.extensions.used),
            limit: String(request.allowance.extensions.limit),
            proposed: String(request.allowance.extensions.proposedLimit),
          })}
        </p>
      )}
      {request.allowance?.reviews && (
        <p>
          {gt("Reviews at request: {used}/{limit} used. Proposed limit: {proposed}.", {
            used: String(request.allowance.reviews.used),
            limit: String(request.allowance.reviews.limit),
            proposed: String(request.allowance.reviews.proposedLimit),
          })}
        </p>
      )}
      <p>{request.grant.reason}</p>
      {decisionFailed && (request.status === "pending" || request.continuationPending) && (
        <p role="alert">
          {request.continuationPending
            ? gt("Could not queue the lead continuation.")
            : gt("Failed to submit approval decision.")}
        </p>
      )}
      {request.continuationPending && canDecide && (
        <Button size="xs" disabled={busy} onClick={() => void submit("approve")}>
          {gt("Retry continuation")}
        </Button>
      )}
      {request.status === "pending" && canDecide ? (
        <div className="flex gap-2">
          <Button size="xs" disabled={busy} onClick={() => void submit("approve")}>
            {gt("Approve")}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void submit("decline")}
          >
            {gt("Decline")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export interface MissionControlChecklistDagProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly checklist: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>;
  readonly receipts: ReadonlyArray<CompletionReceiptSummary>;
  readonly adaptiveDecision?: AdaptiveExecutionDecision | null | undefined;
  readonly modeTransitions?: ReadonlyArray<ExecutionModeTransitionInput> | null | undefined;
  readonly telemetry?: ExecutionTelemetrySnapshot | null | undefined;
  readonly reservationConflictMode?:
    | ReservationConflictMode
    | OrchestrationV2FileReservationMode
    | undefined;
  readonly scratchpad?:
    | Pick<OrchestrationV2ThreadScratchpad, "adaptiveDecision" | "modeTransitions" | "telemetry">
    | null
    | undefined;
  readonly defaultStrategyExpanded?: boolean;
  readonly defaultChecklistExpanded?: boolean;
  readonly defaultCompact?: boolean;
  readonly timestampFormat?: TimestampFormat;
  readonly onOpenFile?: (filePath: string) => void;
  readonly onOpenThread?: (childThreadId: ThreadId) => void;
}

function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

function executionModeBadgeVariant(
  mode: ResolvedExecutionMode,
): "secondary" | "info" | "default" | "warning" {
  switch (mode) {
    case "native":
      return "secondary";
    case "augmented":
      return "info";
    case "team":
      return "default";
    case "hybrid":
      return "warning";
  }
}

function transitionDirectionVariant(
  direction: ExecutionModeTransitionDirection,
): "warning" | "success" | "info" {
  switch (direction) {
    case "escalate":
      return "warning";
    case "deescalate":
      return "success";
    case "reconfigure":
      return "info";
  }
}

function ExecutionModeStrategyCard({
  decisionVm,
  transitionVms,
  defaultExpanded = false,
}: {
  readonly decisionVm: AdaptiveDecisionViewModel | null;
  readonly transitionVms: ReadonlyArray<ExecutionModeTransitionViewModel>;
  readonly defaultExpanded?: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (decisionVm === null && transitionVms.length === 0) return null;

  const latestTransition = transitionVms[transitionVms.length - 1] ?? null;
  const activeModeBadge = decisionVm
    ? { mode: decisionVm.resolvedMode, label: decisionVm.badgeLabel }
    : latestTransition
      ? {
          mode: latestTransition.toMode,
          label: `${latestTransition.toModeCode}: ${latestTransition.toModeLabel}`,
        }
      : null;

  return (
    <div
      data-slot="mission-control-execution-mode"
      className="min-w-0 max-w-full space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-1.5"
    >
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {activeModeBadge !== null ? (
              <Badge
                size="sm"
                variant={executionModeBadgeVariant(activeModeBadge.mode)}
                data-slot="execution-mode-badge"
                data-execution-mode={activeModeBadge.mode}
              >
                {activeModeBadge.label}
              </Badge>
            ) : null}
            {decisionVm !== null ? (
              <Badge
                size="sm"
                variant="outline"
                data-slot="usage-saver-badge"
                data-usage-saver={decisionVm.usageSaverMode}
              >
                {decisionVm.usageSaverLabel}
              </Badge>
            ) : null}
          </div>

          <CollapsibleTrigger
            aria-label={gt("Toggle strategy details")}
            className="inline-flex shrink-0 items-center gap-1 rounded-sm px-1 py-0.5 text-2xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span>
              {transitionVms.length > 0
                ? gt("Strategy ({count})", { count: String(transitionVms.length) })
                : gt("Strategy")}
            </span>
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                "size-3 shrink-0 transition-transform motion-reduce:transition-none",
                !expanded && "-rotate-90",
              )}
            />
          </CollapsibleTrigger>
        </div>

        {!expanded && latestTransition !== null ? (
          <div className="mt-1 flex min-w-0 max-w-full flex-wrap items-center gap-1">
            <Badge
              size="sm"
              variant={transitionDirectionVariant(latestTransition.direction)}
              data-slot="mode-transition-pill"
            >
              {latestTransition.headline}
            </Badge>
          </div>
        ) : null}

        <CollapsiblePanel>
          <div
            data-slot="mission-control-strategy-details"
            className="mt-1.5 min-w-0 max-w-full space-y-1.5 border-t border-border/50 pt-1.5 text-2xs"
          >
            {decisionVm !== null ? (
              <div className="min-w-0 space-y-1">
                <p
                  data-slot="strategy-rationale"
                  className="min-w-0 break-words [overflow-wrap:anywhere] text-muted-foreground"
                >
                  {decisionVm.rationaleSummary}
                </p>

                {decisionVm.activatedCapabilities.length > 0 ? (
                  <div className="flex min-w-0 flex-wrap items-center gap-1">
                    <span className="font-medium text-muted-foreground">{gt("Capabilities:")}</span>
                    {decisionVm.activatedCapabilities.map((cap) => (
                      <Badge key={cap.id} size="sm" variant="info">
                        {cap.label}
                      </Badge>
                    ))}
                  </div>
                ) : null}

                {decisionVm.recommendedRoles.length > 0 || decisionVm.releasedRoles.length > 0 ? (
                  <div className="flex min-w-0 flex-wrap items-center gap-1">
                    <span className="font-medium text-muted-foreground">{gt("Roles:")}</span>
                    {decisionVm.recommendedRoles.map((role) => (
                      <Badge key={`rec-${role.id}`} size="sm" variant="secondary">
                        +{role.label}
                      </Badge>
                    ))}
                    {decisionVm.releasedRoles.map((role) => (
                      <Badge key={`rel-${role.id}`} size="sm" variant="outline">
                        -{role.label}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {transitionVms.length > 0 ? (
              <div
                data-slot="mission-control-mode-transitions"
                className="min-w-0 max-w-full space-y-1"
              >
                <div className="font-medium text-muted-foreground">{gt("Mode transitions")}</div>
                <ul className="min-w-0 max-w-full space-y-1">
                  {transitionVms.map((transition) => (
                    <li
                      key={`${transition.transitionedAt}:${transition.fromMode}:${transition.toMode}:${transition.direction}:${transition.turnId ?? ""}`}
                      data-slot="mode-transition-entry"
                      className="min-w-0 max-w-full space-y-1 rounded border border-border/50 bg-background/50 p-1.5"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <Badge
                          size="sm"
                          variant={transitionDirectionVariant(transition.direction)}
                          data-slot="mode-transition-pill"
                        >
                          {transition.headline}
                        </Badge>
                      </div>
                      <p className="min-w-0 break-words [overflow-wrap:anywhere] text-muted-foreground">
                        {transition.rationaleSummary}
                      </p>
                      {transition.activatedCapabilities.length > 0 ||
                      transition.deactivatedCapabilities.length > 0 ||
                      transition.introducedRoles.length > 0 ||
                      transition.releasedRoles.length > 0 ? (
                        <div className="flex min-w-0 flex-wrap items-center gap-1">
                          {transition.activatedCapabilities.map((cap) => (
                            <Badge key={`act-${cap.id}`} size="sm" variant="info">
                              +{cap.label}
                            </Badge>
                          ))}
                          {transition.deactivatedCapabilities.map((cap) => (
                            <Badge key={`deact-${cap.id}`} size="sm" variant="outline">
                              -{cap.label}
                            </Badge>
                          ))}
                          {transition.introducedRoles.map((role) => (
                            <Badge key={`intro-${role.id}`} size="sm" variant="secondary">
                              +{role.label}
                            </Badge>
                          ))}
                          {transition.releasedRoles.map((role) => (
                            <Badge key={`rel-${role.id}`} size="sm" variant="outline">
                              -{role.label}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

function ExecutionTelemetryStrip({
  telemetryVm,
}: {
  readonly telemetryVm: ExecutionTelemetryViewModel;
}) {
  const gt = useGT();
  if (!telemetryVm.hasActivity) return null;

  return (
    <div
      data-slot="mission-control-telemetry"
      className="min-w-0 max-w-full space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-1.5 text-2xs"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 font-medium text-foreground/90">
        <span className="flex min-w-0 items-center gap-1">
          <ActivityIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{gt("Execution telemetry")}</span>
        </span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {telemetryVm.formattedCostUsd} · {telemetryVm.formattedDuration}
        </span>
      </div>

      {telemetryVm.attributedTokens > 0 ? (
        <div className="min-w-0 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 tabular-nums text-muted-foreground">
            <span>
              {gt("Direct {tokens} ({percent}%)", {
                tokens: formatCompactCount(telemetryVm.directTokens),
                percent: String(telemetryVm.directPercent),
              })}
            </span>
            <span>
              {gt("Overhead {tokens} ({percent}%)", {
                tokens: formatCompactCount(telemetryVm.coordinationOverheadTokens),
                percent: String(telemetryVm.overheadPercent),
              })}
            </span>
          </div>
          <div
            aria-hidden="true"
            className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full bg-primary" style={{ width: `${telemetryVm.directPercent}%` }} />
            <div
              className="h-full bg-warning"
              style={{ width: `${telemetryVm.overheadPercent}%` }}
            />
          </div>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {telemetryVm.deduplicatedReadsSaved > 0 || telemetryVm.totalTrackedFileReads > 0 ? (
          <Badge size="sm" variant="outline">
            <span className="tabular-nums">
              {gt("Reads saved: {count}", {
                count: String(telemetryVm.deduplicatedReadsSaved),
              })}
            </span>
          </Badge>
        ) : null}
        {telemetryVm.mcpToolCallCount > 0 ? (
          <Badge size="sm" variant="outline">
            <span className="tabular-nums">
              {gt("MCP calls: {count}", { count: String(telemetryVm.mcpToolCallCount) })}
            </span>
          </Badge>
        ) : null}
        {telemetryVm.verificationTotalCount > 0 ? (
          <Badge size="sm" variant={telemetryVm.verificationFailCount > 0 ? "error" : "success"}>
            <span className="tabular-nums">
              {gt("Verify: {passed} pass · {failed} fail", {
                passed: String(telemetryVm.verificationPassCount),
                failed: String(telemetryVm.verificationFailCount),
              })}
            </span>
          </Badge>
        ) : null}
      </div>
    </div>
  );
}

function CopyableBaseShaChip({ baseSha }: { readonly baseSha: string }) {
  const gt = useGT();
  const shortSha = baseSha.slice(0, 7);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("base SHA"),
  });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="outline"
            size="micro"
            aria-label={gt("Copy base SHA {sha}", { sha: shortSha })}
            onClick={() => copyToClipboard(baseSha, undefined)}
          />
        }
      >
        <span className="font-mono">{shortSha}</span>
        {isCopied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      </TooltipTrigger>
      <TooltipPopup side="top">
        {isCopied ? gt("Copied base SHA") : gt("Base SHA {sha}", { sha: baseSha })}
      </TooltipPopup>
    </Tooltip>
  );
}

function DistilledMemoryLink({
  threadRef,
  distilledLessonId,
  root,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly distilledLessonId: string;
  readonly root: string | undefined;
}) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const thread = useThreadShell(threadRef);
  const groups = useSettingsProjectGroups();
  const scope = thread ? resolveMemoryProjectScope(groups, environmentId, thread.projectId) : null;
  const canRead = useAtomValue(simMemoryEnvironment.list.permissionAtom(environmentId));
  // A different task root may refer to another project. A bare lesson ID cannot disambiguate it.
  const matchesRoot =
    root === undefined ||
    derivePhysicalProjectKeyFromPath(environmentId, root) === scope?.checkout ||
    (thread?.worktreePath != null &&
      derivePhysicalProjectKeyFromPath(environmentId, root) ===
        derivePhysicalProjectKeyFromPath(environmentId, thread.worktreePath));
  const projectId = canRead && matchesRoot && scope?.checkout ? thread?.projectId : undefined;
  const query = useEnvironmentQuery(
    projectId === undefined
      ? null
      : simMemoryEnvironment.list({ environmentId, input: { projectIds: [projectId] } }),
  );
  const resolution =
    projectId !== undefined && query.isSuccess && query.data
      ? resolveDistilledLessonRecord(
          query.data.records.map((record) => ({ environmentId, record })),
          { environmentId, distilledLessonId, projectId, authorizedProjectIds: [projectId] },
        )
      : null;
  if (scope === null || resolution?.kind !== "resolved") {
    return <code className="font-mono">{distilledLessonId}</code>;
  }

  return (
    <Button
      size="micro"
      variant="ghost-muted"
      render={
        <Link to="/settings/memory" search={buildMemoryLedgerRecordSearch(resolution.key, scope)} />
      }
    >
      {gt("View in Memory")}
    </Button>
  );
}

function ChecklistDagItemRow({
  treeNode,
  threadRef,
  isHighlighted,
  isExpanded,
  registerRow,
  onToggleCollapse,
  onToggleItemExpanded,
  onJumpToDependency,
  onOpenFile,
  onVerifyDiff,
  onOpenReceipt,
}: {
  readonly treeNode: DerivedChecklistTreeNode;
  readonly threadRef: ScopedThreadRef;
  readonly isHighlighted: boolean;
  readonly isExpanded: boolean;
  readonly registerRow: (id: string, node: HTMLLIElement | null) => void;
  readonly onToggleCollapse: (id: string) => void;
  readonly onToggleItemExpanded: (id: string) => void;
  readonly onJumpToDependency: (dependencyId: string) => void;
  readonly onOpenFile: (filePath: string) => void;
  readonly onVerifyDiff: (dagItem: DerivedChecklistDagItem) => void;
  readonly onOpenReceipt: (dagItem: DerivedChecklistDagItem) => void;
}) {
  const gt = useGT();
  const [filesExpanded, setFilesExpanded] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [breakerExpanded, setBreakerExpanded] = useState(false);
  const { dagItem, depth, isCollapsed, hasChildren, rollup } = treeNode;
  const {
    item,
    executionStatus,
    blockingIds,
    receipt,
    blockedReason,
    failureReason,
    verificationRetryCount,
    consecutiveSameRootErrorCount,
    circuitBreakerTripped,
    circuitBreakerSummary,
    lessonDistillationStatus,
    distilledLessonId,
    verificationSummary,
    verificationScopes,
  } = dagItem;
  const blockingSet = new Set(blockingIds);
  const files = item.files ?? [];
  const dependsOn = item.dependsOn ?? [];
  const hasCriteria = Boolean(item.verifyCmd || item.acceptanceCriteria);
  const detailLessonId = lessonDistillationStatus === "distilled" ? distilledLessonId : null;
  const hasDetails = hasCriteria || detailLessonId !== null;
  const pinnableBaseSha = receipt?.baseSha ?? item.baseSha ?? null;
  const visualDepth = Math.min(depth, 3);
  const normalizedBreakerSummary = circuitBreakerSummary?.trim() || null;
  const distinctBlockedReason =
    blockedReason !== null &&
    (!circuitBreakerTripped ||
      normalizedBreakerSummary === null ||
      blockedReason.trim() !== normalizedBreakerSummary)
      ? blockedReason
      : null;
  const breakerSummaryLines = normalizedBreakerSummary
    ? normalizedBreakerSummary.split(/\r?\n/u)
    : [];
  const hasOverflowBreakerLines = breakerSummaryLines.length > 3;
  const visibleBreakerSummary =
    normalizedBreakerSummary !== null
      ? hasOverflowBreakerLines && !breakerExpanded
        ? breakerSummaryLines.slice(0, 3).join("\n")
        : normalizedBreakerSummary
      : null;
  const { child, candidate, checkout, other } = verificationScopes;
  const otherSummary = summarizeVerificationEvidence(other);
  const showVerificationBadge =
    otherSummary.totalCount > 0 ||
    (child.summary.totalCount === 0 &&
      candidate === null &&
      checkout === null &&
      (executionStatus === "completed" || executionStatus === "failed"));
  const childStatus = child.summary.status;
  const checkoutStatus = checkout === null ? null : checkoutVerificationStatus(checkout);
  const scopeVariant = (status: string) =>
    status === "passed" || status === "verified"
      ? "success"
      : status === "failed"
        ? "error"
        : "outline";
  const showLessonBadge =
    lessonDistillationStatus === "required" || lessonDistillationStatus === "distilled";
  const shortLessonId = distilledLessonId ? distilledLessonId.trim().slice(0, 8) || null : null;
  const showVerificationRow =
    showVerificationBadge ||
    child.summary.totalCount > 0 ||
    candidate !== null ||
    checkout !== null ||
    verificationRetryCount > 0 ||
    showLessonBadge;

  const statusLabel = (value: ChecklistDagExecutionStatus): string => {
    switch (value) {
      case "ready":
        return gt("Ready");
      case "blocked":
        return gt("Blocked");
      case "in_progress":
        return gt("In progress");
      case "completed":
        return gt("Completed");
      case "failed":
        return gt("Failed");
    }
  };

  const statusVariant = (
    value: ChecklistDagExecutionStatus,
  ): "info" | "warning" | "secondary" | "success" | "error" => {
    switch (value) {
      case "ready":
        return "info";
      case "blocked":
        return "warning";
      case "in_progress":
        return "secondary";
      case "completed":
        return "success";
      case "failed":
        return "error";
    }
  };

  const evidenceKindLabel = (kind: VerificationEvidenceKind): string => {
    switch (kind) {
      case "test":
        return gt("Test");
      case "typecheck":
        return gt("Typecheck");
      case "lint":
        return gt("Lint");
      case "build":
        return gt("Build");
      case "diff_verified":
        return gt("Diff");
      case "acceptance_criteria":
        return gt("Criteria");
      case "independent_review":
        return gt("Review");
      case "completion_receipt":
        return gt("Receipt");
    }
  };

  const receiptStatusLabel = (status: CompletionReceiptSummary["status"]): string => {
    switch (status) {
      case "passed":
        return gt("Passed");
      case "failed":
        return gt("Failed");
      case "partial":
        return gt("Partial");
    }
  };

  const receiptVariant = (
    status: CompletionReceiptSummary["status"],
  ): "success" | "error" | "warning" => {
    switch (status) {
      case "passed":
        return "success";
      case "failed":
        return "error";
      case "partial":
        return "warning";
    }
  };

  const currentStatusLabel = statusLabel(executionStatus);

  return (
    <li
      ref={(node) => registerRow(item.id, node)}
      data-slot="checklist-dag-item"
      data-checklist-item-id={item.id}
      data-depth={String(depth)}
      data-parent-id={dagItem.parentId ?? undefined}
      data-execution-status={executionStatus}
      data-circuit-breaker={circuitBreakerTripped ? "tripped" : undefined}
      data-lesson-distillation={
        lessonDistillationStatus !== "not_required" ? lessonDistillationStatus : undefined
      }
      data-highlighted={isHighlighted ? "true" : undefined}
      data-item-expanded={isExpanded ? "true" : "false"}
      className={cn(
        "min-w-0 max-w-full rounded-md border border-transparent px-1.5 transition-colors motion-reduce:transition-none",
        isExpanded ? "py-1" : "py-0.5",
        visualDepth === 1 && "ml-3 border-l border-l-border/60 pl-2",
        visualDepth === 2 && "ml-6 border-l border-l-border/60 pl-2",
        visualDepth >= 3 && "ml-9 border-l border-l-border/60 pl-2",
        isHighlighted && "border-primary/50 bg-primary/8 ring-1 ring-inset ring-primary/40",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 gap-1.5 text-xs leading-snug",
          isExpanded ? "items-start" : "items-center",
        )}
      >
        {circuitBreakerTripped ? (
          <ShieldAlertIcon
            className={cn("size-3.5 shrink-0 text-destructive", isExpanded && "mt-0.5")}
            aria-hidden="true"
          />
        ) : executionStatus === "completed" ? (
          <CheckCircle2Icon
            className={cn("size-3.5 shrink-0 text-success", isExpanded && "mt-0.5")}
            aria-hidden="true"
          />
        ) : executionStatus === "failed" ? (
          <XCircleIcon
            className={cn("size-3.5 shrink-0 text-destructive", isExpanded && "mt-0.5")}
            aria-hidden="true"
          />
        ) : executionStatus === "blocked" ? (
          <AlertTriangleIcon
            className={cn("size-3.5 shrink-0 text-warning", isExpanded && "mt-0.5")}
            aria-hidden="true"
          />
        ) : executionStatus === "in_progress" ? (
          <CircleDotIcon
            className={cn("size-3.5 shrink-0 text-warning", isExpanded && "mt-0.5")}
            aria-hidden="true"
          />
        ) : (
          <CircleIcon
            className={cn("size-3.5 shrink-0 text-muted-foreground/70", isExpanded && "mt-0.5")}
            aria-hidden="true"
          />
        )}
        {!isExpanded ? (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {hasChildren ? (
              <Button
                variant="ghost-muted"
                size="micro"
                aria-expanded={!isCollapsed}
                aria-label={
                  isCollapsed
                    ? gt("Expand subtasks for {task}", { task: item.text })
                    : gt("Collapse subtasks for {task}", { task: item.text })
                }
                onClick={() => onToggleCollapse(item.id)}
              >
                <ChevronDownIcon
                  aria-hidden="true"
                  className={cn(
                    "transition-transform motion-reduce:transition-none",
                    isCollapsed && "-rotate-90",
                  )}
                />
                <span className="tabular-nums">
                  {rollup.completed}/{rollup.total}
                </span>
              </Button>
            ) : null}
            <button
              type="button"
              aria-expanded={false}
              onClick={() => onToggleItemExpanded(item.id)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left text-xs leading-snug hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  executionStatus === "completed" && "text-foreground/80",
                  executionStatus === "in_progress" && "font-medium text-foreground",
                  executionStatus === "failed" && "text-destructive-foreground",
                )}
              >
                <span className="sr-only">{currentStatusLabel}: </span>
                {item.text}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {circuitBreakerTripped || verificationSummary.status === "failed" ? (
                  <ShieldAlertIcon className="size-3 text-destructive" aria-hidden="true" />
                ) : verificationSummary.status === "verified" ? (
                  <ShieldCheckIcon className="size-3 text-success" aria-hidden="true" />
                ) : null}
                {hasChildren && (rollup.failed > 0 || rollup.blocked > 0) ? (
                  <AlertTriangleIcon
                    className={cn(
                      "size-3",
                      rollup.failed > 0 ? "text-destructive" : "text-warning",
                    )}
                    aria-hidden="true"
                  />
                ) : null}
                <ChevronDownIcon
                  aria-hidden="true"
                  className="size-3 shrink-0 -rotate-90 text-muted-foreground/70"
                />
              </span>
            </button>
          </div>
        ) : (
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {hasChildren ? (
                <Button
                  variant="ghost-muted"
                  size="micro"
                  aria-expanded={!isCollapsed}
                  aria-label={
                    isCollapsed
                      ? gt("Expand subtasks for {task}", { task: item.text })
                      : gt("Collapse subtasks for {task}", { task: item.text })
                  }
                  onClick={() => onToggleCollapse(item.id)}
                >
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={cn(
                      "transition-transform motion-reduce:transition-none",
                      isCollapsed && "-rotate-90",
                    )}
                  />
                  <span className="tabular-nums">
                    {rollup.completed}/{rollup.total}
                  </span>
                </Button>
              ) : null}
              <Badge size="sm" variant={statusVariant(executionStatus)}>
                {currentStatusLabel}
              </Badge>
              {circuitBreakerTripped ? (
                <Badge size="sm" variant="error" data-slot="checklist-circuit-breaker-badge">
                  <ShieldAlertIcon aria-hidden="true" />
                  <span>{gt("Stopped")}</span>
                  <code className="font-mono">
                    {consecutiveSameRootErrorCount > 0
                      ? `circuit_breaker(${consecutiveSameRootErrorCount}×)`
                      : "circuit_breaker"}
                  </code>
                </Badge>
              ) : null}
              {item.owner ? (
                <Badge size="sm" variant="secondary">
                  {item.owner}
                </Badge>
              ) : null}
              {hasChildren && (rollup.blocked > 0 || rollup.failed > 0) ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Badge
                        size="sm"
                        variant={rollup.failed > 0 ? "error" : "warning"}
                        data-slot="checklist-child-rollup"
                      />
                    }
                  >
                    <span className="tabular-nums">
                      {rollup.failed > 0
                        ? gt("{count} failed", { count: String(rollup.failed) })
                        : gt("{count} blocked", { count: String(rollup.blocked) })}
                    </span>
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    {gt(
                      "Subtasks: {completed} done · {inProgress} active · {blocked} blocked · {failed} failed",
                      {
                        completed: String(rollup.completed),
                        inProgress: String(rollup.inProgress),
                        blocked: String(rollup.blocked),
                        failed: String(rollup.failed),
                      },
                    )}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              <Button
                variant="ghost-muted"
                size="micro"
                className="ml-auto"
                aria-expanded={true}
                aria-label={gt("Collapse details for {task}", { task: item.text })}
                onClick={() => onToggleItemExpanded(item.id)}
              >
                <ChevronDownIcon aria-hidden="true" />
              </Button>
            </div>

            <span
              className={cn(
                "block min-w-0 break-words [overflow-wrap:anywhere]",
                executionStatus === "completed" && "text-foreground/80",
                executionStatus === "in_progress" && "font-medium text-foreground",
                executionStatus === "failed" && "text-destructive-foreground",
              )}
            >
              <span className="sr-only">{currentStatusLabel}: </span>
              {item.text}
            </span>

            {circuitBreakerTripped && visibleBreakerSummary !== null ? (
              <div className="min-w-0 max-w-full space-y-1">
                <div
                  role="note"
                  data-slot="checklist-circuit-breaker-summary"
                  className="min-w-0 max-w-full rounded bg-destructive/8 px-1.5 py-1 font-mono text-2xs leading-snug break-words [overflow-wrap:anywhere] whitespace-pre-line text-destructive-foreground"
                >
                  {visibleBreakerSummary}
                </div>
                {hasOverflowBreakerLines ? (
                  <Button
                    variant="ghost-muted"
                    size="micro"
                    aria-expanded={breakerExpanded}
                    onClick={() => setBreakerExpanded((prev) => !prev)}
                  >
                    <span>{gt("Show")}</span>
                    <ChevronDownIcon
                      aria-hidden="true"
                      className={cn(
                        "transition-transform motion-reduce:transition-none",
                        !breakerExpanded && "-rotate-90",
                      )}
                    />
                  </Button>
                ) : null}
              </div>
            ) : null}

            {failureReason !== null ? (
              <p
                data-slot="checklist-failure-reason"
                className="min-w-0 break-words [overflow-wrap:anywhere] rounded bg-destructive/8 px-1.5 py-0.5 text-2xs text-destructive-foreground"
              >
                <span className="font-medium">{gt("Failed:")} </span>
                {failureReason}
              </p>
            ) : null}

            {distinctBlockedReason !== null ? (
              <p
                data-slot="checklist-blocked-reason"
                className="min-w-0 break-words [overflow-wrap:anywhere] rounded bg-warning/8 px-1.5 py-0.5 text-2xs text-warning-foreground"
              >
                <span className="font-medium">{gt("Blocked:")} </span>
                {distinctBlockedReason}
              </p>
            ) : null}

            {showVerificationRow ? (
              <div
                data-slot="checklist-verification-row"
                className="flex min-w-0 max-w-full flex-wrap items-center gap-1 [&>*]:h-auto [&>*]:min-h-5 [&>*]:max-w-full [&>*]:py-1 [&>*]:whitespace-normal [&>*]:[overflow-wrap:anywhere] sm:[&>*]:min-h-4"
              >
                {child.summary.totalCount > 0 ? (
                  <Badge
                    size="sm"
                    variant={scopeVariant(childStatus)}
                    data-verification-scope="child"
                    data-verification-status={childStatus}
                  >
                    {gt("Child receipt · {status}", {
                      status:
                        childStatus === "verified"
                          ? gt("Passed")
                          : childStatus === "failed"
                            ? gt("Failed")
                            : gt("Partial, unverified"),
                    })}
                  </Badge>
                ) : null}
                {candidate !== null ? (
                  <Badge
                    size="sm"
                    variant={scopeVariant(candidate.status)}
                    data-verification-scope="candidate"
                    data-verification-status={candidate.status}
                  >
                    {gt("Candidate review · {status}", {
                      status:
                        candidate.status === "passed"
                          ? gt("Passed")
                          : candidate.status === "failed"
                            ? gt("Failed")
                            : candidate.status === "pending"
                              ? gt("Pending")
                              : gt("Stale"),
                    })}
                  </Badge>
                ) : null}
                {checkoutStatus !== null ? (
                  <Badge
                    size="sm"
                    variant={scopeVariant(checkoutStatus)}
                    data-verification-scope="checkout"
                    data-verification-status={checkoutStatus}
                  >
                    {gt("Integrated checkout · {status}", {
                      status:
                        checkoutStatus === "passed"
                          ? gt("Passed")
                          : checkoutStatus === "failed"
                            ? gt("Failed")
                            : checkoutStatus === "stale"
                              ? gt("Stale")
                              : gt("Freshness unknown"),
                    })}
                  </Badge>
                ) : null}
                {showVerificationBadge ? (
                  <>
                    <Badge
                      size="sm"
                      variant={
                        otherSummary.status === "verified"
                          ? "success"
                          : otherSummary.status === "failed"
                            ? "error"
                            : "outline"
                      }
                      data-verification-scope={other.length > 0 ? "other" : undefined}
                      data-slot="checklist-verification-badge"
                      data-verification-status={otherSummary.status}
                    >
                      {otherSummary.status === "verified" ? (
                        <ShieldCheckIcon aria-hidden="true" />
                      ) : otherSummary.status === "failed" ? (
                        <ShieldAlertIcon aria-hidden="true" />
                      ) : null}
                      <span>
                        {otherSummary.status === "unverified"
                          ? gt("Unverified")
                          : gt("Other checks · {status}", {
                              status:
                                otherSummary.status === "verified" ? gt("Passed") : gt("Failed"),
                            })}
                      </span>
                    </Badge>
                    {otherSummary.kinds.map((kind) => (
                      <Badge key={kind} size="sm" variant="outline" data-verification-kind={kind}>
                        {evidenceKindLabel(kind)}
                      </Badge>
                    ))}
                  </>
                ) : null}
                {verificationRetryCount > 0 ? (
                  <Badge
                    size="sm"
                    variant={
                      circuitBreakerTripped
                        ? "error"
                        : verificationRetryCount >= 2
                          ? "warning"
                          : "outline"
                    }
                    data-slot="checklist-retry-chip"
                    data-retry-count={String(verificationRetryCount)}
                  >
                    <span className="tabular-nums">{`${gt("Retry")} ×${verificationRetryCount}`}</span>
                  </Badge>
                ) : null}
                {lessonDistillationStatus === "required" ? (
                  <Badge
                    size="sm"
                    variant="warning"
                    data-slot="checklist-lesson-badge"
                    data-lesson-status="required"
                  >
                    <code className="font-mono">{"ec_lesson_add"}</code>
                    <span>{gt("Required")}</span>
                  </Badge>
                ) : lessonDistillationStatus === "distilled" ? (
                  distilledLessonId !== null ? (
                    <Tooltip>
                      <TooltipTrigger
                        data-slot="checklist-lesson-badge"
                        render={
                          <Badge
                            size="sm"
                            variant="success"
                            data-slot="checklist-lesson-badge"
                            data-lesson-status="distilled"
                            data-lesson-id={distilledLessonId}
                          />
                        }
                      >
                        <CheckIcon aria-hidden="true" />
                        <code className="font-mono">
                          {shortLessonId ? `lesson:${shortLessonId}` : "lesson:distilled"}
                        </code>
                      </TooltipTrigger>
                      <TooltipPopup side="top">
                        <code className="font-mono text-2xs">{distilledLessonId}</code>
                      </TooltipPopup>
                    </Tooltip>
                  ) : (
                    <Badge
                      size="sm"
                      variant="success"
                      data-slot="checklist-lesson-badge"
                      data-lesson-status="distilled"
                    >
                      <CheckIcon aria-hidden="true" />
                      <code className="font-mono">{"lesson:distilled"}</code>
                    </Badge>
                  )
                ) : null}
              </div>
            ) : null}

            {dependsOn.length > 0 ? (
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                {dependsOn.map((depId) => {
                  const isBlocking = blockingSet.has(depId);
                  return (
                    <Tooltip key={depId}>
                      <TooltipTrigger
                        render={
                          <Badge
                            size="sm"
                            variant={isBlocking ? "warning" : "outline"}
                            render={
                              <button
                                type="button"
                                aria-label={gt("Jump to dependency {depId}", { depId })}
                                onClick={() => onJumpToDependency(depId)}
                              />
                            }
                          />
                        }
                      >
                        <ArrowLeftIcon aria-hidden="true" />
                        <span className="font-mono">{depId}</span>
                      </TooltipTrigger>
                      <TooltipPopup side="top">
                        {isBlocking
                          ? gt("Blocked by {depId}. Click to highlight.", { depId })
                          : gt("Depends on {depId} (completed). Click to highlight.", { depId })}
                      </TooltipPopup>
                    </Tooltip>
                  );
                })}
              </div>
            ) : null}

            {item.root || item.baseSha || files.length > 0 || hasDetails ? (
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                {item.root ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground" />
                      }
                    >
                      <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
                      <MiddleTruncate value={item.root} showTitle={false} className="min-w-0" />
                    </TooltipTrigger>
                    <TooltipPopup side="top">{item.root}</TooltipPopup>
                  </Tooltip>
                ) : null}

                {item.baseSha ? <CopyableBaseShaChip baseSha={item.baseSha} /> : null}

                {files.length > 0 ? (
                  <Button
                    variant="ghost-muted"
                    size="micro"
                    aria-expanded={filesExpanded}
                    onClick={() => setFilesExpanded(!filesExpanded)}
                  >
                    <FileCodeIcon aria-hidden="true" />
                    <span>{gt("Files ({count})", { count: String(files.length) })}</span>
                    <ChevronDownIcon
                      aria-hidden="true"
                      className={cn(
                        "transition-transform motion-reduce:transition-none",
                        !filesExpanded && "-rotate-90",
                      )}
                    />
                  </Button>
                ) : null}

                {hasDetails ? (
                  <Button
                    variant="ghost-muted"
                    size="micro"
                    aria-expanded={detailsExpanded}
                    onClick={() => setDetailsExpanded(!detailsExpanded)}
                  >
                    <span>{hasCriteria ? gt("Criteria") : gt("Details")}</span>
                    <ChevronDownIcon
                      aria-hidden="true"
                      className={cn(
                        "transition-transform motion-reduce:transition-none",
                        !detailsExpanded && "-rotate-90",
                      )}
                    />
                  </Button>
                ) : null}
              </div>
            ) : null}

            {filesExpanded && files.length > 0 ? (
              <div className="flex min-w-0 max-w-full flex-wrap gap-1 pt-0.5">
                {files.map((filePath) => (
                  <Tooltip key={filePath}>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          onClick={() => onOpenFile(filePath)}
                          className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded border border-border/60 bg-background/70 px-1.5 py-0.5 font-mono text-2xs text-foreground hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        />
                      }
                    >
                      <FileCodeIcon
                        className="size-3 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <MiddleTruncate value={filePath} showTitle={false} className="min-w-0" />
                    </TooltipTrigger>
                    <TooltipPopup side="top">{filePath}</TooltipPopup>
                  </Tooltip>
                ))}
              </div>
            ) : null}

            {detailsExpanded && hasDetails ? (
              <div className="min-w-0 max-w-full space-y-1 rounded border border-border/60 bg-muted/25 p-1.5 text-2xs">
                {detailLessonId !== null ? (
                  <DistilledMemoryLink
                    threadRef={threadRef}
                    distilledLessonId={detailLessonId}
                    root={item.root}
                  />
                ) : null}
                {item.verifyCmd ? (
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-medium text-muted-foreground">{gt("Verify command")}</div>
                    <code className="block max-w-full font-mono text-2xs break-words [overflow-wrap:anywhere] whitespace-pre-wrap text-foreground">
                      {item.verifyCmd}
                    </code>
                  </div>
                ) : null}
                {item.acceptanceCriteria ? (
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-medium text-muted-foreground">
                      {gt("Acceptance criteria")}
                    </div>
                    <p className="max-w-full break-words whitespace-pre-wrap text-foreground">
                      {item.acceptanceCriteria}
                    </p>
                  </div>
                ) : null}
              </div>
            ) : null}

            {receipt !== null ? (
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 pt-0.5">
                <Badge size="sm" variant={receiptVariant(receipt.status)}>
                  {gt("Receipt: {status}", { status: receiptStatusLabel(receipt.status) })}
                </Badge>
                {pinnableBaseSha !== null ? (
                  <Button variant="outline" size="micro" onClick={() => onVerifyDiff(dagItem)}>
                    <ShieldCheckIcon aria-hidden="true" />
                    <span>{gt("Verify This Diff")}</span>
                  </Button>
                ) : null}
                <Button variant="ghost-muted" size="micro" onClick={() => onOpenReceipt(dagItem)}>
                  <ReceiptTextIcon aria-hidden="true" />
                  <span>{gt("Receipt")}</span>
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </li>
  );
}

const EMPTY_COLLAPSED_PARENTS: ReadonlySet<string> = new Set();
const EMPTY_TOGGLED_ITEMS: ReadonlySet<string> = new Set();

interface ChecklistDagUiState {
  readonly scopeKey: string;
  readonly highlightedId: string | null;
  readonly activeReceiptItem: DerivedChecklistDagItem | null;
  readonly collapsedParentIds: ReadonlySet<string>;
  readonly checklistExpanded: boolean;
  readonly toggledItemIds: ReadonlySet<string>;
}

function createChecklistDagUiState(
  scopeKey: string,
  defaultChecklistExpanded: boolean,
): ChecklistDagUiState {
  return {
    scopeKey,
    highlightedId: null,
    activeReceiptItem: null,
    collapsedParentIds: EMPTY_COLLAPSED_PARENTS,
    checklistExpanded: defaultChecklistExpanded,
    toggledItemIds: EMPTY_TOGGLED_ITEMS,
  };
}

export function MissionControlChecklistDag({
  environmentId,
  threadId,
  checklist,
  receipts,
  adaptiveDecision,
  modeTransitions,
  telemetry,
  reservationConflictMode,
  scratchpad,
  defaultStrategyExpanded = false,
  defaultChecklistExpanded = true,
  defaultCompact,
  timestampFormat = "locale",
  onOpenFile,
  onOpenThread,
}: MissionControlChecklistDagProps) {
  const gt = useGT();
  const persistedCompact = useUiStateStore((s) => s.checklistCompact);
  const setPersistedCompact = useUiStateStore((s) => s.setChecklistCompact);
  const [localCompact, setLocalCompact] = useState(() => defaultCompact ?? true);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [uiState, setUiState] = useState<ChecklistDagUiState>(() =>
    createChecklistDagUiState(`${environmentId}:${threadId}`, defaultChecklistExpanded),
  );

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- clear pending highlight timer on unmount
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  const isCompact = defaultCompact !== undefined ? localCompact : persistedCompact;
  const setIsCompact = (nextCompact: boolean) => {
    if (defaultCompact !== undefined) {
      setLocalCompact(nextCompact);
    } else {
      setPersistedCompact(nextCompact);
    }
  };

  const scopeKey = `${environmentId}:${threadId}`;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const activeUiState =
    uiState.scopeKey === scopeKey
      ? uiState
      : createChecklistDagUiState(scopeKey, defaultChecklistExpanded);
  const {
    highlightedId,
    activeReceiptItem,
    collapsedParentIds,
    checklistExpanded,
    toggledItemIds,
  } = activeUiState;

  const updateScopedUiState = (updater: (current: ChecklistDagUiState) => ChecklistDagUiState) => {
    setUiState((current) =>
      updater(
        current.scopeKey === scopeKey
          ? current
          : createChecklistDagUiState(scopeKey, defaultChecklistExpanded),
      ),
    );
  };

  const effectiveDecision = adaptiveDecision ?? scratchpad?.adaptiveDecision ?? null;
  const effectiveTransitions = modeTransitions ?? scratchpad?.modeTransitions ?? [];
  const effectiveTelemetry = telemetry ?? scratchpad?.telemetry ?? null;

  const decisionVm = deriveAdaptiveDecisionViewModel(effectiveDecision, {
    reservationConflictMode,
  });
  const transitionVms = deriveExecutionModeTransitionViewModels(effectiveTransitions, {
    reservationConflictMode,
  });
  const telemetryVm = deriveExecutionTelemetryViewModel(effectiveTelemetry);

  const hasStrategy = decisionVm !== null || transitionVms.length > 0;
  const hasTelemetry = effectiveTelemetry != null && telemetryVm.hasActivity;

  if (checklist.length === 0 && !hasStrategy && !hasTelemetry) return null;

  const dagItems = deriveChecklistDagState(checklist, receipts);
  const dagById = new Map(dagItems.map((entry) => [entry.item.id, entry] as const));
  const hierarchyTree = buildChecklistHierarchyTree(dagItems, { collapsedParentIds });
  const visibleNodes = flattenVisibleChecklistTree(hierarchyTree);
  const completedCount = checklist.filter((item) => item.status === "completed").length;
  const actionableCapCards: ReactElement[] = [];
  const resolvedCapCards: ReactElement[] = [];
  for (const { capRequest, text } of checklist) {
    if (!capRequest) continue;
    const cards =
      capRequest.status === "pending" || capRequest.continuationPending
        ? actionableCapCards
        : resolvedCapCards;
    cards.push(
      <ChecklistCapDecision
        key={capRequest.requestId}
        request={capRequest}
        itemText={text}
        environmentId={environmentId}
        threadId={threadId}
      />,
    );
  }
  const hasCapHistory = resolvedCapCards.length > 0;
  const densityAction = isCompact
    ? gt("Show full details for all checklist items")
    : gt("Show compact checklist rows");

  let verifiedCount = 0;
  let failedVerificationCount = 0;
  let unverifiedCount = 0;
  for (const dagItem of dagItems) {
    if (dagItem.verificationSummary.status === "verified") verifiedCount += 1;
    else if (dagItem.verificationSummary.status === "failed") failedVerificationCount += 1;
    else unverifiedCount += 1;
  }
  const hasVerificationSignals = dagItems.some(
    ({ verificationSummary }) => verificationSummary.totalCount > 0,
  );

  const toggleParentCollapse = (parentId: string) => {
    updateScopedUiState((current) => {
      const next = new Set(current.collapsedParentIds);
      if (next.has(parentId)) {
        next.delete(parentId);
      } else {
        next.add(parentId);
      }
      return { ...current, collapsedParentIds: next };
    });
  };

  const toggleChecklistExpanded = () => {
    updateScopedUiState((current) => ({
      ...current,
      checklistExpanded: !current.checklistExpanded,
    }));
  };

  const toggleItemExpanded = (itemId: string) => {
    updateScopedUiState((current) => {
      const next = new Set(current.toggledItemIds);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return { ...current, toggledItemIds: next };
    });
  };

  const toggleDensity = () => {
    setIsCompact(!isCompact);
    updateScopedUiState((current) =>
      current.toggledItemIds.size === 0
        ? current
        : { ...current, toggledItemIds: EMPTY_TOGGLED_ITEMS },
    );
  };

  const registerRow = (id: string, node: HTMLLIElement | null) => {
    if (node) {
      rowRefs.current.set(id, node);
    } else {
      rowRefs.current.delete(id);
    }
  };

  const handleJumpToDependency = (dependencyId: string) => {
    const ancestorsToExpand: Array<string> = [];
    const seen = new Set<string>([dependencyId]);
    let cursor = dagById.get(dependencyId)?.parentId ?? null;
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor);
      if (collapsedParentIds.has(cursor)) {
        ancestorsToExpand.push(cursor);
      }
      cursor = dagById.get(cursor)?.parentId ?? null;
    }

    const target = rowRefs.current.get(dependencyId);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    updateScopedUiState((current) => {
      let nextCollapsed = current.collapsedParentIds;
      if (ancestorsToExpand.length > 0) {
        const updated = new Set(current.collapsedParentIds);
        for (const id of ancestorsToExpand) {
          updated.delete(id);
        }
        nextCollapsed = updated;
      }
      let nextToggled = current.toggledItemIds;
      if (isCompact && !current.toggledItemIds.has(dependencyId)) {
        const updatedToggled = new Set(current.toggledItemIds);
        updatedToggled.add(dependencyId);
        nextToggled = updatedToggled;
      } else if (!isCompact && current.toggledItemIds.has(dependencyId)) {
        const updatedToggled = new Set(current.toggledItemIds);
        updatedToggled.delete(dependencyId);
        nextToggled = updatedToggled;
      }
      return {
        ...current,
        checklistExpanded: true,
        collapsedParentIds: nextCollapsed,
        toggledItemIds: nextToggled,
        highlightedId: dependencyId,
      };
    });
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      setUiState((current) =>
        current.scopeKey === scopeKey && current.highlightedId === dependencyId
          ? { ...current, highlightedId: null }
          : current,
      );
      highlightTimerRef.current = null;
    }, 2000);
  };

  const handleOpenFile = (filePath: string) => {
    if (onOpenFile) {
      onOpenFile(filePath);
      return;
    }
    useRightPanelStore.getState().openFile(threadRef, filePath);
  };

  const handleVerifyDiff = (dagItem: DerivedChecklistDagItem) => {
    const baseSha = dagItem.receipt?.baseSha ?? dagItem.item.baseSha;
    if (!baseSha) return;
    const files =
      dagItem.receipt && dagItem.receipt.files.length > 0
        ? [...dagItem.receipt.files]
        : [...(dagItem.item.files ?? [])];
    useDiffPanelStore.getState().selectTaskPin(threadRef, {
      checklistItemId: dagItem.item.id,
      taskLabel: dagItem.item.text,
      baseSha,
      files,
      ...(dagItem.item.root ? { root: dagItem.item.root } : {}),
      ...(dagItem.item.verifyCmd ? { verifyCmd: dagItem.item.verifyCmd } : {}),
      ...(dagItem.receipt ? { receiptId: dagItem.receipt.id } : {}),
    });
    useDiffPanelSessionStore.getState().requestVerifyDiff(threadRef);
    useRightPanelStore.getState().open(threadRef, "diff");
  };

  return (
    <div data-slot="mission-control-checklist-dag" className="min-w-0 max-w-full space-y-2">
      {hasStrategy ? (
        <ExecutionModeStrategyCard
          decisionVm={decisionVm}
          transitionVms={transitionVms}
          defaultExpanded={defaultStrategyExpanded}
        />
      ) : null}

      {hasTelemetry ? <ExecutionTelemetryStrip telemetryVm={telemetryVm} /> : null}

      {checklist.length > 0 ? (
        <div className="min-w-0 max-w-full space-y-1">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 text-xs font-medium text-foreground/90">
            <button
              type="button"
              aria-expanded={checklistExpanded}
              onClick={toggleChecklistExpanded}
              className={cn(
                "flex min-w-0 cursor-pointer items-center gap-1 rounded-sm py-0.5 text-left text-xs font-medium text-foreground/90 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                hasCapHistory ? "flex-auto" : "flex-1",
              )}
            >
              <ChevronDownIcon
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                  !checklistExpanded && "-rotate-90",
                )}
              />
              <span className="truncate">{gt("Checklist")}</span>
            </button>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
              {hasVerificationSignals ? (
                <div
                  data-slot="checklist-verification-summary"
                  className="flex flex-wrap items-center gap-1"
                >
                  {verifiedCount > 0 ? (
                    <Badge size="sm" variant="success">
                      <span className="tabular-nums">
                        {gt("{count} verified", { count: String(verifiedCount) })}
                      </span>
                    </Badge>
                  ) : null}
                  {failedVerificationCount > 0 ? (
                    <Badge size="sm" variant="error">
                      <span className="tabular-nums">
                        {gt("{count} failed", { count: String(failedVerificationCount) })}
                      </span>
                    </Badge>
                  ) : null}
                  {unverifiedCount > 0 ? (
                    <Badge size="sm" variant="outline">
                      <span className="tabular-nums">
                        {gt("{count} unverified", { count: String(unverifiedCount) })}
                      </span>
                    </Badge>
                  ) : null}
                </div>
              ) : null}
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {completedCount}/{checklist.length}
              </span>
              {checklistExpanded ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost-muted"
                        size={hasCapHistory ? "icon-micro" : "micro"}
                        aria-label={hasCapHistory ? densityAction : undefined}
                        onClick={toggleDensity}
                      />
                    }
                  >
                    {hasCapHistory ? (
                      <ListCollapseIcon aria-hidden="true" />
                    ) : (
                      <span>
                        {isCompact
                          ? gt("Details", { $context: "checklist density toggle" })
                          : gt("Compact", { $context: "checklist density toggle" })}
                      </span>
                    )}
                  </TooltipTrigger>
                  <TooltipPopup side="top">{densityAction}</TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
          </div>

          {actionableCapCards}
          {hasCapHistory ? (
            <Collapsible key={scopeKey} hidden={!checklistExpanded}>
              {checklistExpanded ? (
                <>
                  <CollapsibleTrigger className="group flex w-full min-w-0 items-center justify-between gap-1 rounded-sm py-0.5 pe-1 text-left text-2xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <span className="truncate">
                      {gt("{label} ({count})", {
                        label: gt("Details"),
                        count: resolvedCapCards.length,
                      })}
                    </span>
                    <ChevronDownIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 -rotate-90 transition-transform group-data-panel-open:rotate-0 motion-reduce:transition-none"
                    />
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div className="mt-1 space-y-1">{resolvedCapCards}</div>
                  </CollapsiblePanel>
                </>
              ) : null}
            </Collapsible>
          ) : null}
          {checklistExpanded ? (
            <ul aria-label={gt("Thread checklist")} className="min-w-0 max-w-full space-y-1">
              {visibleNodes.map((treeNode) => {
                const itemId = treeNode.dagItem.item.id;
                const isItemExpanded = isCompact
                  ? toggledItemIds.has(itemId)
                  : !toggledItemIds.has(itemId);
                return (
                  <ChecklistDagItemRow
                    key={itemId}
                    treeNode={treeNode}
                    threadRef={threadRef}
                    isHighlighted={highlightedId === itemId}
                    isExpanded={isItemExpanded}
                    registerRow={registerRow}
                    onToggleCollapse={toggleParentCollapse}
                    onToggleItemExpanded={toggleItemExpanded}
                    onJumpToDependency={handleJumpToDependency}
                    onOpenFile={handleOpenFile}
                    onVerifyDiff={handleVerifyDiff}
                    onOpenReceipt={(item) =>
                      updateScopedUiState((current) => ({ ...current, activeReceiptItem: item }))
                    }
                  />
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}

      <CompletionReceiptDrawer
        open={activeReceiptItem !== null && activeReceiptItem.receipt !== null}
        onOpenChange={(open) => {
          if (!open) {
            updateScopedUiState((current) => ({ ...current, activeReceiptItem: null }));
          }
        }}
        receipt={activeReceiptItem?.receipt ?? null}
        taskLabel={activeReceiptItem?.item.text ?? null}
        timestampFormat={timestampFormat}
        onOpenFile={handleOpenFile}
        {...(onOpenThread ? { onOpenChildThread: onOpenThread } : {})}
        {...(activeReceiptItem &&
        (activeReceiptItem.receipt?.baseSha ?? activeReceiptItem.item.baseSha)
          ? {
              onReverify: () => {
                const target = activeReceiptItem;
                updateScopedUiState((current) => ({ ...current, activeReceiptItem: null }));
                handleVerifyDiff(target);
              },
            }
          : {})}
      />
    </div>
  );
}
