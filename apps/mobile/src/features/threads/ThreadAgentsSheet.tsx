import { useAtomValue } from "@effect/atom-react";
import {
  deriveWorkflowGroups,
  formatShellExecutionDetails,
  formatSubagentStatusSummary,
  projectedSubagentsToRuntime,
  type RuntimeSubagentStatus,
} from "@egresscode/client-runtime/state/subagentRuntime";
import {
  deriveThreadRelationshipGraph,
  sumNestedSubagentCounts,
  type NestedSubagentNode,
} from "@egresscode/client-runtime/state/thread-relationships";
import type { ThreadTurnSubagents } from "@egresscode/client-runtime/state/thread-subagents";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@egresscode/contracts";
import { deriveSubagentElapsedMs } from "@egresscode/shared/orchestrationTiming";
import { formatDuration } from "@egresscode/shared/orchestrationTimingCopy";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useEnvironments } from "../../state/environments";
import { pinReviewTaskDiff, type ReviewTaskPinInput } from "../review/reviewState";
import { SubagentRow } from "./SubagentRow";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { SubagentStopButton } from "./SubagentStopButton";
import { ThreadMissionControlSection } from "./ThreadMissionControlSection";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { ScreenContent } from "../../components/ui/ScreenContent";
import {
  deriveMobileNestedSubagents,
  filterVisibleNestedChildren,
  resolveNestedSubagentRowPresentation,
  subagentThreadTarget,
} from "./threadAgentsPresentation";

import { useOpenThreadInspector } from "./thread-inspector-navigation";

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const EMPTY_TURN_SUBAGENTS_ATOM = Atom.make<ThreadTurnSubagents | null>(null).pipe(
  Atom.withLabel("mobile-thread-turn-subagents:empty"),
);

export function useThreadTurnSubagents(target: AgentsTarget | null): ThreadTurnSubagents | null {
  return useAtomValue(
    target === null
      ? EMPTY_TURN_SUBAGENTS_ATOM
      : environmentThreadDetails.turnSubagentsAtom(target),
  );
}

