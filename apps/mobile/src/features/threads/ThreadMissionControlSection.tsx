import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDiffCount } from "@egresscode/client-runtime/diff-count";
import { scopeProjectRef, scopeThreadRef } from "@egresscode/client-runtime/environment";
import {
  buildChecklistHierarchyTree,
  checkoutVerificationStatus,
  deriveAdaptiveDecisionViewModel,
  deriveChecklistDagState,
  deriveExecutionModeTransitionViewModels,
  deriveExecutionTelemetryViewModel,
  deriveScratchpadEpistemicBadge,
  filterScratchpadEntries,
  flattenVisibleChecklistTree,
  formatReservationConflictMode,
  normalizeScratchpadEntries,
  summarizeReservationConflicts,
  summarizeScratchpadEpistemics,
  summarizeVerificationEvidence,
  type AdaptiveDecisionViewModel,
  type ChecklistDagExecutionStatus,
  type DerivedChecklistTreeNode,
  type EpistemicBadgeTone,
  type ExecutionModeTransitionViewModel,
  type ExecutionTelemetryViewModel,
  type ExtractedVisualSnapshot,
  type ParsedScratchpadDisplayEntry,
  type ReservationConflictModeDisplay,
  type ReservationConflictSummary,
  type ScratchpadEntryFilter,
  type VerificationEvidenceSummary,
} from "@egresscode/client-runtime/mission-control";
import type {
  AssetResource,
  ChecklistCapRequest,
  CompletionReceiptSummary,
  EnvironmentId,
  ResolvedExecutionMode,
  ThreadId,
} from "@egresscode/contracts";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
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
import {
  buildTaskVerificationAccessibilityLabel,
  isSafeSingleOriginSnapshotUri,
  taskVerificationBadgeTextProps,
  type ReviewTaskPinInput,
} from "../review/reviewState";

const DEFAULT_VISIBLE_NOTES = 4;

