import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  type ExecutionTelemetrySnapshot,
  type OrchestrationV2ScratchpadEntry,
  type OrchestrationV2ThreadScratchpad,
  type OrchestrationV2ThreadScratchpadItem,
  type ProjectId,
  type RunId,
  type ServerSettings as ServerSettingsContract,
  type ThreadId,
} from "@egresscode/contracts";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  readTeamScratchpad,
  recordAdaptiveStateToScratchpadStore,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as ExecutionTelemetryMonitor from "./ExecutionTelemetryMonitor.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const PRIVATE_COT_BLOCK_PATTERN =
  /<(thinking|thought|antthinking|reflection|scratch_cot)\b[^>]*>[\s\S]*?<\/\1>/gi;

function sanitizeCheckpointLine(text: string, maxChars = 180): string {
  const cleaned = text.replace(PRIVATE_COT_BLOCK_PATTERN, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function entryBodySnippet(entry: OrchestrationV2ScratchpadEntry): string {
  const withoutHeading = entry.text.replace(/^###\s+[^\n]*\n?/, "");
  return sanitizeCheckpointLine(withoutHeading || entry.text, 160);
}

function isPreCompactionPreservationActive(
  scratchpad: OrchestrationV2ThreadScratchpad,
  settings?: ServerSettingsContract,
  projectId?: ProjectId,
): boolean {
  const decision = scratchpad.adaptiveDecision;
  if (
    decision?.resolvedMode === "hybrid" ||
    decision?.activatedCapabilities.includes("scratchpad") ||
    decision?.activatedCapabilities.includes("compaction")
  ) {
    return true;
  }
  if (
    (scratchpad.entries?.length ?? 0) > 0 ||
    (scratchpad.totalBytes ?? 0) > 0 ||
    scratchpad.checklist.length > 0
  ) {
    return true;
  }
  if (settings !== undefined) {
    const resolved = resolveProjectSettings(settings, projectId ?? null).settings;
    if (
      resolved.adaptiveExecution.executionMode === "hybrid" ||
      resolved.adaptiveExecution.capabilities.scratchpadPolicy === "enabled"
    ) {
      return true;
    }
  }
  return false;
}

export function buildPreCompactionCheckpointNote(input: {
  readonly triggerSummary: string;
  readonly checklist: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>;
  readonly entries: ReadonlyArray<OrchestrationV2ScratchpadEntry>;
}): string {
  const lines: Array<string> = [sanitizeCheckpointLine(input.triggerSummary, 220)];

  const activeItems = input.checklist.filter(
    (item) => item.status === "in_progress" || item.status === "pending",
  );
  const completedCount = input.checklist.filter((item) => item.status === "completed").length;
  const blockedItems = input.checklist.filter(
    (item) => item.status === "blocked" || item.status === "failed",
  );

  if (input.checklist.length > 0) {
    lines.push(
      `Checklist: ${completedCount}/${input.checklist.length} completed, ${activeItems.length} active, ${blockedItems.length} blocked/failed.`,
    );
    for (const item of activeItems.slice(0, 6)) {
      const owner = item.owner ? ` (${item.owner})` : "";
      lines.push(
        `- [${item.status}] ${item.id}${owner}: ${sanitizeCheckpointLine(item.text, 140)}`,
      );
    }
  }

  const verifiedDecisions = input.entries.filter((entry) => {
    const meta = entry.metadata;
    if (meta === undefined || meta.verified !== true) return false;
    if (meta.stale === true) return false;
    return meta.kind === "decision" || meta.kind === "verified_fact" || meta.kind === "constraint";
  });
  if (verifiedDecisions.length > 0) {
    lines.push("Verified decisions:");
    for (const entry of verifiedDecisions.slice(-5)) {
      const heading = entry.heading ? `${sanitizeCheckpointLine(entry.heading, 60)}: ` : "";
      lines.push(`- ${heading}${entryBodySnippet(entry)}`);
    }
  }

  const blockerEntries = input.entries.filter((entry) => {
    const meta = entry.metadata;
    if (meta === undefined || meta.stale === true) return false;
    return meta.kind === "unresolved_problem" || meta.kind === "failed_approach";
  });
  if (blockedItems.length > 0 || blockerEntries.length > 0) {
    lines.push("Unresolved blockers:");
    for (const item of blockedItems.slice(0, 5)) {
      const detail = item.blockedReason ?? item.failureReason;
      lines.push(
        `- [${item.status}] ${item.id}: ${sanitizeCheckpointLine(item.text, 120)}${
          detail ? ` (${sanitizeCheckpointLine(detail, 120)})` : ""
        }`,
      );
    }
    for (const entry of blockerEntries.slice(-4)) {
      const heading = entry.heading ? `${sanitizeCheckpointLine(entry.heading, 60)}: ` : "";
      lines.push(`- ${heading}${entryBodySnippet(entry)}`);
    }
  }

  return lines.join("\n").slice(0, 2_400);
}

/**
 * Beta: when a run completes on a Claude instance set to compact before the
 * cache expires, waits until shortly before its prompt cache expires and sends
 * `/compact` as a visible Egress Code turn. Timers live in
 * memory, so a server restart skips compactions that were still waiting.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const layerFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const layerPath = yield* Effect.serviceOption(Path.Path);
  const layerServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const layerTelemetryMonitor = yield* Effect.serviceOption(
    ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
  );
  const layerThreadManagement = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );

  const flushPreCompactionCheckpoint = Effect.fn(
    "IdleCompactionService.flushPreCompactionCheckpoint",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly projectId: ProjectId;
    readonly currentSettings: ServerSettingsContract;
  }) {
    const fileSystem = Option.getOrUndefined(
      Option.orElse(yield* Effect.serviceOption(FileSystem.FileSystem), () => layerFileSystem),
    );
    const path = Option.getOrUndefined(
      Option.orElse(yield* Effect.serviceOption(Path.Path), () => layerPath),
    );
    const serverConfig = Option.getOrUndefined(
      Option.orElse(
        yield* Effect.serviceOption(ServerConfig.ServerConfig),
        () => layerServerConfig,
      ),
    );
    const telemetryMonitor = Option.getOrUndefined(
      Option.orElse(
        yield* Effect.serviceOption(ExecutionTelemetryMonitor.ExecutionTelemetryMonitor),
        () => layerTelemetryMonitor,
      ),
    );
    const threadManagement =
      Option.getOrUndefined(
        Option.orElse(
          yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService),
          () => layerThreadManagement,
        ),
      ) ??
      ({
        getThreadShell: (id: ThreadId) =>
          projections.getThread(id).pipe(Effect.orElseSucceed(() => null)),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

    let teamThreadId: ThreadId = input.threadId;
    let scratchpad: OrchestrationV2ThreadScratchpad | undefined;
    if (fileSystem !== undefined && path !== undefined && serverConfig !== undefined) {
      scratchpad = yield* readTeamScratchpad(input.threadId).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
      );
      teamThreadId = scratchpad.teamThreadId;
    }

    let telemetrySnapshot: ExecutionTelemetrySnapshot | undefined;
    if (telemetryMonitor !== undefined) {
      telemetrySnapshot = yield* telemetryMonitor.recordRecovery({
        scopeKey: String(teamThreadId),
        reason: "idle_compaction",
      });
    }

    if (
      fileSystem === undefined ||
      path === undefined ||
      serverConfig === undefined ||
      scratchpad === undefined ||
      !isPreCompactionPreservationActive(scratchpad, input.currentSettings, input.projectId)
    ) {
      return;
    }

    const scope = yield* teamScratchpadScope(teamThreadId).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
    );
    const note = buildPreCompactionCheckpointNote({
      triggerSummary: `Pre-compaction checkpoint before idle /compact (run ${input.runId}).`,
      checklist: scratchpad.checklist,
      entries: scratchpad.entries ?? [],
    });
    yield* recordAdaptiveStateToScratchpadStore(scope, {
      checkpoint: {
        note,
        heading: "Pre-Compaction Checkpoint",
        author: "system",
        scope: "team",
        tags: ["checkpoint", "pre-compaction", "idle-compact"],
        idempotencyKey: `idle-compact:${input.threadId}:${input.runId}`,
      },
      ...(telemetrySnapshot !== undefined ? { telemetry: telemetrySnapshot } : {}),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  });

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRunId: RunId) {
      let runId = completedRunId;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const claudeInstance = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver === "claudeAgent"
          : thread.providerInstanceId === "claudeAgent";
        if (
          !claudeInstance ||
          resolveIdleCompaction(current, thread.providerInstanceId) !== "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [runId],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        if (
          resolveIdleCompaction(current, records.thread.providerInstanceId) !==
            "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== runId) {
          runId = latestRun.id;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== runId) return;
        if (nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        yield* flushPreCompactionCheckpoint({
          threadId,
          runId,
          projectId: records.thread.projectId,
          currentSettings: current,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("pre-compaction checkpoint skipped", { threadId, runId, cause }),
          ),
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${runId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload.id))
          : Effect.void,
      ),
    );
  });
  return { start };
});