export function ThreadAgentsSheet({ route }: StaticScreenProps<AgentsTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const messages = useMessages();
  const turn = useThreadTurnSubagents(target);
  const subagents = turn?.subagents ?? [];
  const environmentShells = useAtomValue(
    environmentThreadShells.environmentThreadsAtom(target.environmentId),
  );
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const threadProjection =
    useAtomValue(environmentThreadDetails.quietThreadAtom(target))?.projection ?? null;
  const hasLiveAgent = (turn?.liveCount ?? 0) > 0;
  const workflowGroups = useMemo(
    () =>
      new Map(
        deriveWorkflowGroups(projectedSubagentsToRuntime(subagents), messages).map((group) => [
          group.workflow.id,
          group,
        ]),
      ),
    [messages, subagents],
  );
  const {
    graph,
    nestedNodesByThreadId,
    workflowMemberThreadIds,
    nestedTreeSummary,
    hasLiveNested,
  } = useMemo(
    () =>
      deriveMobileNestedSubagents({
        environmentId: target.environmentId,
        rootThreadId: target.threadId,
        subagents,
        workflowGroups,
        environmentShells,
        hiddenKeys,
        projection: threadProjection,
        resolve: messages,
      }),
    [
      environmentShells,
      hiddenKeys,
      messages,
      subagents,
      target.environmentId,
      target.threadId,
      threadProjection,
      workflowGroups,
    ],
  );
  const tickSeconds = hasLiveAgent || hasLiveNested;

  const openChildThread = (child: { environmentId: EnvironmentId; threadId: ThreadId }) => {
    void Haptics.selectionAsync();
    if (
      openInspector(target, {
        type: "thread",
        environmentId: child.environmentId,
        threadId: child.threadId,
      })
    )
      return;
    // Replace this leaf sheet so the child enters the workspace stack expected by Home's Back button.
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };

  const openPinnedTaskDiff = (input: ReviewTaskPinInput) => {
    void Haptics.selectionAsync();
    const threadKey = scopedThreadKey(target.environmentId, target.threadId);
    if (pinReviewTaskDiff(threadKey, input) === null) {
      return;
    }
    navigation.dispatch(
      StackActions.replace("ThreadReview", {
        environmentId: target.environmentId,
        threadId: target.threadId,
      }),
    );
  };

  const missionControl = (
    <ThreadMissionControlSection
      environmentId={target.environmentId}
      threadId={target.threadId}
      onOpenPinnedTaskDiff={openPinnedTaskDiff}
    />
  );

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {subagents.length === 0 ? (
        <>
          {missionControl}
          <Text className="pt-6 text-center text-sm text-foreground-muted">
            <T>No agents in this turn.</T>
          </Text>
        </>
      ) : (
        <>
          {nestedTreeSummary ? (
            <Text
              accessibilityRole="summary"
              className="pb-2 text-xs tabular-nums text-foreground-muted"
            >
              {nestedTreeSummary}
            </Text>
          ) : null}
          {subagents.map((subagent) => {
            const group = workflowGroups.get(subagent.id);
            const nestedNode =
              subagent.childThreadId !== null
                ? nestedNodesByThreadId.get(subagent.childThreadId)
                : undefined;
            const childShell =
              subagent.childThreadId !== null
                ? (graph.nodes.get(subagent.childThreadId)?.thread ?? null)
                : null;
            const executionDetail = childShell
              ? formatShellExecutionDetails(childShell, messages)
              : null;
            const visibleChildren = filterVisibleNestedChildren(
              nestedNode,
              workflowMemberThreadIds,
            );
            const nestedSummary =
              visibleChildren.length > 0
                ? formatSubagentStatusSummary(sumNestedSubagentCounts(visibleChildren), messages)
                : null;
            return group === undefined ? (
              <View key={subagent.id} className="border-b border-border">
                <AgentRow
                  subagent={subagent}
                  environmentId={target.environmentId}
                  tickSeconds={tickSeconds}
                  executionDetail={executionDetail}
                  nestedSummary={nestedSummary}
                  onOpen={openChildThread}
                />
                {visibleChildren.length > 0 ? (
                  <NestedSubagentToggle
                    environmentId={target.environmentId}
                    nodes={visibleChildren}
                    graph={graph}
                    excludedThreadIds={workflowMemberThreadIds}
                    nestedSummary={nestedSummary}
                    tickSeconds={tickSeconds}
                    onOpen={openChildThread}
                  />
                ) : null}
              </View>
            ) : (
              <View key={subagent.id}>
                <ThreadWorkflowGroup
                  environmentId={target.environmentId}
                  subagent={subagent}
                  group={group}
                  onOpen={(threadId) =>
                    openChildThread({ environmentId: target.environmentId, threadId })
                  }
                  renderMemberNested={(member) => {
                    const memberNode =
                      member.childThreadId !== null
                        ? nestedNodesByThreadId.get(ThreadId.make(member.childThreadId))
                        : undefined;
                    const memberChildren = filterVisibleNestedChildren(
                      memberNode,
                      workflowMemberThreadIds,
                    );
                    if (memberChildren.length === 0) return null;
                    return (
                      <NestedSubagentToggle
                        environmentId={target.environmentId}
                        nodes={memberChildren}
                        graph={graph}
                        excludedThreadIds={workflowMemberThreadIds}
                        nestedSummary={formatSubagentStatusSummary(
                          sumNestedSubagentCounts(memberChildren),
                          messages,
                        )}
                        tickSeconds={tickSeconds}
                        onOpen={openChildThread}
                      />
                    );
                  }}
                />
                {visibleChildren.length > 0 ? (
                  <NestedSubagentToggle
                    environmentId={target.environmentId}
                    nodes={visibleChildren}
                    graph={graph}
                    excludedThreadIds={workflowMemberThreadIds}
                    nestedSummary={nestedSummary}
                    tickSeconds={tickSeconds}
                    onOpen={openChildThread}
                  />
                ) : null}
              </View>
            );
          })}
          {missionControl}
        </>
      )}
    </ScrollView>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt("Agents")} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function AgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
  readonly executionDetail?: string | null;
  readonly nestedSummary?: string | null;
  readonly onOpen: (child: { environmentId: EnvironmentId; threadId: ThreadId }) => void;
}) {
  const { subagent } = props;
  const gt = useGT();
  const { presentationById } = useEnvironments();
  const target = subagentThreadTarget(subagent, props.environmentId, (id) =>
    presentationById.has(id),
  );

  const row = (
    <View className="py-3.5">
      <SubagentRow
        environmentId={props.environmentId}
        subagent={subagent}
        canOpenRemote={target !== null}
        executionDetail={props.executionDetail}
        nestedSummary={props.nestedSummary}
        elapsed={<AgentElapsed subagent={subagent} tickSeconds={props.tickSeconds} />}
      />
    </View>
  );

  const content =
    target === null ? (
      <View
        accessible
        className="min-w-0 flex-1"
        accessibilityHint={
          subagent.remoteChild === undefined
            ? gt("Provider-managed agent. Its work appears in the transcript.")
            : gt("Runs on {label}. Connect to it to open its thread.", {
                label: subagent.remoteChild.label,
              })
        }
      >
        {row}
      </View>
    ) : (
      <Pressable
        accessibilityRole="link"
        accessibilityHint={gt("Opens this agent's thread")}
        onPress={() => props.onOpen(target)}
        className="min-w-0 flex-1 active:opacity-70"
      >
        {row}
      </Pressable>
    );

  return (
    <View className="flex-row items-center">
      {content}
      <SubagentStopButton environmentId={props.environmentId} subagent={subagent} />
    </View>
  );
}