type ScratchpadEpistemicFilterKey = "all" | "verified" | "hypotheses" | "decisions" | "issues";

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
    const finish = () => {
      if (request.threadId !== threadId) refresh();
      setBusy(false);
    };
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
    } catch (error) {
      finish();
      throw error;
    }
    finish();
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
    <View className="gap-1 px-3.5 py-2">
      <Text className="font-ec-bold">
        {itemText} ({request.checklistItemId}) · {status}
      </Text>
      <Text>{amounts}</Text>
      {request.allowance?.fixes && (
        <Text>
          {gt("Fixes at request: {used}/{limit} used. Proposed limit: {proposed}.", {
            used: String(request.allowance.fixes.used),
            limit: String(request.allowance.fixes.limit),
            proposed: String(request.allowance.fixes.proposedLimit),
          })}
        </Text>
      )}
      {request.allowance?.extensions && (
        <Text>
          {gt("Extensions at request: {used}/{limit} used. Proposed limit: {proposed}.", {
            used: String(request.allowance.extensions.used),
            limit: String(request.allowance.extensions.limit),
            proposed: String(request.allowance.extensions.proposedLimit),
          })}
        </Text>
      )}
      {request.allowance?.reviews && (
        <Text>
          {gt("Reviews at request: {used}/{limit} used. Proposed limit: {proposed}.", {
            used: String(request.allowance.reviews.used),
            limit: String(request.allowance.reviews.limit),
            proposed: String(request.allowance.reviews.proposedLimit),
          })}
        </Text>
      )}
      <Text>{request.grant.reason}</Text>
      {decisionFailed && (request.status === "pending" || request.continuationPending) && (
        <Text accessibilityRole="alert">
          {request.continuationPending
            ? gt("Could not queue the lead continuation.")
            : gt("Failed to submit approval decision.")}
        </Text>
      )}
      {request.continuationPending && canDecide && (
        <View className="flex-row">
          <Chip
            label={gt("Retry continuation")}
            disabled={busy}
            onPress={() => void submit("approve")}
          />
        </View>
      )}
      {request.status === "pending" && canDecide ? (
        <View className="flex-row gap-2">
          <Chip label={gt("Approve")} disabled={busy} onPress={() => void submit("approve")} />
          <Chip label={gt("Decline")} disabled={busy} onPress={() => void submit("decline")} />
        </View>
      ) : null}
    </View>
  );
}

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
  const [epistemicFilter, setEpistemicFilter] = useState<ScratchpadEpistemicFilterKey>("all");
  const [showAllNotes, setShowAllNotes] = useState(false);
  const [checklistExpanded, setChecklistExpanded] = useState(true);
  const [collapsedParentIds, setCollapsedParentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const scratchpad = scratchpadQuery.data;
  const checklist = scratchpad?.checklist ?? [];
  const receipts = scratchpad?.receipts ?? [];
  const reservations = scratchpad?.reservations ?? [];

  const reservationConflictMode = useMemo(() => {
    const serverSettings = environment.presentation?.serverConfig?.settings;
    if (!serverSettings) return "warn" as const;
    return resolveProjectSettings(serverSettings, threadShell?.projectId ?? null).settings
      .adaptiveExecution.orchestrationPolicy.reservationConflictMode;
  }, [environment.presentation?.serverConfig?.settings, threadShell?.projectId]);

  const adaptiveDecisionVm = useMemo(
    () =>
      deriveAdaptiveDecisionViewModel(scratchpad?.adaptiveDecision, {
        reservationConflictMode,
      }),
    [reservationConflictMode, scratchpad?.adaptiveDecision],
  );
  const transitionVms = useMemo(
    () =>
      deriveExecutionModeTransitionViewModels(scratchpad?.modeTransitions, {
        reservationConflictMode,
      }),
    [reservationConflictMode, scratchpad?.modeTransitions],
  );
  const telemetryVm = useMemo(
    () => deriveExecutionTelemetryViewModel(scratchpad?.telemetry),
    [scratchpad?.telemetry],
  );

  const dagItems = useMemo(
    () => deriveChecklistDagState(checklist, receipts),
    [checklist, receipts],
  );
  const checklistTree = useMemo(
    () => buildChecklistHierarchyTree(dagItems, { collapsedParentIds }),
    [collapsedParentIds, dagItems],
  );
  const visibleChecklistNodes = useMemo(
    () => flattenVisibleChecklistTree(checklistTree),
    [checklistTree],
  );
  const toggleChecklistParent = (itemId: string) => {
    setCollapsedParentIds((previous) => {
      const next = new Set(previous);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return next;
    });
  };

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
  const epistemicSummary = useMemo(() => summarizeScratchpadEpistemics(entries), [entries]);
  const issueEntryCount = useMemo(
    () =>
      entries.filter(
        (entry) =>
          entry.metadata?.kind === "unresolved_problem" ||
          entry.metadata?.kind === "failed_approach",
      ).length,
    [entries],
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
  const activeEntryFilter = useMemo<ScratchpadEntryFilter>(() => {
    const base: ScratchpadEntryFilter = { author: effectiveAuthor };
    switch (epistemicFilter) {
      case "verified":
        return { ...base, epistemicStatus: "verified" };
      case "hypotheses":
        return { ...base, kinds: ["hypothesis"] };
      case "decisions":
        return { ...base, kinds: ["decision", "constraint"] };
      case "issues":
        return { ...base, kinds: ["unresolved_problem", "failed_approach"] };
      case "all":
        return base;
    }
  }, [effectiveAuthor, epistemicFilter]);
  const filteredEntries = useMemo(
    () => filterScratchpadEntries(entries, activeEntryFilter),
    [activeEntryFilter, entries],
  );
  const visibleEntries = showAllNotes
    ? filteredEntries
    : filteredEntries.slice(Math.max(0, filteredEntries.length - DEFAULT_VISIBLE_NOTES));
  const hiddenEntryCount = Math.max(0, filteredEntries.length - visibleEntries.length);

  const hasMissionControlContent =
    adaptiveDecisionVm !== null ||
    transitionVms.length > 0 ||
    (telemetryVm !== null && telemetryVm.hasActivity) ||
    dagItems.length > 0 ||
    unlinkedReceipts.length > 0 ||
    conflicts.length > 0 ||
    entries.length > 0;

  if (!hasMissionControlContent) {
    return null;
  }

  const completedCount = dagItems.filter((item) => item.executionStatus === "completed").length;
  const decisionCount = epistemicSummary.decisionCount + epistemicSummary.constraintCount;
  const epistemicFilterChips: ReadonlyArray<{
    readonly key: ScratchpadEpistemicFilterKey;
    readonly label: string;
    readonly count: number;
  }> = [
    { key: "all", label: gt("All"), count: epistemicSummary.total },
    {
      key: "verified",
      label: gt("Verified", { $context: "mission control epistemic badge" }),
      count: epistemicSummary.verifiedCount,
    },
    { key: "hypotheses", label: gt("Hypotheses"), count: epistemicSummary.hypothesisCount },
    { key: "decisions", label: gt("Decisions"), count: decisionCount },
    { key: "issues", label: gt("Issues"), count: issueEntryCount },
  ];

  return (
    <View testID="thread-mission-control-section" className="gap-3 pb-4 pt-3">
      <View className="min-w-0 flex-row items-center justify-between gap-2">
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

      {adaptiveDecisionVm !== null || transitionVms.length > 0 ? (
        <AdaptiveStrategyCard decision={adaptiveDecisionVm} transitions={transitionVms} />
      ) : null}

      {telemetryVm !== null && telemetryVm.hasActivity ? (
        <ExecutionTelemetryCard telemetry={telemetryVm} />
      ) : null}

      {conflicts.length > 0 ? <ReservationConflictNotice conflicts={conflicts} /> : null}

      {visibleChecklistNodes.length > 0 ? (
        <View className="overflow-hidden rounded-2xl border border-border bg-card">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: checklistExpanded }}
            onPress={() => setChecklistExpanded((prev) => !prev)}
            className={
              checklistExpanded || checklist.some((item) => Boolean(item.capRequest))
                ? "min-h-[44px] flex-row items-center justify-between gap-2 border-b border-border px-3.5 py-2 active:opacity-70"
                : "min-h-[44px] flex-row items-center justify-between gap-2 px-3.5 py-2 active:opacity-70"
            }
          >
            <View className="flex-row items-center gap-1.5">
              <SymbolView
                name={checklistExpanded ? "chevron.down" : "chevron.right"}
                size={12}
                tintColorClassName="accent-icon-subtle"
              />
              <Text className="text-2xs font-ec-bold uppercase text-foreground-muted">
                <T>Plan checklist</T>
              </Text>
            </View>
            <Text className="text-2xs font-ec-bold tabular-nums text-foreground-muted">
              {completedCount}/{dagItems.length}
            </Text>
          </Pressable>
          {checklist.map(
            (item) =>
              item.capRequest && (
                <ChecklistCapDecision
                  key={item.capRequest.requestId}
                  request={item.capRequest}
                  itemText={item.text}
                  environmentId={environmentId}
                  threadId={threadId}
                />
              ),
          )}
          {checklistExpanded
            ? visibleChecklistNodes.map((node, index) => (
                <ChecklistDagRow
                  key={node.dagItem.item.id}
                  node={node}
                  workspaceCwd={workspaceCwd}
                  isLast={index === visibleChecklistNodes.length - 1}
                  onToggleCollapse={toggleChecklistParent}
                  onOpenPinnedTaskDiff={onOpenPinnedTaskDiff}
                />
              ))
            : null}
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
          <View className="min-w-0 flex-row items-center justify-between gap-2">
            <Text className="text-2xs font-ec-bold uppercase text-foreground-muted">
              <T>Scratchpad notes</T>
            </Text>
            <View className="flex-row flex-wrap items-center gap-1.5">
              {epistemicSummary.staleCount > 0 ? (
                <StatusPill
                  size="compact"
                  label={gt("{count} stale", { count: String(epistemicSummary.staleCount) })}
                  pillClassName="bg-warning"
                  textClassName="text-warning-foreground"
                />
              ) : null}
              {scratchpad?.truncated ? (
                <StatusPill
                  size="compact"
                  label={gt("Truncated")}
                  pillClassName="bg-warning"
                  textClassName="text-warning-foreground"
                />
              ) : null}
            </View>
          </View>

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="gap-1.5"
          >
            {epistemicFilterChips.map((chip) => (
              <Chip
                key={chip.key}
                size="small"
                selected={epistemicFilter === chip.key}
                label={
                  chip.count > 0
                    ? gt("{label} ({count})", { label: chip.label, count: String(chip.count) })
                    : chip.label
                }
                onPress={() => setEpistemicFilter(chip.key)}
              />
            ))}
          </ScrollView>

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

          {visibleEntries.length === 0 ? (
            <View className="rounded-2xl border border-border bg-card px-3.5 py-3">
              <Text className="text-xs text-foreground-muted">
                <T>No scratchpad notes match this filter.</T>
              </Text>
            </View>
          ) : (
            visibleEntries.map((entry) => (
              <ScratchpadEntryCard
                key={`scratchpad-entry:${entry.index}`}
                entry={entry}
                environmentId={environmentId}
                threadId={threadId}
                workspaceCwd={workspaceCwd}
              />
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}

function executionModePillTone(mode: ResolvedExecutionMode): {
  readonly pillClassName: string;
  readonly textClassName: string;
} {
  switch (mode) {
    case "native":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
    case "augmented":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-sky-600-400",
      };
    case "team":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-primary-text",
      };
    case "hybrid":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-emerald-600-400",
      };
  }
}

function reservationModeTone(
  modeDisplay: ReservationConflictModeDisplay,
  gt: ReturnType<typeof useGT>,
): StatusTone {
  if (modeDisplay.blocksWrites) {
    return {
      label: gt("Enforce"),
      pillClassName: "bg-warning",
      textClassName: "text-warning-foreground",
    };
  }
  return {
    label: gt("Advisory"),
    pillClassName: "bg-subtle",
    textClassName: "text-foreground-secondary",
  };
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  return String(tokens);
}

function AdaptiveStrategyCard(props: {
  readonly decision: AdaptiveDecisionViewModel | null;
  readonly transitions: ReadonlyArray<ExecutionModeTransitionViewModel>;
}) {
  const { decision, transitions } = props;
  const gt = useGT();
  const [showTransitions, setShowTransitions] = useState(false);

  const modeTone = decision ? executionModePillTone(decision.resolvedMode) : null;
  const reservationTone = decision ? reservationModeTone(decision.reservationMode, gt) : null;

  return (
    <View
      testID="mission-control-adaptive-strategy"
      className="gap-2 rounded-2xl border border-border bg-card px-3.5 py-3"
    >
      {decision !== null && modeTone !== null && reservationTone !== null ? (
        <>
          <View className="min-w-0 flex-row flex-wrap items-center gap-1.5">
            <StatusPill
              size="compact"
              label={decision.badgeLabel}
              pillClassName={modeTone.pillClassName}
              textClassName={modeTone.textClassName}
            />
            <StatusPill
              size="compact"
              label={decision.usageSaverLabel}
              pillClassName="bg-subtle"
              textClassName="text-foreground-secondary"
            />
            <StatusPill
              size="compact"
              label={reservationTone.label}
              pillClassName={reservationTone.pillClassName}
              textClassName={reservationTone.textClassName}
            />
          </View>

          <Text className="text-xs leading-normal text-foreground-secondary">
            {decision.rationaleSummary}
          </Text>

          {decision.activatedCapabilities.length > 0 || decision.recommendedRoles.length > 0 ? (
            <View className="min-w-0 flex-row flex-wrap items-center gap-1">
              {decision.activatedCapabilities.map((cap) => (
                <View key={`cap:${cap.id}`} className="rounded-full bg-subtle px-2 py-0.5">
                  <Text className="text-2xs font-ec-medium text-foreground-secondary">
                    {cap.label}
                  </Text>
                </View>
              ))}
              {decision.recommendedRoles.map((role) => (
                <View key={`role:${role.id}`} className="rounded-full bg-subtle px-2 py-0.5">
                  <Text className="text-2xs font-ec-medium text-primary-text">{role.label}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </>
      ) : null}

      {transitions.length > 0 ? (
        <View className={decision !== null ? "border-t border-border pt-2" : ""}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showTransitions }}
            onPress={() => setShowTransitions((prev) => !prev)}
            className="min-h-[44px] flex-row items-center justify-between gap-2 active:opacity-70"
          >
            <Text className="text-2xs font-ec-bold tabular-nums text-foreground-secondary">
              {gt(
                "{count, plural, one {{count} mode transition} other {{count} mode transitions}}",
                { count: transitions.length },
              )}
            </Text>
            <SymbolView
              name={showTransitions ? "chevron.up" : "chevron.down"}
              size={12}
              tintColorClassName="accent-icon-subtle"
            />
          </Pressable>

          {showTransitions ? (
            <View className="gap-2 pt-1">
              {transitions.map((transition) => (
                <View
                  key={`transition:${transition.transitionedAt}:${transition.headline}:${transition.rationaleSummary}`}
                  className="gap-1 rounded-xl bg-subtle px-2.5 py-2"
                >
                  <View className="min-w-0 flex-row flex-wrap items-center justify-between gap-1.5">
                    <Text className="text-2xs font-ec-bold text-foreground">
                      {transition.headline}
                    </Text>
                    <Text className="text-2xs tabular-nums text-foreground-muted">
                      {transition.transitionedAt}
                    </Text>
                  </View>
                  <Text className="text-2xs leading-normal text-foreground-secondary">
                    {transition.rationaleSummary}
                  </Text>
                  {transition.activatedCapabilities.length > 0 ||
                  transition.releasedRoles.length > 0 ? (
                    <View className="min-w-0 flex-row flex-wrap items-center gap-1 pt-0.5">
                      {transition.activatedCapabilities.map((cap) => (
                        <View key={`tr-cap:${cap.id}`} className="rounded-full bg-card px-2 py-0.5">
                          <Text className="text-2xs text-foreground-secondary">{cap.label}</Text>
                        </View>
                      ))}
                      {transition.releasedRoles.map((role) => (
                        <View
                          key={`tr-rel:${role.id}`}
                          className="rounded-full bg-card px-2 py-0.5"
                        >
                          <Text className="text-2xs text-foreground-muted">
                            {gt("Released: {role}", { role: role.label })}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ExecutionTelemetryCard(props: { readonly telemetry: ExecutionTelemetryViewModel }) {
  const { telemetry } = props;
  const gt = useGT();
  const directFlex = Math.max(0, telemetry.directPercent);
  const overheadFlex = Math.max(0, telemetry.overheadPercent);

  return (
    <View
      testID="mission-control-telemetry"
      className="gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5"
    >
      <View className="min-w-0 flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-2xs font-ec-bold uppercase text-foreground-muted">
          <T>Execution telemetry</T>
        </Text>
        <Text className="text-2xs tabular-nums text-foreground-muted">
          {gt("{duration} · {cost}", {
            duration: telemetry.formattedDuration,
            cost: telemetry.formattedCostUsd,
          })}
        </Text>
      </View>

      {directFlex + overheadFlex > 0 ? (
        <View className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle">
          {directFlex > 0 ? (
            <View className="bg-adaptive-emerald-600-400" style={{ flexGrow: directFlex }} />
          ) : null}
          {overheadFlex > 0 ? (
            <View className="bg-warning-foreground" style={{ flexGrow: overheadFlex }} />
          ) : null}
        </View>
      ) : null}

      <View className="min-w-0 flex-row flex-wrap items-center gap-x-3 gap-y-1">
        <Text className="text-2xs tabular-nums text-foreground-secondary">
          {gt("Direct: {percent}% ({tokens})", {
            percent: String(telemetry.directPercent),
            tokens: formatCompactTokens(telemetry.directTokens),
          })}
        </Text>
        <Text className="text-2xs tabular-nums text-foreground-muted">
          {gt("Overhead: {percent}% ({tokens})", {
            percent: String(telemetry.overheadPercent),
            tokens: formatCompactTokens(telemetry.coordinationOverheadTokens),
          })}
        </Text>
        {telemetry.deduplicatedReadsSaved > 0 ? (
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {gt("Saved reads: {count}", { count: String(telemetry.deduplicatedReadsSaved) })}
          </Text>
        ) : null}
        {telemetry.mcpToolCallCount > 0 ? (
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {gt("MCP calls: {count}", { count: String(telemetry.mcpToolCallCount) })}
          </Text>
        ) : null}
        {telemetry.verificationTotalCount > 0 ? (
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {gt("Checks: {passed}/{total}", {
              passed: String(telemetry.verificationPassCount),
              total: String(telemetry.verificationTotalCount),
            })}
          </Text>
        ) : null}
      </View>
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

  const conflictModeDisplay = useMemo(() => {
    const hasEnforce = props.conflicts.some(
      (conflict) => formatReservationConflictMode(conflict.reservation.mode).blocksWrites,
    );
    return formatReservationConflictMode(hasEnforce ? "enforce" : "warn");
  }, [props.conflicts]);
  const conflictModeTone = reservationModeTone(conflictModeDisplay, gt);

  const previewPaths = overlappingPaths.slice(0, 3).join(", ");
  const remainingPaths = Math.max(0, overlappingPaths.length - 3);

  return (
    <View
      testID="mission-control-reservation-conflict"
      className="gap-1.5 rounded-2xl border border-warning-border bg-warning px-3.5 py-3"
    >
      <View className="min-w-0 flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <SymbolView
            name="exclamationmark.triangle"
            size={14}
            tintColorClassName="accent-warning-foreground"
          />
          <Text className="flex-1 text-xs font-ec-bold text-warning-foreground">
            {gt(
              "{count, plural, one {{count} file reservation conflict} other {{count} file reservation conflicts}}",
              { count: overlappingPaths.length },
            )}
          </Text>
        </View>
        <StatusPill
          size="compact"
          label={conflictModeTone.label}
          pillClassName={
            conflictModeDisplay.blocksWrites ? "bg-card" : conflictModeTone.pillClassName
          }
          textClassName={conflictModeTone.textClassName}
        />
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

function executionStatusTone(
  status: ChecklistDagExecutionStatus,
  gt: ReturnType<typeof useGT>,
): StatusTone {
  switch (status) {
    case "completed":
      return {
        label: gt("Done", { $context: "mission control checklist status" }),
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-emerald-600-400",
      };
    case "in_progress":
      return {
        label: gt("In progress", { $context: "mission control checklist status" }),
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-sky-600-400",
      };
    case "ready":
      return {
        label: gt("Ready", { $context: "mission control checklist status" }),
        pillClassName: "bg-subtle",
        textClassName: "text-primary-text",
      };
    case "blocked":
      return {
        label: gt("Blocked", { $context: "mission control checklist status" }),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "failed":
      return {
        label: gt("Failed", { $context: "mission control checklist status" }),
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-rose-600-400",
      };
  }
}

function verificationEvidenceTone(
  summary: VerificationEvidenceSummary,
  gt: ReturnType<typeof useGT>,
): StatusTone | null {
  if (summary.totalCount === 0) return null;
  if (summary.status === "verified") {
    return {
      label: gt("Verified ({passed}/{total})", {
        passed: String(summary.passedCount),
        total: String(summary.totalCount),
      }),
      pillClassName: "bg-subtle",
      textClassName: "text-adaptive-emerald-600-400",
    };
  }
  if (summary.status === "failed") {
    return {
      label: gt("Checks failed ({failed}/{total})", {
        failed: String(summary.failedCount),
        total: String(summary.totalCount),
      }),
      pillClassName: "bg-subtle",
      textClassName: "text-adaptive-rose-600-400",
    };
  }
  return null;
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
  readonly node: DerivedChecklistTreeNode;
  readonly workspaceCwd: string | null;
  readonly isLast: boolean;
  readonly onToggleCollapse: (itemId: string) => void;
  readonly onOpenPinnedTaskDiff: (input: ReviewTaskPinInput) => void;
}) {
  const { node, workspaceCwd, isLast, onToggleCollapse, onOpenPinnedTaskDiff } = props;
  const { dagItem, depth, hasChildren, isCollapsed, rollup } = node;
  const gt = useGT();
  const [summaryExpanded, setSummaryExpanded] = useState(false);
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
  } = dagItem;
  const baseSha = receipt?.baseSha ?? item.baseSha ?? null;
  const scopedFiles = receipt && receipt.files.length > 0 ? receipt.files : (item.files ?? []);
  const canOpenPinnedDiff = baseSha !== null;
  const tone = executionStatusTone(executionStatus, gt);
  const { child, candidate, checkout, other } = dagItem.verificationScopes;
  const childStatus = child.summary.status;
  const checkoutStatus = checkout === null ? null : checkoutVerificationStatus(checkout);
  const evidenceTone = verificationEvidenceTone(summarizeVerificationEvidence(other), gt);
  const normalizedBreakerSummary = circuitBreakerSummary?.trim() || null;
  const distinctBlockedReason =
    blockedReason !== null &&
    (!circuitBreakerTripped ||
      normalizedBreakerSummary === null ||
      blockedReason.trim() !== normalizedBreakerSummary)
      ? blockedReason
      : null;
  const summaryLines = normalizedBreakerSummary ? normalizedBreakerSummary.split(/\r?\n/u) : [];
  const needsSummaryExpand =
    normalizedBreakerSummary !== null &&
    (summaryLines.length > 3 || normalizedBreakerSummary.length > 180);
  const shortLessonId = distilledLessonId ? distilledLessonId.trim().slice(0, 8) || null : null;

  const statusSymbol = circuitBreakerTripped
    ? "exclamationmark.shield"
    : executionStatus === "completed"
      ? "checkmark.circle.fill"
      : executionStatus === "failed"
        ? "xmark.circle.fill"
        : executionStatus === "in_progress"
          ? "circle.inset.filled"
          : executionStatus === "blocked"
            ? "clock"
            : "circle";
  const statusTint = circuitBreakerTripped
    ? "accent-adaptive-rose-600-400"
    : executionStatus === "completed"
      ? "accent-adaptive-emerald-600-400"
      : executionStatus === "failed"
        ? "accent-adaptive-rose-600-400"
        : executionStatus === "in_progress"
          ? "accent-adaptive-sky-600-400"
          : executionStatus === "blocked"
            ? "accent-warning-foreground"
            : "accent-icon-muted";

  const childLabel =
    child.summary.totalCount > 0
      ? gt("Child receipt · {status}", {
          status:
            childStatus === "verified"
              ? gt("Passed")
              : childStatus === "failed"
                ? gt("Failed")
                : gt("Partial, unverified"),
        })
      : null;
  const candidateLabel =
    candidate !== null
      ? gt("Candidate review · {status}", {
          status:
            candidate.status === "passed"
              ? gt("Passed")
              : candidate.status === "failed"
                ? gt("Failed")
                : candidate.status === "pending"
                  ? gt("Pending")
                  : gt("Stale"),
        })
      : null;
  const checkoutLabel =
    checkoutStatus !== null
      ? gt("Integrated checkout · {status}", {
          status:
            checkoutStatus === "passed"
              ? gt("Passed")
              : checkoutStatus === "failed"
                ? gt("Failed")
                : checkoutStatus === "stale"
                  ? gt("Stale")
                  : gt("Freshness unknown"),
        })
      : null;
  const otherLabel =
    evidenceTone !== null ? gt("Other checks · {status}", { status: evidenceTone.label }) : null;
  const indentPx = Math.min(depth, 3) * 14;
  const rowAccessibilityLabel = buildTaskVerificationAccessibilityLabel(
    [
      gt("Open task diff for {task}", { task: item.text }),
      tone.label,
      circuitBreakerTripped ? gt("Stopped") : null,
      verificationRetryCount > 0 ? `${gt("Retry")} ×${verificationRetryCount}` : null,
      lessonDistillationStatus === "required"
        ? "lesson:required"
        : lessonDistillationStatus === "distilled"
          ? shortLessonId
            ? `lesson:${shortLessonId}`
            : "lesson:distilled"
          : null,
    ],
    [childLabel, candidateLabel, checkoutLabel, otherLabel],
  );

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
          ? "min-w-0 flex-row items-start gap-2.5 px-3.5 py-3"
          : "min-w-0 flex-row items-start gap-2.5 border-b border-border px-3.5 py-3"
      }
      style={indentPx > 0 ? { paddingLeft: 14 + indentPx } : undefined}
    >
      <View className="flex-row items-center gap-1 pt-0.5">
        {hasChildren ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              isCollapsed
                ? gt("Expand subtasks for {task}", { task: item.text })
                : gt("Collapse subtasks for {task}", { task: item.text })
            }
            accessibilityState={{ expanded: !isCollapsed }}
            hitSlop={8}
            onPress={() => onToggleCollapse(item.id)}
            className="items-center justify-center active:opacity-70"
          >
            <SymbolView
              name={isCollapsed ? "chevron.right" : "chevron.down"}
              size={12}
              tintColorClassName="accent-icon-muted"
            />
          </Pressable>
        ) : null}
        <SymbolView name={statusSymbol} size={15} tintColorClassName={statusTint} />
      </View>
      <View className="min-w-0 flex-1 gap-1.5">
        <Text numberOfLines={3} className="text-xs font-ec-medium leading-normal text-foreground">
          {item.text}
        </Text>

        <View className="min-w-0 flex-row flex-wrap items-center gap-1.5">
          <StatusPill
            size="compact"
            label={tone.label}
            pillClassName={tone.pillClassName}
            textClassName={tone.textClassName}
          />
          {circuitBreakerTripped ? (
            <>
              <StatusPill
                size="compact"
                label={
                  consecutiveSameRootErrorCount > 0
                    ? `${gt("Stopped")} · ${consecutiveSameRootErrorCount}×`
                    : gt("Stopped")
                }
                pillClassName="bg-subtle"
                textClassName="text-adaptive-rose-600-400"
              />
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text className="font-mono text-2xs text-adaptive-rose-600-400">
                  {"circuit_breaker"}
                </Text>
              </View>
            </>
          ) : null}
          {hasChildren ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs tabular-nums text-foreground-muted">
                {gt("{done}/{total} subtasks", {
                  done: String(rollup.completed),
                  total: String(rollup.total),
                })}
              </Text>
            </View>
          ) : null}
          {[
            { scope: "child", label: childLabel },
            { scope: "candidate", label: candidateLabel },
            { scope: "checkout", label: checkoutLabel },
            { scope: "other", label: otherLabel },
          ].map(({ scope, label }) =>
            label === null ? null : (
              <Text
                key={scope}
                {...taskVerificationBadgeTextProps}
                className={`${taskVerificationBadgeTextProps.className} ${scope === "other" ? (evidenceTone?.textClassName ?? "") : "text-foreground-secondary"}`}
              >
                {label}
              </Text>
            ),
          )}
          {verificationRetryCount > 0 ? (
            <StatusPill
              size="compact"
              label={`${gt("Retry")} ×${verificationRetryCount}`}
              pillClassName={
                circuitBreakerTripped
                  ? "bg-subtle"
                  : verificationRetryCount >= 2
                    ? "bg-warning"
                    : "bg-subtle"
              }
              textClassName={
                circuitBreakerTripped
                  ? "text-adaptive-rose-600-400"
                  : verificationRetryCount >= 2
                    ? "text-warning-foreground"
                    : "text-foreground-secondary"
              }
            />
          ) : null}
          {lessonDistillationStatus === "required" ? (
            <View className="rounded-full bg-warning px-2 py-0.5">
              <Text className="font-mono text-2xs font-ec-bold text-warning-foreground">
                {"lesson:required"}
              </Text>
            </View>
          ) : lessonDistillationStatus === "distilled" ? (
            <View className="max-w-full rounded-full bg-subtle px-2 py-0.5">
              <Text
                numberOfLines={1}
                className="font-mono text-2xs font-ec-bold text-adaptive-emerald-600-400"
              >
                {shortLessonId ? `lesson:${shortLessonId}` : "lesson:distilled"}
              </Text>
            </View>
          ) : null}
          {item.owner ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs font-ec-medium text-foreground-secondary">
                {item.owner}
              </Text>
            </View>
          ) : null}
          {receipt !== null ? (
            <View className="flex-row items-center gap-1">
              <Text className="text-2xs font-ec-bold tabular-nums text-adaptive-emerald-700-300">
                +{formatDiffCount(receipt.additions)}
              </Text>
              <Text className="text-2xs font-ec-bold tabular-nums text-adaptive-rose-700-300">
                -{formatDiffCount(receipt.deletions)}
              </Text>
            </View>
          ) : null}
        </View>

        {circuitBreakerTripped && normalizedBreakerSummary !== null ? (
          <View className="min-w-0 gap-1 rounded-lg border border-border bg-subtle px-2.5 py-2">
            <Text
              numberOfLines={summaryExpanded ? undefined : 4}
              className="font-mono text-2xs leading-normal text-adaptive-rose-600-400"
            >
              {normalizedBreakerSummary}
            </Text>
            {needsSummaryExpand ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: summaryExpanded }}
                hitSlop={8}
                onPress={() => setSummaryExpanded((prev) => !prev)}
                className="self-start active:opacity-70"
              >
                <Text className="text-2xs font-ec-bold text-primary-text">
                  {summaryExpanded ? gt("Show less") : gt("Show more")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {failureReason !== null ? (
          <Text numberOfLines={2} className="text-2xs leading-normal text-adaptive-rose-600-400">
            {gt("Failed: {reason}", { reason: failureReason })}
          </Text>
        ) : null}

        {distinctBlockedReason !== null ? (
          <Text numberOfLines={2} className="text-2xs leading-normal text-warning-foreground">
            {gt("Blocked: {reason}", { reason: distinctBlockedReason })}
          </Text>
        ) : null}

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
      accessibilityLabel={rowAccessibilityLabel}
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

function epistemicBadgeClassNames(tone: EpistemicBadgeTone): {
  readonly pillClassName: string;
  readonly textClassName: string;
} {
  switch (tone) {
    case "verified":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-emerald-600-400",
      };
    case "hypothesis":
      return {
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "decision":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-primary-text",
      };
    case "constraint":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-sky-600-400",
      };
    case "danger":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-rose-600-400",
      };
    case "info":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-adaptive-sky-600-400",
      };
    case "neutral":
      return {
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}

function ScratchpadEntryCard(props: {
  readonly entry: ParsedScratchpadDisplayEntry;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceCwd: string | null;
}) {
  const { entry, environmentId, threadId, workspaceCwd } = props;
  const gt = useGT();
  const noteBody = entry.body.length > 0 ? entry.body : entry.heading === null ? entry.text : "";
  const epistemicBadge = useMemo(
    () => deriveScratchpadEpistemicBadge(entry.metadata) ?? entry.epistemicBadge,
    [entry.epistemicBadge, entry.metadata],
  );
  const badgeClasses = epistemicBadge ? epistemicBadgeClassNames(epistemicBadge.tone) : null;
  const isStale = epistemicBadge?.stale === true || entry.isStale;
  const staleReason = epistemicBadge?.staleReason ?? entry.staleReason;
  const hasHeader =
    entry.author !== null || entry.timestamp !== null || epistemicBadge !== null || isStale;

  return (
    <View className="gap-2 rounded-2xl border border-border bg-card px-3.5 py-3">
      {hasHeader ? (
        <View className="min-w-0 flex-row flex-wrap items-center justify-between gap-1.5">
          <View className="min-w-0 flex-row flex-wrap items-center gap-1.5">
            {entry.author !== null ? (
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text className="text-2xs font-ec-bold text-foreground-secondary">
                  {entry.author}
                </Text>
              </View>
            ) : null}
            {epistemicBadge !== null && badgeClasses !== null ? (
              <StatusPill
                size="compact"
                label={epistemicBadge.label}
                pillClassName={badgeClasses.pillClassName}
                textClassName={badgeClasses.textClassName}
              />
            ) : null}
            {isStale ? (
              <StatusPill
                size="compact"
                label={gt("Stale", { $context: "mission control epistemic badge" })}
                pillClassName="bg-warning"
                textClassName="text-warning-foreground"
              />
            ) : null}
          </View>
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

      {isStale && staleReason ? (
        <Text numberOfLines={2} className="text-2xs leading-normal text-warning-foreground">
          {gt("Stale: {reason}", { reason: staleReason })}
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
