import {
  ALL_BUILT_IN_AGENT_ROLES,
  EMPTY_EXECUTION_TELEMETRY_SNAPSHOT,
  SPECIALIST_AGENT_ROLE_IDS,
  type AdaptiveCapability,
  type AdaptiveExecutionDecision,
  type CheckoutEvidence,
  type CompletionReceiptSummary,
  type ExecutionMode,
  type ExecutionModeTransition,
  type ExecutionModeTransitionDirection,
  type ExecutionTelemetrySnapshot,
  type LessonDistillationStatus,
  type OrchestrationV2FileReservation,
  type OrchestrationV2FileReservationMode,
  type OrchestrationV2ThreadScratchpad,
  type OrchestrationV2ThreadScratchpadItem,
  type ReservationConflictMode,
  type ResolvedExecutionMode,
  type ReviewDiagnosticItem,
  type ReviewVerifyDiffInput,
  type ScratchpadEntryKind,
  type ScratchpadEntryMetadata,
  type ScratchpadScope,
  type SpecialistAgentRoleId,
  type TaskComplexityTier,
  type TaskRiskLevel,
  type UsageSaverMode,
  type VerificationEvidence,
  type VerificationEvidenceKind,
} from "@egresscode/contracts";
import { isWorkspaceImagePreviewPath } from "@egresscode/shared/mediaPreview";
import { isHostPath } from "@egresscode/shared/path";
import { parseScratchpad, type ScratchpadNoteEntry } from "@egresscode/shared/scratchpad";

export type ChecklistDagReadiness = "completed" | "in_progress" | "ready" | "blocked";
export type ChecklistDagExecutionStatus =
  | "completed"
  | "in_progress"
  | "ready"
  | "blocked"
  | "failed";

export type VerificationEvidenceBadgeStatus = "verified" | "failed" | "unverified";

export interface VerificationEvidenceSummary {
  readonly status: VerificationEvidenceBadgeStatus;
  readonly label: string;
  readonly totalCount: number;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly kinds: ReadonlyArray<VerificationEvidenceKind>;
  readonly latestRecordedAt: string | null;
}

export interface ChecklistChildRollup {
  readonly total: number;
  readonly completed: number;
  readonly inProgress: number;
  readonly ready: number;
  readonly blocked: number;
  readonly failed: number;
  readonly verified: number;
  readonly failedVerification: number;
  readonly unverified: number;
}

export interface DerivedChecklistDagItem {
  readonly item: OrchestrationV2ThreadScratchpadItem;
  readonly readiness: ChecklistDagReadiness;
  readonly executionStatus: ChecklistDagExecutionStatus;
  readonly blockingIds: ReadonlyArray<string>;
  readonly satisfiedIds: ReadonlyArray<string>;
  readonly receipt: CompletionReceiptSummary | null;
  readonly parentId: string | null;
  readonly discoveredFromId: string | null;
  readonly depth: number;
  readonly childIds: ReadonlyArray<string>;
  readonly childRollup: ChecklistChildRollup;
  readonly blockedReason: string | null;
  readonly failureReason: string | null;
  readonly verificationSummary: VerificationEvidenceSummary;
  readonly verificationScopes: ReturnType<typeof deriveVerificationScopes>;
  readonly verificationRetryCount: number;
  readonly consecutiveSameRootErrorCount: number;
  readonly lastRootErrorSignature: string | null;
  readonly circuitBreakerTripped: boolean;
  readonly circuitBreakerSummary: string | null;
  readonly lessonDistillationStatus: LessonDistillationStatus;
  readonly distilledLessonId: string | null;
}

export interface DerivedChecklistTreeNode {
  readonly dagItem: DerivedChecklistDagItem;
  readonly depth: number;
  readonly isCollapsed: boolean;
  readonly hasChildren: boolean;
  readonly children: ReadonlyArray<DerivedChecklistTreeNode>;
  readonly rollup: ChecklistChildRollup;
}

/**
 * Summarizes verification evidence attached to a checklist item (falling back to
 * its linked completion receipt when explicit evidence entries are absent).
 */
export function summarizeVerificationEvidence(
  evidence?: ReadonlyArray<VerificationEvidence> | null | undefined,
  receipt?: CompletionReceiptSummary | null | undefined,
): VerificationEvidenceSummary {
  if (evidence !== undefined && evidence !== null && evidence.length > 0) {
    let passedCount = 0;
    let failedCount = 0;
    const kinds: VerificationEvidenceKind[] = [];
    let latestRecordedAt: string | null = null;
    for (const entry of evidence) {
      if (entry.passed) passedCount += 1;
      else failedCount += 1;
      if (!kinds.includes(entry.kind)) kinds.push(entry.kind);
      if (latestRecordedAt === null || entry.recordedAt > latestRecordedAt) {
        latestRecordedAt = entry.recordedAt;
      }
    }
    const totalCount = evidence.length;
    if (failedCount > 0) {
      const label =
        passedCount > 0
          ? `${passedCount}/${totalCount} verified, ${failedCount} failed`
          : failedCount === 1
            ? "1 check failed"
            : `${failedCount} checks failed`;
      return {
        status: "failed",
        label,
        totalCount,
        passedCount,
        failedCount,
        kinds,
        latestRecordedAt,
      };
    }
    return {
      status: "verified",
      label: passedCount === 1 ? "1 check verified" : `${passedCount} checks verified`,
      totalCount,
      passedCount,
      failedCount: 0,
      kinds,
      latestRecordedAt,
    };
  }

  if (receipt !== undefined && receipt !== null) {
    const passedChecks = receipt.checks.filter((check) => check.exitCode === 0).length;
    const failedChecks = receipt.checks.length - passedChecks;
    const totalCount = Math.max(1, receipt.checks.length);
    if (receipt.status === "passed") {
      return {
        status: "verified",
        label: "Receipt verified",
        totalCount,
        passedCount: Math.max(1, passedChecks),
        failedCount: 0,
        kinds: ["completion_receipt"],
        latestRecordedAt: receipt.completedAt,
      };
    }
    return {
      status: receipt.status === "partial" ? "unverified" : "failed",
      label: receipt.status === "partial" ? "Receipt partial" : "Receipt failed",
      totalCount,
      passedCount: passedChecks,
      failedCount: receipt.status === "partial" ? 0 : Math.max(1, failedChecks),
      kinds: ["completion_receipt"],
      latestRecordedAt: receipt.completedAt,
    };
  }

  return {
    status: "unverified",
    label: "Unverified",
    totalCount: 0,
    passedCount: 0,
    failedCount: 0,
    kinds: [],
    latestRecordedAt: null,
  };
}

export function isHistoricalReceiptCheck(
  check: CompletionReceiptSummary["checks"][number],
  finalEditEpoch: number,
): boolean {
  return finalEditEpoch > 0 && (check.editEpoch === undefined || check.editEpoch < finalEditEpoch);
}