function NestedSubagentToggle(props: {
  readonly environmentId: EnvironmentId;
  readonly nodes: ReadonlyArray<NestedSubagentNode>;
  readonly graph: ReturnType<typeof deriveThreadRelationshipGraph>;
  readonly excludedThreadIds: ReadonlySet<ThreadId>;
  readonly nestedSummary: string | null;
  readonly tickSeconds: boolean;
  readonly onOpen: (child: { environmentId: EnvironmentId; threadId: ThreadId }) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="pl-6 pb-2">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={
          expanded
            ? gt("Hide nested agents")
            : props.nestedSummary
              ? gt("Show nested agents, {summary}", { summary: props.nestedSummary })
              : gt("Show nested agents")
        }
        onPress={() => setExpanded((value) => !value)}
        className="flex-row items-center gap-1.5 py-1.5 active:opacity-70"
      >
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={11}
          tintColorClassName="accent-icon-subtle"
        />
        <Text className="min-w-0 shrink text-xs tabular-nums text-foreground-muted">
          {expanded
            ? gt("Hide nested agents")
            : (props.nestedSummary ??
              gt("{count, plural, one {{count} nested agent} other {{count} nested agents}}", {
                count: props.nodes.length,
              }))}
        </Text>
      </Pressable>
      {expanded ? (
        <View className="border-l border-border pl-3">
          {props.nodes.map((node) => (
            <NestedSubagentBranch
              key={node.threadId}
              environmentId={props.environmentId}
              node={node}
              graph={props.graph}
              excludedThreadIds={props.excludedThreadIds}
              tickSeconds={props.tickSeconds}
              onOpen={props.onOpen}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function NestedSubagentBranch(props: {
  readonly environmentId: EnvironmentId;
  readonly node: NestedSubagentNode;
  readonly graph: ReturnType<typeof deriveThreadRelationshipGraph>;
  readonly excludedThreadIds: ReadonlySet<ThreadId>;
  readonly tickSeconds: boolean;
  readonly onOpen: (child: { environmentId: EnvironmentId; threadId: ThreadId }) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const thread: OrchestrationV2ThreadShell | null =
    props.graph.nodes.get(props.node.threadId)?.thread ?? null;
  const visibleChildren = filterVisibleNestedChildren(props.node, props.excludedThreadIds);
  const presentation = resolveNestedSubagentRowPresentation(
    props.excludedThreadIds.size === 0
      ? props.node
      : { ...props.node, descendantCounts: sumNestedSubagentCounts(visibleChildren) },
    thread,
    messages,
  );
  const rowContent = (
    <View className="flex-row gap-2.5 py-2">
      <View className="h-5 justify-center">
        <SubagentStatusDot tone={presentation.tone} placement="sheet" />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="min-h-5 flex-row items-center gap-1.5">
          <Text numberOfLines={1} className="min-w-0 shrink font-ec-medium text-xs text-foreground">
            {presentation.title}
          </Text>
          <Text
            accessibilityElementsHidden
            importantForAccessibility="no"
            className="shrink-0 text-xs text-foreground-muted"
          >
            ·
          </Text>
          <Text
            className={cn(
              "shrink-0 text-xs font-ec-medium",
              SUBAGENT_TONE_TEXT_CLASS[presentation.tone],
            )}
          >
            {presentation.statusLabel}
          </Text>
          <View className="flex-1" />
          {presentation.timing ? (
            <NestedElapsed timing={presentation.timing} tickSeconds={props.tickSeconds} />
          ) : null}
          {presentation.canOpenThread ? (
            <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-subtle" />
          ) : null}
        </View>
        {presentation.detail ? (
          <Text
            numberOfLines={2}
            className={cn(
              "text-xs text-foreground-muted",
              presentation.tone === "failed" && SUBAGENT_TONE_TEXT_CLASS.failed,
            )}
          >
            {presentation.detail}
          </Text>
        ) : null}
        {presentation.nestedSummary ? (
          <Text numberOfLines={1} className="text-xs tabular-nums text-foreground-muted">
            {presentation.nestedSummary}
          </Text>
        ) : null}
      </View>
    </View>
  );

  return (
    <View>
      {presentation.canOpenThread ? (
        <Pressable
          accessibilityRole="link"
          accessibilityHint={gt("Opens this agent's thread")}
          onPress={() =>
            props.onOpen({ environmentId: props.environmentId, threadId: props.node.threadId })
          }
          className="active:opacity-70"
        >
          {rowContent}
        </Pressable>
      ) : (
        <View accessible>{rowContent}</View>
      )}
      {visibleChildren.length > 0 ? (
        <NestedSubagentToggle
          environmentId={props.environmentId}
          nodes={visibleChildren}
          graph={props.graph}
          excludedThreadIds={props.excludedThreadIds}
          nestedSummary={presentation.nestedSummary}
          tickSeconds={props.tickSeconds}
          onOpen={props.onOpen}
        />
      ) : null}
    </View>
  );
}

function NestedElapsed(props: {
  readonly timing: {
    readonly status: RuntimeSubagentStatus;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  };
  readonly tickSeconds: boolean;
}) {
  const running = isOrchestrationV2WorkActive(props.timing.status);
  const nowMs = useVisibleSecondClock(props.tickSeconds && running);
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(props.timing, nowMs);
  return elapsedMs === null || elapsedMs === 0 ? null : (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
      {formatDuration(elapsedMs, messages)}
    </Text>
  );
}

function AgentElapsed(props: {
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.subagent, props.tickSeconds);
  return elapsed === null ? null : (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  );
}

function useSubagentElapsed(
  subagent: Pick<OrchestrationV2Subagent, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(subagent.status);
  const nowMs = useVisibleSecondClock(tickSeconds && running);
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: subagent.status,
      startedAt: subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt),
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, messages);
}
