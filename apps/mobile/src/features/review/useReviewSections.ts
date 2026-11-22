import { useAtomValue } from "@effect/atom-react";
import { resolveFilesystemReadAccess } from "@egresscode/client-runtime/state/filesystem";
import { deriveThreadCheckpointSummaries } from "@egresscode/client-runtime/state/thread-checkpoints";
import type { EnvironmentId, ReviewDiffPreviewSource, ThreadId } from "@egresscode/contracts";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useCheckpointDiff } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { lastReviewGitSectionsAtom, reviewEnvironment } from "../../state/review";
import { lastReviewTurnDiffsAtom } from "../../state/reviewTurnDiffs";
import { environmentSession } from "../../state/session";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useSelectedThreadProjection } from "../../state/use-thread-detail";
import {
  buildReviewSectionItems,
  getReadyReviewCheckpoints,
  getReviewSectionIdForCheckpoint,
  resolveReviewSelectedSectionId,
  reviewTurnDiffsBySectionId,
  type ReviewSectionItem,
} from "./reviewModel";
import {
  buildReviewDiffPreviewInput,
  clearReviewTaskPin,
  setReviewSelectedSectionId,
  setReviewTaskPinIncludeAllFiles,
  type ReviewCacheForThread,
} from "./reviewState";

const NO_GIT_SECTIONS_ATOM = Atom.make<ReadonlyArray<ReviewDiffPreviewSource>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:git-sections:null"),
);
const NO_TURN_DIFFS_ATOM = Atom.make<Readonly<Record<number, string>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:turn-diffs:null"),
);