export function deriveVerificationScopes(
  item: OrchestrationV2ThreadScratchpadItem,
  receipt?: CompletionReceiptSummary | null,
) {
  const finalEditEpoch = receipt?.finalEditEpoch ?? 0;
  const checks =
    receipt?.checks.filter((check) => !isHistoricalReceiptCheck(check, finalEditEpoch)) ?? [];
  const historicalChecks =
    receipt?.checks.filter((check) => isHistoricalReceiptCheck(check, finalEditEpoch)) ?? [];
  const evidence = item.verificationEvidence ?? [];
  const legacyReceipt = evidence.reduce<VerificationEvidence | undefined>((latest, entry) => {
    if (entry.kind !== "completion_receipt" || entry.candidateReceiptId !== undefined)
      return latest;
    return prefersImplementationEvidence(
      entry.verifierRole,
      entry.recordedAt,
      latest && { role: latest.verifierRole, timestamp: latest.recordedAt },
    )
      ? entry
      : latest;
  }, undefined);
  const legacySummary = summarizeVerificationEvidence(legacyReceipt ? [legacyReceipt] : undefined);
  // The server's legacy entry encodes partial status in its generated summary.
  const legacyPartial =
    legacyReceipt?.passed === false &&
    legacyReceipt.summary.startsWith(`Completion receipt ${legacyReceipt.receiptId} (partial):`);
  return {
    child: {
      summary: receipt
        ? summarizeVerificationEvidence(undefined, { ...receipt, checks })
        : legacyPartial
          ? {
              ...legacySummary,
              status: "unverified" as const,
              label: "Receipt partial",
              failedCount: 0,
            }
          : legacySummary,
      checks,
      historicalChecks,
    },
    candidate: item.candidateReview ?? null,
    checkout: item.checkoutEvidence ?? null,
    other: evidence.filter(
      (entry) => entry.kind !== "completion_receipt" && entry.candidateReceiptId === undefined,
    ),
  };
}

export function checkoutVerificationStatus(evidence: CheckoutEvidence) {
  return evidence.outcome === "failed" || evidence.freshness === "current"
    ? evidence.outcome
    : evidence.freshness;
}

const IMPLEMENTATION_RECEIPT_ROLES = new Set([
  "implementation",
  "coder",
  "implementer",
  "debugger",
  "test-engineer",
  "performance-specialist",
  "integration-specialist",
]);

function receiptTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? -Infinity : parsed;
}

function prefersImplementationEvidence(
  role: string | undefined,
  timestamp: string,
  previous?: { role: string | undefined; timestamp: string },
): boolean {
  const normalizedRole = role?.trim().toLowerCase();
  if (normalizedRole && !IMPLEMENTATION_RECEIPT_ROLES.has(normalizedRole)) return false;
  if (!previous) return true;
  const hasRole = Boolean(normalizedRole);
  const previousHasRole = Boolean(previous.role?.trim());
  return hasRole === previousHasRole
    ? receiptTimestamp(timestamp) > receiptTimestamp(previous.timestamp)
    : hasRole;
}

export function latestImplementationReceipts(
  receipts: ReadonlyArray<CompletionReceiptSummary> = [],
): ReadonlyMap<string, CompletionReceiptSummary> {
  const byItemId = new Map<string, CompletionReceiptSummary>();
  for (const receipt of receipts) {
    if (receipt.checklistItemId === undefined) continue;
    const previous = byItemId.get(receipt.checklistItemId);
    if (
      prefersImplementationEvidence(
        receipt.ownerRole,
        receipt.completedAt,
        previous && { role: previous.ownerRole, timestamp: previous.completedAt },
      )
    ) {
      byItemId.set(receipt.checklistItemId, receipt);
    }
  }
  return byItemId;
}

export function buildTaskPinVerificationInput(
  cwd: string,
  pin: {
    readonly checklistItemId: string;
    readonly baseSha: string;
    readonly verifyCmd?: string | null;
    readonly files: ReadonlyArray<string>;
    readonly includeAllWorkspaceFiles: boolean;
  },
  storedItem?: Pick<OrchestrationV2ThreadScratchpadItem, "id" | "baseSha" | "verifyCmd">,
): Omit<ReviewVerifyDiffInput, "runId" | "threadId"> {
  const scopedOnly = !pin.includeAllWorkspaceFiles;
  const verifyCmd = pin.verifyCmd?.trim();
  const useStoredPin =
    !scopedOnly &&
    storedItem?.id === pin.checklistItemId &&
    storedItem.baseSha === pin.baseSha &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(pin.baseSha) &&
    Boolean(verifyCmd) &&
    storedItem.verifyCmd?.trim() === verifyCmd;
  return {
    cwd,
    scopedOnly,
    ...(pin.checklistItemId ? { checklistItemId: pin.checklistItemId } : {}),
    ...(useStoredPin ? {} : { baseRef: pin.baseSha, ...(verifyCmd ? { verifyCmd } : {}) }),
    ...(scopedOnly && pin.files.length > 0 ? { paths: pin.files.slice(0, 200) } : {}),
  };
}

function summarizeVerificationScopes(
  scopes: ReturnType<typeof deriveVerificationScopes>,
): VerificationEvidenceSummary {
  const other = summarizeVerificationEvidence(scopes.other);
  const summaries = [scopes.child.summary, other].filter((summary) => summary.totalCount > 0);
  const revisionScopes = [
    scopes.candidate && {
      status: scopes.candidate.status,
      recordedAt: null,
    },
    scopes.checkout && {
      status: checkoutVerificationStatus(scopes.checkout),
      recordedAt: scopes.checkout.recordedAt,
    },
  ];
  for (const scope of revisionScopes) {
    if (!scope) continue;
    const status =
      scope.status === "passed" ? "verified" : scope.status === "failed" ? "failed" : "unverified";
    summaries.push({
      status,
      label: status === "verified" ? "Verified" : status === "failed" ? "Failed" : "Unverified",
      totalCount: 1,
      passedCount: Number(status === "verified"),
      failedCount: Number(status === "failed"),
      kinds: [],
      latestRecordedAt: scope.recordedAt,
    });
  }
  if (summaries.length <= 1) return summaries[0] ?? other;
  const status = summaries.some((summary) => summary.status === "failed")
    ? "failed"
    : summaries.every((summary) => summary.status === "verified")
      ? "verified"
      : "unverified";
  return {
    status,
    label: status === "verified" ? "Verified" : status === "failed" ? "Failed" : "Unverified",
    totalCount: summaries.reduce((total, summary) => total + summary.totalCount, 0),
    passedCount: summaries.reduce((total, summary) => total + summary.passedCount, 0),
    failedCount: summaries.reduce((total, summary) => total + summary.failedCount, 0),
    kinds: [...new Set(summaries.flatMap((summary) => summary.kinds))],
    latestRecordedAt:
      summaries
        .flatMap((summary) => summary.latestRecordedAt ?? [])
        .sort()
        .at(-1) ?? null,
  };
}

const EMPTY_CHILD_ROLLUP: ChecklistChildRollup = {
  total: 0,
  completed: 0,
  inProgress: 0,
  ready: 0,
  blocked: 0,
  failed: 0,
  verified: 0,
  failedVerification: 0,
  unverified: 0,
};

function computeParentDepth(
  itemId: string,
  itemsById: ReadonlyMap<string, OrchestrationV2ThreadScratchpadItem>,
): number {
  let depth = 0;
  let current = itemsById.get(itemId);
  const visited = new Set<string>([itemId]);
  while (current?.parentId !== undefined) {
    const parentId = current.parentId;
    if (visited.has(parentId) || !itemsById.has(parentId)) {
      break;
    }
    visited.add(parentId);
    depth += 1;
    current = itemsById.get(parentId);
  }
  return depth;
}

/**
 * Resolves each checklist item's dependency DAG state, parent-child hierarchy,
 * blocked/failed statuses, and verification evidence summary. A dependency whose
 * id is no longer present in the checklist (e.g. removed by a completed-only clear)
 * counts as satisfied, matching the server's `validateChecklistDependencies` semantics.
 */
export function deriveChecklistDagState(
  items: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>,
  receipts: ReadonlyArray<CompletionReceiptSummary> = [],
): ReadonlyArray<DerivedChecklistDagItem> {
  const itemsById = new Map<string, OrchestrationV2ThreadScratchpadItem>();
  for (const item of items) {
    itemsById.set(item.id, item);
  }
  const receiptsByItemId = latestImplementationReceipts(receipts);

  const childrenByParentId = new Map<string, string[]>();
  for (const item of items) {
    const parentId = item.parentId;
    if (parentId === undefined || parentId === item.id || !itemsById.has(parentId)) {
      continue;
    }
    const siblings = childrenByParentId.get(parentId);
    if (siblings === undefined) {
      childrenByParentId.set(parentId, [item.id]);
    } else {
      siblings.push(item.id);
    }
  }

  const preliminary = items.map((item) => {
    const blockingIds: Array<string> = [];
    const satisfiedIds: Array<string> = [];
    for (const dependencyId of item.dependsOn ?? []) {
      const dependency = itemsById.get(dependencyId);
      if (dependency === undefined) continue;
      if (dependency.status === "completed") satisfiedIds.push(dependencyId);
      else blockingIds.push(dependencyId);
    }
    const circuitBreakerTripped = item.circuitBreakerTripped === true;
    const circuitBreakerSummary =
      item.circuitBreakerSummary !== undefined && item.circuitBreakerSummary.trim().length > 0
        ? item.circuitBreakerSummary
        : null;
    const verificationRetryCount = item.verificationRetryCount ?? 0;
    const consecutiveSameRootErrorCount = item.consecutiveSameRootErrorCount ?? 0;
    const lastRootErrorSignature =
      item.lastRootErrorSignature !== undefined && item.lastRootErrorSignature.trim().length > 0
        ? item.lastRootErrorSignature
        : null;
    const distilledLessonId =
      item.distilledLessonId !== undefined && item.distilledLessonId.trim().length > 0
        ? item.distilledLessonId
        : null;
    const lessonDistillationStatus: LessonDistillationStatus =
      item.lessonDistillationStatus ??
      (distilledLessonId !== null
        ? "distilled"
        : verificationRetryCount > 1
          ? "required"
          : "not_required");
    const executionStatus: ChecklistDagExecutionStatus = circuitBreakerTripped
      ? "blocked"
      : item.status === "completed"
        ? "completed"
        : item.status === "failed"
          ? "failed"
          : item.status === "blocked"
            ? "blocked"
            : item.status === "in_progress"
              ? "in_progress"
              : blockingIds.length === 0
                ? "ready"
                : "blocked";
    const readiness: ChecklistDagReadiness = circuitBreakerTripped
      ? "blocked"
      : executionStatus === "failed"
        ? "blocked"
        : executionStatus;
    const explicitBlockedReason =
      item.blockedReason !== undefined && item.blockedReason.trim().length > 0
        ? item.blockedReason
        : null;
    const blockedReason =
      explicitBlockedReason ?? (circuitBreakerTripped ? circuitBreakerSummary : null);
    const receipt = receiptsByItemId.get(item.id) ?? null;
    const verificationScopes = deriveVerificationScopes(item, receipt);
    const verificationSummary = summarizeVerificationScopes(verificationScopes);
    const validParentId =
      item.parentId !== undefined && item.parentId !== item.id && itemsById.has(item.parentId)
        ? item.parentId
        : null;
    return {
      item,
      readiness,
      executionStatus,
      blockingIds,
      satisfiedIds,
      receipt,
      parentId: validParentId,
      discoveredFromId: item.discoveredFromId ?? null,
      depth: computeParentDepth(item.id, itemsById),
      childIds: childrenByParentId.get(item.id) ?? [],
      blockedReason,
      failureReason: item.failureReason ?? null,
      verificationSummary,
      verificationScopes,
      verificationRetryCount,
      consecutiveSameRootErrorCount,
      lastRootErrorSignature,
      circuitBreakerTripped,
      circuitBreakerSummary,
      lessonDistillationStatus,
      distilledLessonId,
    };
  });

  const preliminaryById = new Map(preliminary.map((entry) => [entry.item.id, entry] as const));

  const computeRollup = (rootId: string): ChecklistChildRollup => {
    const directChildren = childrenByParentId.get(rootId);
    if (directChildren === undefined || directChildren.length === 0) {
      return EMPTY_CHILD_ROLLUP;
    }
    let total = 0;
    let completed = 0;
    let inProgress = 0;
    let ready = 0;
    let blocked = 0;
    let failed = 0;
    let verified = 0;
    let failedVerification = 0;
    let unverified = 0;
    const visited = new Set<string>([rootId]);
    const stack = [...directChildren];
    while (stack.length > 0) {
      const childId = stack.pop()!;
      if (visited.has(childId)) continue;
      visited.add(childId);
      const child = preliminaryById.get(childId);
      if (child === undefined) continue;
      total += 1;
      if (child.executionStatus === "completed") completed += 1;
      else if (child.executionStatus === "in_progress") inProgress += 1;
      else if (child.executionStatus === "ready") ready += 1;
      else if (child.executionStatus === "failed") failed += 1;
      else blocked += 1;

      if (child.verificationSummary.status === "verified") verified += 1;
      else if (child.verificationSummary.status === "failed") failedVerification += 1;
      else unverified += 1;

      const grandchildren = childrenByParentId.get(childId);
      if (grandchildren !== undefined) {
        for (const grandchildId of grandchildren) {
          if (!visited.has(grandchildId)) stack.push(grandchildId);
        }
      }
    }
    return {
      total,
      completed,
      inProgress,
      ready,
      blocked,
      failed,
      verified,
      failedVerification,
      unverified,
    };
  };

  return preliminary.map((entry) => ({
    ...entry,
    childRollup: computeRollup(entry.item.id),
  }));
}

/**
 * Builds a cycle-safe hierarchical checklist tree from derived DAG items,
 * honoring collapsed parent IDs while keeping child rollups attached to each node.
 */
export function buildChecklistHierarchyTree(
  derivedItems: ReadonlyArray<DerivedChecklistDagItem>,
  options?: {
    readonly collapsedParentIds?: ReadonlySet<string> | ReadonlyArray<string> | undefined;
  },
): ReadonlyArray<DerivedChecklistTreeNode> {
  const collapsedSet =
    options?.collapsedParentIds === undefined
      ? new Set<string>()
      : options.collapsedParentIds instanceof Set
        ? options.collapsedParentIds
        : new Set(options.collapsedParentIds);

  const byId = new Map(derivedItems.map((entry) => [entry.item.id, entry] as const));
  const attached = new Set<string>();

  const buildNode = (
    entry: DerivedChecklistDagItem,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): DerivedChecklistTreeNode => {
    attached.add(entry.item.id);
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(entry.item.id);
    const children: DerivedChecklistTreeNode[] = [];
    for (const childId of entry.childIds) {
      if (nextAncestors.has(childId)) continue;
      const childEntry = byId.get(childId);
      if (childEntry === undefined) continue;
      children.push(buildNode(childEntry, depth + 1, nextAncestors));
    }
    const hasChildren = children.length > 0;
    return {
      dagItem: entry,
      depth,
      isCollapsed: hasChildren && collapsedSet.has(entry.item.id),
      hasChildren,
      children,
      rollup: entry.childRollup,
    };
  };

  const roots: DerivedChecklistTreeNode[] = [];
  for (const entry of derivedItems) {
    if (entry.parentId === null || !byId.has(entry.parentId)) {
      roots.push(buildNode(entry, 0, new Set()));
    }
  }
  // Ensure any cyclic component still renders as a top-level entry instead of vanishing.
  for (const entry of derivedItems) {
    if (!attached.has(entry.item.id)) {
      roots.push(buildNode(entry, 0, new Set()));
    }
  }
  return roots;
}