export function useReviewSections(input: {
  readonly enabled?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly reviewCache: ReviewCacheForThread;
}) {
  const { environmentId, reviewCache, threadId } = input;
  const messages = useMessages();
  const enabled = input.enabled ?? true;
  const fileAccessSession = useEnvironmentQuery(
    environmentId === undefined ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const fileEnvironment = useEnvironmentPresentation(environmentId ?? null);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles } = fileAccess;
  const selectedThread = useSelectedThreadProjection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const taskPin = reviewCache.taskPin;
  const effectiveCwd = selectedThreadCwd ?? taskPin?.root ?? null;
  const diffPreviewInput =
    effectiveCwd === null ? null : buildReviewDiffPreviewInput(effectiveCwd, taskPin);
  const diffPreview = useEnvironmentQuery(
    canReadFiles && enabled && environmentId !== undefined && diffPreviewInput !== null
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: diffPreviewInput,
        })
      : null,
  );
  const scratchpadQuery = useEnvironmentQuery(
    enabled && environmentId !== undefined && threadId !== undefined && taskPin !== null
      ? orchestrationEnvironment.threadScratchpad({
          environmentId,
          input: { threadId },
        })
      : null,
  );
  const lastGitSections = useAtomValue(
    environmentId !== undefined && effectiveCwd !== null
      ? lastReviewGitSectionsAtom(environmentId, effectiveCwd)
      : NO_GIT_SECTIONS_ATOM,
  );

  const lastTurnDiffs = useAtomValue(
    environmentId !== undefined && threadId !== undefined
      ? lastReviewTurnDiffsAtom(environmentId, threadId)
      : NO_TURN_DIFFS_ATOM,
  );

  const readyCheckpoints = getReadyReviewCheckpoints(
    selectedThread === null ? [] : deriveThreadCheckpointSummaries(selectedThread.projection),
  );
  const checkpointBySectionId = new Map(
    readyCheckpoints.map((checkpoint) => [getReviewSectionIdForCheckpoint(checkpoint), checkpoint]),
  );
  const resolvedGitSections =
    canReadFiles || fileAccess.isPending
      ? taskPin !== null
        ? (diffPreview.data?.sources ?? [])
        : (diffPreview.data?.sources ?? lastGitSections)
      : [];
  // Turns show their last answered diff; the active turn's live query below overrides it.
  // Section ids and the selection do not depend on the live query, so they are resolved first.
  const cachedSections = buildReviewSectionItems({
    checkpoints: readyCheckpoints,
    gitSections: resolvedGitSections,
    turnDiffById: reviewTurnDiffsBySectionId(readyCheckpoints, lastTurnDiffs),
    loadingGitSections: fileAccess.isPending || diffPreview.isPending,
    resolve: messages,
  });
  const selectedSectionId = resolveReviewSelectedSectionId(
    cachedSections,
    reviewCache.selectedSectionId,
  );

  const selectedCheckpoint =
    selectedSectionId === null ? undefined : checkpointBySectionId.get(selectedSectionId);
  const activeCheckpoint = selectedCheckpoint ?? readyCheckpoints[0] ?? null;
  const activeSectionId = activeCheckpoint
    ? getReviewSectionIdForCheckpoint(activeCheckpoint)
    : null;
  const activeTurnDiff = useCheckpointDiff({
    environmentId: enabled ? (environmentId ?? null) : null,
    threadId: enabled ? (threadId ?? null) : null,
    fromTurnCount:
      enabled && activeCheckpoint ? Math.max(0, activeCheckpoint.checkpointTurnCount - 1) : null,
    toTurnCount: enabled ? (activeCheckpoint?.checkpointTurnCount ?? null) : null,
    ignoreWhitespace: false,
  });

  const reviewSections = cachedSections.map((section): ReviewSectionItem => {
    if (section.kind === "turn") {
      return section.id === activeSectionId
        ? {
            ...section,
            diff: activeTurnDiff.data?.diff ?? section.diff,
            isLoading: activeTurnDiff.isPending,
          }
        : section;
    }
    // Keep the selected section while its grant loads, without displaying cached host files.
    return fileAccess.isPending ? { ...section, diff: null, isLoading: true } : section;
  });
  const selectedSection =
    reviewSections.find((section) => section.id === selectedSectionId) ?? null;

  const scratchpadReceipts = scratchpadQuery.data?.receipts ?? [];
  const activeReceipt =
    taskPin === null
      ? null
      : (scratchpadReceipts.find(
          (receipt) =>
            receipt.checklistItemId === taskPin.checklistItemId ||
            (taskPin.receipt !== null && receipt.id === taskPin.receipt.id),
        ) ?? taskPin.receipt);

  const refreshSelectedSection = async () => {
    if (!enabled) {
      return;
    }
    if (selectedSection?.kind === "turn") {
      activeTurnDiff.refresh();
      return;
    }
    diffPreview.refresh();
    if (taskPin !== null) {
      scratchpadQuery.refresh();
    }
  };

  const selectSection = (sectionId: string) => {
    if (reviewCache.threadKey) {
      setReviewSelectedSectionId(reviewCache.threadKey, sectionId);
    }
  };

  const toggleTaskPinIncludeAllFiles = (includeAllWorkspaceFiles: boolean) => {
    if (reviewCache.threadKey) {
      setReviewTaskPinIncludeAllFiles(reviewCache.threadKey, includeAllWorkspaceFiles);
    }
  };

  const unpinTaskDiff = () => {
    if (reviewCache.threadKey) {
      clearReviewTaskPin(reviewCache.threadKey);
    }
  };

  return {
    effectiveCwd,
    taskPin,
    activeReceipt,
    totalUnscopedFiles: diffPreview.data?.totalUnscopedFiles ?? null,
    error:
      diffPreview.error ??
      activeTurnDiff.error ??
      (selectedSection === null && !fileAccess.isPending && !canReadFiles
        ? (fileAccess.error ?? messages(msg("This connection cannot read local diffs.")))
        : null),
    isSelectedSectionPending:
      selectedSection?.kind === "turn" ? activeTurnDiff.isPending : diffPreview.isPending,
    reviewSections,
    selectedSection,
    refreshSelectedSection,
    selectSection,
    toggleTaskPinIncludeAllFiles,
    unpinTaskDiff,
  };
}