/** Flattens a hierarchical checklist tree in display order, omitting children of collapsed nodes. */
export function flattenVisibleChecklistTree(
  tree: ReadonlyArray<DerivedChecklistTreeNode>,
): ReadonlyArray<DerivedChecklistTreeNode> {
  const visible: DerivedChecklistTreeNode[] = [];
  const visit = (nodes: ReadonlyArray<DerivedChecklistTreeNode>) => {
    for (const node of nodes) {
      visible.push(node);
      if (!node.isCollapsed && node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(tree);
  return visible;
}

export interface ReservationConflictModeDisplay {
  readonly mode: ReservationConflictMode;
  readonly label: string;
  readonly description: string;
  readonly blocksWrites: boolean;
}

/**
 * Formats either an adaptive `ReservationConflictMode` (`"warn" | "enforce"`) or a
 * wire `OrchestrationV2FileReservationMode` (`"warn" | "block"`) for Mission Control UI.
 */
export function formatReservationConflictMode(
  mode: ReservationConflictMode | OrchestrationV2FileReservationMode,
): ReservationConflictModeDisplay {
  if (mode === "enforce" || mode === "block") {
    return {
      mode: "enforce",
      label: "Enforce",
      description: "Blocks overlapping writes to files reserved by another thread.",
      blocksWrites: true,
    };
  }
  return {
    mode: "warn",
    label: "Warn",
    description: "Warns on overlapping file reservations without blocking writes.",
    blocksWrites: false,
  };
}

export interface ReservationConflictSummary {
  readonly reservation: OrchestrationV2FileReservation;
  readonly overlappingReservationIds: ReadonlyArray<string>;
  readonly overlappingPaths: ReadonlyArray<string>;
  readonly conflictMode: ReservationConflictMode;
  readonly isEnforced: boolean;
}

/**
 * Pairs still-held reservations (never `releasedAt`) owned by different threads that
 * claim at least one identical file path, grouped per reservation.
 */
export function summarizeReservationConflicts(
  reservations: ReadonlyArray<OrchestrationV2FileReservation>,
): ReadonlyArray<ReservationConflictSummary> {
  const held = reservations.filter((reservation) => reservation.releasedAt === null);
  const overlaps = new Map<string, { ids: Array<string>; paths: Array<string> }>();
  const recordOverlap = (reservationId: string, otherId: string, paths: ReadonlyArray<string>) => {
    let entry = overlaps.get(reservationId);
    if (entry === undefined) {
      entry = { ids: [], paths: [] };
      overlaps.set(reservationId, entry);
    }
    if (!entry.ids.includes(otherId)) entry.ids.push(otherId);
    for (const path of paths) {
      if (!entry.paths.includes(path)) entry.paths.push(path);
    }
  };
  for (let first = 0; first < held.length; first += 1) {
    for (let second = first + 1; second < held.length; second += 1) {
      const a = held[first]!;
      const b = held[second]!;
      if (a.id === b.id || a.ownerThreadId === b.ownerThreadId) continue;
      const shared = a.files.filter((file) => b.files.includes(file));
      if (shared.length === 0) continue;
      recordOverlap(a.id, b.id, shared);
      recordOverlap(b.id, a.id, shared);
    }
  }
  return held
    .filter((reservation) => overlaps.has(reservation.id))
    .map((reservation) => {
      const entry = overlaps.get(reservation.id)!;
      const modeDisplay = formatReservationConflictMode(reservation.mode);
      return {
        reservation,
        overlappingReservationIds: entry.ids,
        overlappingPaths: entry.paths,
        conflictMode: modeDisplay.mode,
        isEnforced: modeDisplay.blocksWrites,
      };
    });
}

export type ExtractedVisualSnapshot =
  | {
      readonly kind: "attachment";
      readonly attachmentId: string;
      readonly sourceKind: "workbench" | "html_preview" | "preview_snapshot" | "attachment";
      readonly title: string;
      readonly width?: number;
      readonly height?: number;
    }
  | {
      readonly kind: "workspace-file";
      readonly path: string;
      readonly title: string;
    }
  | {
      readonly kind: "unsupported-local-path";
      readonly rawPath: string;
      readonly title: string;
    };

const SNAPSHOT_MARKER_REGEX = /<!--\s*ec-snapshot:v1(?<attrs>[^>]*)-->/gu;
const SNAPSHOT_ATTR_REGEX = /(?<key>[a-zA-Z][a-zA-Z0-9-]*)\s*=\s*"(?<value>(?:[^"\\]|\\.)*)"/gu;
const MARKDOWN_IMAGE_REGEX =
  /!\[(?<alt>[^\]\r\n]*)\]\(\s*(?:<(?<angled>[^>\r\n]+)>|(?<plain>[^)\r\n\s]+))[^)\r\n]*\)/gu;
const ATTACHMENT_URI_PREFIX = "attachment:";
const FILE_URI_PREFIX_REGEX = /^file:(?:\/\/)?/iu;
const SNAPSHOT_MARKER_SOURCE_KINDS = new Set(["workbench", "html_preview", "preview_snapshot"]);

function snapshotTitle(value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? "Snapshot" : trimmed;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function unescapeMarkerAttr(value: string): string {
  return value.replace(/\\(["\\])/gu, "$1");
}

function parseSnapshotMarkerAttributes(attrs: string): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const match of attrs.matchAll(SNAPSHOT_ATTR_REGEX)) {
    const key = match.groups?.key;
    const value = match.groups?.value;
    if (key === undefined || value === undefined) continue;
    parsed.set(key.toLowerCase(), unescapeMarkerAttr(value));
  }
  return parsed;
}

function classifyImageTarget(target: string, title: string): ExtractedVisualSnapshot | null {
  const trimmed = target.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.toLowerCase().startsWith(ATTACHMENT_URI_PREFIX)) {
    const attachmentId = trimmed.slice(ATTACHMENT_URI_PREFIX.length).trim();
    if (attachmentId.length === 0) return null;
    return { kind: "attachment", attachmentId, sourceKind: "attachment", title };
  }
  if (FILE_URI_PREFIX_REGEX.test(trimmed) || isHostPath(trimmed)) {
    return { kind: "unsupported-local-path", rawPath: trimmed, title };
  }
  if (isWorkspaceImagePreviewPath(trimmed)) {
    return { kind: "workspace-file", path: trimmed, title };
  }
  return null;
}

/**
 * Extracts renderable snapshot references from scratchpad note text: structured
 * `ec-snapshot:v1` markers, `attachment:` image targets, and workspace-relative image
 * links. Raw local disk paths (`C:\...`, `/Users/...`, `/home/...`, `file://...`)
 * yield `unsupported-local-path` entries so they never reach an `<img src>`.
 */
export function extractVisualSnapshots(noteText: string): ReadonlyArray<ExtractedVisualSnapshot> {
  const snapshots: Array<ExtractedVisualSnapshot> = [];
  const seen = new Set<string>();
  const pushUnique = (key: string, snapshot: ExtractedVisualSnapshot) => {
    if (seen.has(key)) return;
    seen.add(key);
    snapshots.push(snapshot);
  };

  for (const match of noteText.matchAll(SNAPSHOT_MARKER_REGEX)) {
    const attrs = parseSnapshotMarkerAttributes(match.groups?.attrs ?? "");
    const attachmentId = attrs.get("attachmentid")?.trim();
    if (attachmentId === undefined || attachmentId.length === 0) continue;
    const kindAttr = attrs.get("kind");
    const sourceKind =
      kindAttr !== undefined && SNAPSHOT_MARKER_SOURCE_KINDS.has(kindAttr)
        ? (kindAttr as "workbench" | "html_preview" | "preview_snapshot")
        : "attachment";
    const width = parsePositiveInt(attrs.get("width"));
    const height = parsePositiveInt(attrs.get("height"));
    const snapshot: ExtractedVisualSnapshot = {
      kind: "attachment",
      attachmentId,
      sourceKind,
      title: snapshotTitle(attrs.get("title")),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    };
    pushUnique(`attachment:${attachmentId}`, snapshot);
  }

  for (const match of noteText.matchAll(MARKDOWN_IMAGE_REGEX)) {
    const target = match.groups?.angled ?? match.groups?.plain;
    if (target === undefined) continue;
    const snapshot = classifyImageTarget(target, snapshotTitle(match.groups?.alt));
    if (snapshot === null) continue;
    const key =
      snapshot.kind === "attachment"
        ? `attachment:${snapshot.attachmentId}`
        : snapshot.kind === "workspace-file"
          ? `workspace-file:${snapshot.path}`
          : `unsupported-local-path:${snapshot.rawPath}`;
    pushUnique(key, snapshot);
  }

  return snapshots;
}

export type EpistemicBadgeTone =
  | "verified"
  | "hypothesis"
  | "decision"
  | "constraint"
  | "danger"
  | "info"
  | "neutral";

export interface ScratchpadEpistemicBadge {
  readonly kind: ScratchpadEntryKind;
  readonly label: string;
  readonly tone: EpistemicBadgeTone;
  readonly verified: boolean;
  readonly confidence: number | null;
  readonly stale: boolean;
  readonly staleReason: string | null;
}

const SCRATCHPAD_KIND_DISPLAY: Readonly<
  Record<ScratchpadEntryKind, { readonly label: string; readonly tone: EpistemicBadgeTone }>
> = {
  verified_fact: { label: "Verified", tone: "verified" },
  hypothesis: { label: "Hypothesis", tone: "hypothesis" },
  decision: { label: "Decision", tone: "decision" },
  constraint: { label: "Constraint", tone: "constraint" },
  file_ref: { label: "File reference", tone: "neutral" },
  unresolved_problem: { label: "Unresolved", tone: "danger" },
  dependency: { label: "Dependency", tone: "neutral" },
  failed_approach: { label: "Failed approach", tone: "danger" },
  checkpoint: { label: "Checkpoint", tone: "info" },
  handoff: { label: "Handoff", tone: "info" },
  note: { label: "Note", tone: "neutral" },
};

/** Derives a structured epistemic badge and staleness state from scratchpad entry metadata. */
export function deriveScratchpadEpistemicBadge(
  metadata: ScratchpadEntryMetadata | null | undefined,
  nowMs?: number | undefined,
): ScratchpadEpistemicBadge | null {
  if (metadata === null || metadata === undefined) return null;
  const display = SCRATCHPAD_KIND_DISPLAY[metadata.kind];
  const expiresAtMs =
    metadata.expiresAt !== undefined ? Date.parse(metadata.expiresAt) : Number.NaN;
  const expired = nowMs !== undefined && Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs;
  const stale = metadata.stale === true || expired;
  const staleReason = metadata.staleReason ?? (expired ? "Entry expired" : null);
  return {
    kind: metadata.kind,
    label: display.label,
    tone: display.tone,
    verified: metadata.verified || metadata.kind === "verified_fact",
    confidence: metadata.confidence ?? null,
    stale,
    staleReason,
  };
}

export interface ParsedScratchpadDisplayEntry {
  readonly index: number;
  readonly author: string | null;
  readonly heading: string | null;
  readonly timestamp: string | null;
  readonly body: string;
  readonly text: string;
  readonly snapshots: ReadonlyArray<ExtractedVisualSnapshot>;
  readonly metadata: ScratchpadEntryMetadata | null;
  readonly epistemicBadge: ScratchpadEpistemicBadge | null;
  readonly isStale: boolean;
  readonly staleReason: string | null;
  readonly scope: ScratchpadScope | null;
  readonly root: string | null;
}

const LEADING_HEADING_REGEX = /^#{1,4}\s+(?<heading>.+?)\s*$/u;
const LEADING_AUTHOR_BRACKET_REGEX = /^\[[^\]\r\n]{1,64}\]\s*(?<rest>[\s\S]*)$/u;

function extractEntryHeading(text: string): { heading: string | null; body: string } {
  const trimmed = text.trim();
  const lineBreak = trimmed.indexOf("\n");
  const firstLine = (lineBreak === -1 ? trimmed : trimmed.slice(0, lineBreak)).trim();
  const headingMatch = LEADING_HEADING_REGEX.exec(firstLine);
  const rawHeading = headingMatch?.groups?.heading;
  if (rawHeading === undefined) return { heading: null, body: trimmed };
  let heading = rawHeading.trim();
  const bracketMatch = LEADING_AUTHOR_BRACKET_REGEX.exec(heading);
  if (bracketMatch?.groups?.rest !== undefined) {
    const rest = bracketMatch.groups.rest.trim();
    if (rest.length > 0) heading = rest;
  }
  const body = (lineBreak === -1 ? "" : trimmed.slice(lineBreak + 1)).trim();
  return { heading: heading.length === 0 ? null : heading, body };
}

function toDisplayEntry(
  index: number,
  entry: {
    readonly text: string;
    readonly timestamp?: string | undefined;
    readonly author?: string | undefined;
    readonly heading?: string | undefined;
    readonly metadata?: ScratchpadEntryMetadata | undefined;
  },
  nowMs?: number | undefined,
): ParsedScratchpadDisplayEntry {
  const text = entry.text.trim();
  const derived = extractEntryHeading(text);
  const metadata = entry.metadata ?? null;
  const epistemicBadge = deriveScratchpadEpistemicBadge(metadata, nowMs);
  return {
    index,
    author: entry.author ?? null,
    heading: entry.heading ?? derived.heading,
    timestamp: entry.timestamp ?? null,
    body: derived.body,
    text,
    snapshots: extractVisualSnapshots(text),
    metadata,
    epistemicBadge,
    isStale: epistemicBadge?.stale ?? false,
    staleReason: epistemicBadge?.staleReason ?? null,
    scope: metadata?.scope ?? null,
    root: metadata?.root ?? null,
  };
}

/**
 * Turns a scratchpad payload into display-ready entries. Server-parsed `entries`
 * win when present; otherwise the joined `notes` markdown is parsed client-side,
 * including legacy un-marked blocks.
 */
export function normalizeScratchpadEntries(
  scratchpad: Pick<OrchestrationV2ThreadScratchpad, "notes" | "entries">,
  options?: { readonly nowMs?: number | undefined },
): ReadonlyArray<ParsedScratchpadDisplayEntry> {
  if (scratchpad.entries !== undefined) {
    return scratchpad.entries.map((entry, index) => toDisplayEntry(index, entry, options?.nowMs));
  }
  return parseScratchpad(scratchpad.notes).entries.map((entry: ScratchpadNoteEntry, index) =>
    toDisplayEntry(index, entry, options?.nowMs),
  );
}

export interface ScratchpadEntryFilter {
  readonly author?: string | null | undefined;
  readonly query?: string | undefined;
  readonly kinds?: ReadonlyArray<ScratchpadEntryKind> | null | undefined;
  readonly scopes?: ReadonlyArray<ScratchpadScope> | null | undefined;
  readonly root?: string | null | undefined;
  readonly verifiedOnly?: boolean | undefined;
  readonly epistemicStatus?: "all" | "verified" | "hypothesis" | "unverified" | undefined;
  readonly includeStale?: boolean | undefined;
  readonly staleOnly?: boolean | undefined;
  readonly tag?: string | null | undefined;
}

function normalizeRootPath(value: string): string {
  const normalized = value.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  return /^[A-Za-z]:\//u.test(normalized) ? normalized.toLowerCase() : normalized;
}

/**
 * Filters scratchpad entries by author, substring query, epistemic kind, scope,
 * workspace root, verification status, staleness, and tag. Empty filters return
 * the input unchanged.
 */
export function filterScratchpadEntries(
  entries: ReadonlyArray<ParsedScratchpadDisplayEntry>,
  filter: ScratchpadEntryFilter,
): ReadonlyArray<ParsedScratchpadDisplayEntry> {
  const author = filter.author?.trim().toLowerCase() || null;
  const query = filter.query?.trim().toLowerCase() ?? "";
  const kinds = filter.kinds && filter.kinds.length > 0 ? new Set(filter.kinds) : null;
  const scopes = filter.scopes && filter.scopes.length > 0 ? new Set(filter.scopes) : null;
  const root = filter.root?.trim() ? normalizeRootPath(filter.root) : null;
  const verifiedOnly = filter.verifiedOnly === true;
  const epistemicStatus =
    filter.epistemicStatus && filter.epistemicStatus !== "all" ? filter.epistemicStatus : null;
  const excludeStale = filter.includeStale === false;
  const staleOnly = filter.staleOnly === true;
  const tag = filter.tag?.trim().toLowerCase() || null;

  if (
    author === null &&
    query.length === 0 &&
    kinds === null &&
    scopes === null &&
    root === null &&
    !verifiedOnly &&
    epistemicStatus === null &&
    !excludeStale &&
    !staleOnly &&
    tag === null
  ) {
    return entries;
  }

  return entries.filter((entry) => {
    if (author !== null && entry.author?.toLowerCase() !== author) return false;
    if (kinds !== null && (entry.metadata === null || !kinds.has(entry.metadata.kind))) {
      return false;
    }
    if (scopes !== null && (entry.scope === null || !scopes.has(entry.scope))) {
      return false;
    }
    if (root !== null && (entry.root === null || normalizeRootPath(entry.root) !== root)) {
      return false;
    }
    const isVerified = entry.epistemicBadge?.verified === true;
    if (verifiedOnly && !isVerified) return false;
    if (epistemicStatus === "verified" && !isVerified) return false;
    if (epistemicStatus === "hypothesis" && entry.metadata?.kind !== "hypothesis") return false;
    if (epistemicStatus === "unverified" && (entry.metadata === null || isVerified)) return false;
    if (staleOnly && !entry.isStale) return false;
    if (excludeStale && entry.isStale) return false;
    if (
      tag !== null &&
      !(entry.metadata?.tags ?? []).some((candidate) => candidate.toLowerCase() === tag)
    ) {
      return false;
    }
    if (query.length === 0) return true;
    const tagText = entry.metadata?.tags?.join(" ") ?? "";
    const haystack =
      `${entry.text}\n${entry.heading ?? ""}\n${entry.author ?? ""}\n${entry.staleReason ?? ""}\n${entry.root ?? ""}\n${tagText}`.toLowerCase();
    return haystack.includes(query);
  });
}

export interface ScratchpadEpistemicSummary {
  readonly total: number;
  readonly verifiedCount: number;
  readonly hypothesisCount: number;
  readonly decisionCount: number;
  readonly constraintCount: number;
  readonly failedApproachCount: number;
  readonly checkpointCount: number;
  readonly staleCount: number;
  readonly scopes: ReadonlyArray<ScratchpadScope>;
  readonly roots: ReadonlyArray<string>;
}

/** Summarizes epistemic kinds, staleness, scopes, and roots across scratchpad entries. */
export function summarizeScratchpadEpistemics(
  entries: ReadonlyArray<ParsedScratchpadDisplayEntry>,
): ScratchpadEpistemicSummary {
  let verifiedCount = 0;
  let hypothesisCount = 0;
  let decisionCount = 0;
  let constraintCount = 0;
  let failedApproachCount = 0;
  let checkpointCount = 0;
  let staleCount = 0;
  const scopes: ScratchpadScope[] = [];
  const roots: string[] = [];

  for (const entry of entries) {
    if (entry.epistemicBadge?.verified) verifiedCount += 1;
    const kind = entry.metadata?.kind;
    if (kind === "hypothesis") hypothesisCount += 1;
    else if (kind === "decision") decisionCount += 1;
    else if (kind === "constraint") constraintCount += 1;
    else if (kind === "failed_approach") failedApproachCount += 1;
    else if (kind === "checkpoint") checkpointCount += 1;
    if (entry.isStale) staleCount += 1;
    if (entry.scope !== null && !scopes.includes(entry.scope)) scopes.push(entry.scope);
    if (entry.root !== null && !roots.includes(entry.root)) roots.push(entry.root);
  }

  return {
    total: entries.length,
    verifiedCount,
    hypothesisCount,
    decisionCount,
    constraintCount,
    failedApproachCount,
    checkpointCount,
    staleCount,
    scopes,
    roots,
  };
}

/** Renders a diagnostic's workspace-relative location as `file[:line[:column]]`. */
export function formatDiagnosticLocation(
  diagnostic: Pick<ReviewDiagnosticItem, "file" | "line" | "column">,
): string {
  if (diagnostic.line === undefined) return diagnostic.file;
  if (diagnostic.column === undefined) return `${diagnostic.file}:${diagnostic.line}`;
  return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}`;
}

const COT_BLOCK_TAG_REGEX =
  /<(thinking|thought|reasoning|antThinking|internal_monologue|scratchpad_cot)\b[^>]*>[\s\S]*?<\/\1>/giu;
const COT_UNCLOSED_TAG_REGEX =
  /<(thinking|thought|reasoning|antThinking|internal_monologue|scratchpad_cot)\b[^>]*>[\s\S]*$/giu;
const COT_STRAY_CLOSING_TAG_REGEX =
  /<\/(thinking|thought|reasoning|antThinking|internal_monologue|scratchpad_cot)\s*>/giu;

/**
 * Strips any accidental chain-of-thought XML blocks or unclosed thinking tags from
 * adaptive rationale and transition summaries before rendering in Mission Control.
 */
export function sanitizeCotText(text: string): string {
  return text
    .replace(COT_BLOCK_TAG_REGEX, " ")
    .replace(COT_UNCLOSED_TAG_REGEX, " ")
    .replace(COT_STRAY_CLOSING_TAG_REGEX, " ")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .replace(/[ \t]{2,}/gu, " ")
    .trim();
}

export interface ExecutionModeDisplay {
  readonly mode: ResolvedExecutionMode;
  readonly code: "Mode A" | "Mode B" | "Mode C" | "Mode D";
  readonly label: string;
  readonly badgeLabel: string;
}

const RESOLVED_MODE_DISPLAY: Readonly<Record<ResolvedExecutionMode, ExecutionModeDisplay>> = {
  native: {
    mode: "native",
    code: "Mode A",
    label: "Single agent",
    badgeLabel: "Mode A: Single agent",
  },
  augmented: {
    mode: "augmented",
    code: "Mode B",
    label: "Augmented agent",
    badgeLabel: "Mode B: Augmented agent",
  },
  team: {
    mode: "team",
    code: "Mode C",
    label: "Orchestrator team",
    badgeLabel: "Mode C: Orchestrator team",
  },
  hybrid: {
    mode: "hybrid",
    code: "Mode D",
    label: "Hybrid adaptive",
    badgeLabel: "Mode D: Hybrid adaptive",
  },
};

const REQUESTED_MODE_LABELS: Readonly<Record<ExecutionMode, string>> = {
  auto: "Automatic",
  native: "Single agent",
  augmented: "Augmented agent",
  team: "Orchestrator team",
  hybrid: "Hybrid adaptive",
  manual: "Manual agents",
};

const CAPABILITY_LABELS: Readonly<Record<AdaptiveCapability, string>> = {
  scratchpad: "Scratchpad",
  checklist: "Checklist",
  team: "Agent team",
  reservations: "File reservations",
  review: "Independent review",
  compaction: "Context compaction",
};

const USAGE_SAVER_LABELS: Readonly<Record<UsageSaverMode, string>> = {
  "efficiency-first": "Efficiency first",
  balanced: "Balanced",
  "quality-first": "Quality first",
  "maximum-verification": "Maximum verification",
  custom: "Custom budget",
};

const TRANSITION_DIRECTION_LABELS: Readonly<Record<ExecutionModeTransitionDirection, string>> = {
  escalate: "Escalated",
  deescalate: "De-escalated",
  reconfigure: "Reconfigured",
};

const BUILT_IN_ROLE_LABELS = new Map(
  ALL_BUILT_IN_AGENT_ROLES.map((role) => [role.id, role.label] as const),
);
const SPECIALIST_ROLE_ID_SET = new Set<string>(SPECIALIST_AGENT_ROLE_IDS);

export function formatResolvedExecutionMode(mode: ResolvedExecutionMode): ExecutionModeDisplay {
  return RESOLVED_MODE_DISPLAY[mode];
}

export function formatRequestedExecutionMode(mode: ExecutionMode): string {
  return REQUESTED_MODE_LABELS[mode];
}

export function formatAdaptiveCapabilityLabel(capability: AdaptiveCapability): string {
  return CAPABILITY_LABELS[capability];
}

export function formatSpecialistRoleLabel(roleId: SpecialistAgentRoleId): string {
  const known = BUILT_IN_ROLE_LABELS.get(roleId);
  if (known !== undefined) return known;
  return roleId
    .split("-")
    .map((part) => (part.length > 0 ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(" ");
}

export interface LabeledCapabilityChip {
  readonly id: AdaptiveCapability;
  readonly label: string;
}

export interface LabeledSpecialistRoleChip {
  readonly id: SpecialistAgentRoleId;
  readonly label: string;
}

export interface AdaptiveDecisionViewModel {
  readonly requestedMode: ExecutionMode;
  readonly requestedModeLabel: string;
  readonly resolvedMode: ResolvedExecutionMode;
  readonly modeCode: "Mode A" | "Mode B" | "Mode C" | "Mode D";
  readonly modeLabel: string;
  readonly badgeLabel: string;
  readonly rationaleSummary: string;
  readonly reasonCodes: ReadonlyArray<string>;
  readonly activatedCapabilities: ReadonlyArray<LabeledCapabilityChip>;
  readonly recommendedRoles: ReadonlyArray<LabeledSpecialistRoleChip>;
  readonly releasedRoles: ReadonlyArray<LabeledSpecialistRoleChip>;
  readonly maxParallelAgents: number;
  readonly usageSaverMode: UsageSaverMode;
  readonly usageSaverLabel: string;
  readonly reservationMode: ReservationConflictModeDisplay;
  readonly complexityTier: TaskComplexityTier | null;
  readonly riskLevel: TaskRiskLevel | null;
  readonly decidedAt: string;
}

/**
 * Produces a CoT-safe Mission Control display view-model for an `AdaptiveExecutionDecision`.
 */
export function deriveAdaptiveDecisionViewModel(
  decision: AdaptiveExecutionDecision | null | undefined,
  options?: {
    readonly reservationConflictMode?:
      | ReservationConflictMode
      | OrchestrationV2FileReservationMode
      | undefined;
  },
): AdaptiveDecisionViewModel | null {
  if (decision === null || decision === undefined) return null;
  const modeDisplay = formatResolvedExecutionMode(decision.resolvedMode);
  const sanitizedRationale = sanitizeCotText(decision.rationaleSummary);
  return {
    requestedMode: decision.requestedMode,
    requestedModeLabel: formatRequestedExecutionMode(decision.requestedMode),
    resolvedMode: decision.resolvedMode,
    modeCode: modeDisplay.code,
    modeLabel: modeDisplay.label,
    badgeLabel: modeDisplay.badgeLabel,
    rationaleSummary:
      sanitizedRationale.length > 0 ? sanitizedRationale : "Adaptive execution mode selected.",
    reasonCodes: decision.reasonCodes,
    activatedCapabilities: decision.activatedCapabilities.map((id) => ({
      id,
      label: formatAdaptiveCapabilityLabel(id),
    })),
    recommendedRoles: (decision.recommendedRoles ?? []).map((id) => ({
      id,
      label: formatSpecialistRoleLabel(id),
    })),
    releasedRoles: (decision.releasedRoles ?? []).map((id) => ({
      id,
      label: formatSpecialistRoleLabel(id),
    })),
    maxParallelAgents: decision.maxParallelAgents,
    usageSaverMode: decision.usageSaverMode,
    usageSaverLabel: USAGE_SAVER_LABELS[decision.usageSaverMode],
    reservationMode: formatReservationConflictMode(options?.reservationConflictMode ?? "warn"),
    complexityTier: decision.signals?.complexityTier ?? null,
    riskLevel: decision.signals?.riskLevel ?? null,
    decidedAt: decision.decidedAt,
  };
}

export type ExecutionModeTransitionInput = ExecutionModeTransition & {
  readonly introducedRoles?: ReadonlyArray<SpecialistAgentRoleId> | undefined;
};

export interface ExecutionModeTransitionViewModel {
  readonly fromMode: ResolvedExecutionMode;
  readonly fromModeCode: "Mode A" | "Mode B" | "Mode C" | "Mode D";
  readonly fromModeLabel: string;
  readonly toMode: ResolvedExecutionMode;
  readonly toModeCode: "Mode A" | "Mode B" | "Mode C" | "Mode D";
  readonly toModeLabel: string;
  readonly direction: ExecutionModeTransitionDirection;
  readonly directionLabel: string;
  readonly headline: string;
  readonly rationaleSummary: string;
  readonly reasonCodes: ReadonlyArray<string>;
  readonly activatedCapabilities: ReadonlyArray<LabeledCapabilityChip>;
  readonly deactivatedCapabilities: ReadonlyArray<LabeledCapabilityChip>;
  readonly introducedRoles: ReadonlyArray<LabeledSpecialistRoleChip>;
  readonly releasedRoles: ReadonlyArray<LabeledSpecialistRoleChip>;
  readonly reservationMode: ReservationConflictModeDisplay;
  readonly transitionedAt: string;
  readonly turnId: string | null;
}

const INTRODUCED_ROLE_REASON_REGEX =
  /^(?:role|introduce|introduce_role|add_role):(?<role>[a-z-]+)$/iu;

function extractIntroducedRoles(
  transition: ExecutionModeTransitionInput,
  extraIntroducedRoles?: ReadonlyArray<SpecialistAgentRoleId> | undefined,
): ReadonlyArray<SpecialistAgentRoleId> {
  const introduced: SpecialistAgentRoleId[] = [];
  const pushUnique = (roleId: SpecialistAgentRoleId) => {
    if (!introduced.includes(roleId)) introduced.push(roleId);
  };
  for (const roleId of transition.introducedRoles ?? []) {
    pushUnique(roleId);
  }
  for (const roleId of extraIntroducedRoles ?? []) {
    pushUnique(roleId);
  }
  for (const code of transition.reasonCodes) {
    const match = INTRODUCED_ROLE_REASON_REGEX.exec(code.trim());
    const candidate = match?.groups?.role?.toLowerCase();
    if (candidate !== undefined && SPECIALIST_ROLE_ID_SET.has(candidate)) {
      pushUnique(candidate as SpecialistAgentRoleId);
    }
  }
  return introduced;
}

/**
 * Converts adaptive mode transitions into CoT-safe timeline and Mission Control view-models
 * with formatted Mode A/B/C/D labels, capability deltas, and specialist role deltas.
 */
export function deriveExecutionModeTransitionViewModels(
  transitions: ReadonlyArray<ExecutionModeTransitionInput> | null | undefined,
  options?: {
    readonly reservationConflictMode?:
      | ReservationConflictMode
      | OrchestrationV2FileReservationMode
      | undefined;
    readonly introducedRolesByIndex?:
      | Readonly<Record<number, ReadonlyArray<SpecialistAgentRoleId>>>
      | undefined;
  },
): ReadonlyArray<ExecutionModeTransitionViewModel> {
  if (transitions === null || transitions === undefined || transitions.length === 0) {
    return [];
  }
  const reservationMode = formatReservationConflictMode(options?.reservationConflictMode ?? "warn");
  return transitions.map((transition, index) => {
    const fromDisplay = formatResolvedExecutionMode(transition.fromMode);
    const toDisplay = formatResolvedExecutionMode(transition.toMode);
    const directionLabel = TRANSITION_DIRECTION_LABELS[transition.direction];
    const sanitizedRationale = sanitizeCotText(transition.rationaleSummary);
    const introducedRoles = extractIntroducedRoles(
      transition,
      options?.introducedRolesByIndex?.[index],
    );
    return {
      fromMode: transition.fromMode,
      fromModeCode: fromDisplay.code,
      fromModeLabel: fromDisplay.label,
      toMode: transition.toMode,
      toModeCode: toDisplay.code,
      toModeLabel: toDisplay.label,
      direction: transition.direction,
      directionLabel,
      headline: `${fromDisplay.code} -> ${toDisplay.code} (${directionLabel})`,
      rationaleSummary:
        sanitizedRationale.length > 0
          ? sanitizedRationale
          : `${directionLabel} from ${fromDisplay.label} to ${toDisplay.label}.`,
      reasonCodes: transition.reasonCodes,
      activatedCapabilities: transition.activatedCapabilities.map((id) => ({
        id,
        label: formatAdaptiveCapabilityLabel(id),
      })),
      deactivatedCapabilities: (transition.deactivatedCapabilities ?? []).map((id) => ({
        id,
        label: formatAdaptiveCapabilityLabel(id),
      })),
      introducedRoles: introducedRoles.map((id) => ({
        id,
        label: formatSpecialistRoleLabel(id),
      })),
      releasedRoles: transition.releasedRoles.map((id) => ({
        id,
        label: formatSpecialistRoleLabel(id),
      })),
      reservationMode,
      transitionedAt: transition.transitionedAt,
      turnId: transition.turnId ?? null,
    };
  });
}

export interface ExecutionTelemetryViewModel {
  readonly hasActivity: boolean;
  readonly directTokens: number;
  readonly coordinationOverheadTokens: number;
  readonly attributedTokens: number;
  readonly totalTokens: number;
  readonly directRatio: number;
  readonly overheadRatio: number;
  readonly directPercent: number;
  readonly overheadPercent: number;
  readonly cachedInputTokens: number;
  readonly cacheHitRatio: number;
  readonly cacheHitPercent: number;
  readonly deduplicatedReadsSaved: number;
  readonly repeatedFileReadCount: number;
  readonly totalTrackedFileReads: number;
  readonly deduplicationRate: number;
  readonly deduplicationPercent: number;
  readonly mcpToolCallCount: number;
  readonly contextInjectionBytes: number;
  readonly agentCommunicationBytes: number;
  readonly recoveryCount: number;
  readonly verificationPassCount: number;
  readonly verificationFailCount: number;
  readonly verificationTotalCount: number;
  readonly verificationPassRate: number | null;
  readonly verificationFailRate: number | null;
  readonly verificationPassPercent: number | null;
  readonly estimatedCostUsd: number;
  readonly formattedCostUsd: string;
  readonly durationMs: number;
  readonly formattedDuration: string;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatCostUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return "$0.00";
  if (costUsd < 0.01) return "<$0.01";
  return `$${costUsd.toFixed(2)}`;
}

function formatTelemetryDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "0s";
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/**
 * Derives a Mission Control & Usage summary view-model from an `ExecutionTelemetrySnapshot`,
 * including direct vs coordination overhead ratio, deduplicated reads saved, MCP calls,
 * verification pass/fail rate, cost, and duration.
 */
export function deriveExecutionTelemetryViewModel(
  snapshot: ExecutionTelemetrySnapshot | null | undefined,
): ExecutionTelemetryViewModel {
  const data = snapshot ?? EMPTY_EXECUTION_TELEMETRY_SNAPSHOT;
  const attributedTokens = data.directTokens + data.coordinationOverheadTokens;
  // Reasoning tokens are reported as a subset of outputTokens, except in reasoning-only partial snapshots.
  const rawTotalTokens = data.inputTokens + Math.max(data.outputTokens, data.reasoningTokens);
  const totalTokens = Math.max(attributedTokens, rawTotalTokens);
  const overheadRatio =
    attributedTokens > 0 ? Math.min(1, data.coordinationOverheadTokens / attributedTokens) : 0;
  const directRatio = attributedTokens > 0 ? Math.min(1, data.directTokens / attributedTokens) : 0;
  const overheadPercent = roundOneDecimal(overheadRatio * 100);
  const directPercent = attributedTokens > 0 ? roundOneDecimal(100 - overheadPercent) : 0;

  const cacheHitRatio =
    data.inputTokens > 0 ? Math.min(1, data.cachedInputTokens / data.inputTokens) : 0;
  const cacheHitPercent = roundOneDecimal(cacheHitRatio * 100);

  const totalTrackedFileReads = data.deduplicatedReadCount + data.repeatedFileReadCount;
  const deduplicationRate =
    totalTrackedFileReads > 0 ? data.deduplicatedReadCount / totalTrackedFileReads : 0;
  const deduplicationPercent = roundOneDecimal(deduplicationRate * 100);

  const verificationTotalCount = data.verificationPassCount + data.verificationFailCount;
  const verificationPassRate =
    verificationTotalCount > 0 ? data.verificationPassCount / verificationTotalCount : null;
  const verificationFailRate =
    verificationTotalCount > 0 ? data.verificationFailCount / verificationTotalCount : null;
  const verificationPassPercent =
    verificationPassRate !== null ? roundOneDecimal(verificationPassRate * 100) : null;

  const hasActivity =
    totalTokens > 0 ||
    data.mcpToolCallCount > 0 ||
    data.durationMs > 0 ||
    verificationTotalCount > 0 ||
    data.deduplicatedReadCount > 0 ||
    data.estimatedCostUsd > 0;

  return {
    hasActivity,
    directTokens: data.directTokens,
    coordinationOverheadTokens: data.coordinationOverheadTokens,
    attributedTokens,
    totalTokens,
    directRatio,
    overheadRatio,
    directPercent,
    overheadPercent,
    cachedInputTokens: data.cachedInputTokens,
    cacheHitRatio,
    cacheHitPercent,
    deduplicatedReadsSaved: data.deduplicatedReadCount,
    repeatedFileReadCount: data.repeatedFileReadCount,
    totalTrackedFileReads,
    deduplicationRate,
    deduplicationPercent,
    mcpToolCallCount: data.mcpToolCallCount,
    contextInjectionBytes: data.contextInjectionBytes,
    agentCommunicationBytes: data.agentCommunicationBytes,
    recoveryCount: data.recoveryCount,
    verificationPassCount: data.verificationPassCount,
    verificationFailCount: data.verificationFailCount,
    verificationTotalCount,
    verificationPassRate,
    verificationFailRate,
    verificationPassPercent,
    estimatedCostUsd: data.estimatedCostUsd,
    formattedCostUsd: formatCostUsd(data.estimatedCostUsd),
    durationMs: data.durationMs,
    formattedDuration: formatTelemetryDuration(data.durationMs),
  };
}
