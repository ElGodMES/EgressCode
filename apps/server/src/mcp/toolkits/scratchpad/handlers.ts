import {
  isDelegatedAppThread,
  type OrchestrationV2ThreadScratchpadItem,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@egresscode/contracts";
import { MAX_LINEAGE_DEPTH, utf8TailSlice } from "@egresscode/shared/scratchpad";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Tool } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SimMemoryService from "../../../simMemory/SimMemoryService.ts";
import {
  hasDelegatedChecklistItemLineage,
  recordSimRunOutcomeBestEffort,
  resolveImplementationSimRunForLineage,
  resolveThreadSimRun,
} from "../../../simMemory/simRunOutcomeHelpers.ts";
import {
  CHECKLIST_PARTIAL_REVISION_SUFFIX,
  findTeamDelegatedTaskContextByChildThread,
  mutateTeamChecklistWithTargets,
  mutateTeamScratchpad,
  normalizeChecklistExpectedRevision,
  prioritizeChecklistHandoffs,
  readTeamChecklist,
  readTeamChecklistWithGeneration,
  readTeamDelegatedTaskBudgetHistory,
  readTeamScratchpadNotes,
  sha256Hex,
  resolveTeamThreadId,
  teamScratchpadScope,
  type TeamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import { callerInlineCapBytes } from "../../acpCallers.ts";
import {
  resolveWorkspaceCallerIdentity,
  resolveWorkspaceRunState,
} from "../../WorkspaceRunState.ts";
import { resolveDelegatedLineageAccess } from "../../delegatedRoleLineage.ts";
import { isIndependentReviewerRole, isLeafInspectorTask } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, type Caller, loadCaller, readCaller } from "../../threadAccess.ts";
import {
  resolvePathWithinAllowedRoots,
  resolveWorkspaceRootsContext,
  type WorkspaceRootsContext,
} from "../workspace/handlers.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import { type ScratchpadItemContext, ScratchpadToolkit } from "./tools.ts";

const LEAF_INSPECTOR_SCRATCHPAD_MUTATION_DENIED =
  "Leaf Inspector threads have read-only access to ec_scratchpad (action: 'read' only).";
const LEAF_INSPECTOR_CHECKLIST_DENIED =
  "Leaf Inspector threads have read-only access to ec_checklist (action: 'read' only).";
const INDEPENDENT_REVIEWER_SCRATCHPAD_DENIED =
  "Independent Reviewer threads cannot access ec_scratchpad (zero-chat-context isolation policy). Use ec_checklist, ec_diff, and ec_verify instead.";

const scratchpadAccess = Effect.fn("ScratchpadHandlers.scratchpadAccess")(function* (
  scope: TeamScratchpadScope,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const callerThreadId = invocation.thread?.threadId;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const delegatedTask =
    callerThreadId === undefined
      ? undefined
      : yield* findTeamDelegatedTaskContextByChildThread(scope, callerThreadId);
  const access = yield* resolveDelegatedLineageAccess(invocation, threads);
  return {
    independentReviewer:
      access.isIndependentReviewer || isIndependentReviewerRole(delegatedTask?.ownerRole),
    assignedId:
      delegatedTask?.checklistSettledKey === undefined ? delegatedTask?.checklistItemId : undefined,
    canSeeThreads:
      callerThreadId === scope.teamThreadId ||
      (access.roles.length > 0 &&
        access.roles.every((role) =>
          McpToolAccess.isToolListedForDelegatedRole(role, "ec_thread_search"),
        )),
  };
});

export const isCallerIndependentReviewer = Effect.fn(
  "ScratchpadHandlers.isCallerIndependentReviewer",
)(function* (scope: TeamScratchpadScope) {
  return (yield* scratchpadAccess(scope)).independentReviewer;
});

/**
 * The calling thread's team file pair. Subagents and delegated descendants
 * land on their top-level thread's pair in environment userdata; independent
 * threads (including forks) get their own.
 */
const resolveCallerTeamScope = Effect.fn("ScratchpadHandlers.resolveCallerTeamScope")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "Scratchpad");
  const teamThreadId = yield* resolveTeamThreadId(threadScope.thread.threadId);
  if (teamThreadId === null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return yield* teamScratchpadScope(teamThreadId);
});

export const isCallerLeafInspector = Effect.fn("ScratchpadHandlers.isCallerLeafInspector")(
  function* ({ caller, threads }: Caller) {
    let childId = caller?.id ?? null;
    let parentId =
      caller?.lineage.relationshipToParent === "subagent" ? caller.lineage.parentThreadId : null;
    const visited = new Set<ThreadId>();
    for (
      let depth = 0;
      depth < MAX_LINEAGE_DEPTH && childId !== null && parentId !== null;
      depth += 1
    ) {
      if (visited.has(childId)) return false;
      visited.add(childId);
      const { thread: parent, subagents } = yield* threads
        .getThreadRecords(parentId, ["subagents"])
        .pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to verify delegate lineage for scratchpad access.",
              }),
          ),
        );
      if (
        subagents.some(
          (task) =>
            task.origin === "app_owned" &&
            task.childThreadId === childId &&
            isLeafInspectorTask(task),
        )
      ) {
        return true;
      }
      childId = parent.id;
      parentId =
        parent.lineage.relationshipToParent === "subagent" ? parent.lineage.parentThreadId : null;
    }
    return false;
  },
);

const requireMutatingScratchpadCaller = Effect.fn(
  "ScratchpadHandlers.requireMutatingScratchpadCaller",
)(function* () {
  const context = yield* loadCaller();
  if (yield* isCallerLeafInspector(context)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LEAF_INSPECTOR_SCRATCHPAD_MUTATION_DENIED,
    });
  }
  yield* assertLiveCaller(context);
});

const requireMutatingChecklistCaller = Effect.fn(
  "ScratchpadHandlers.requireMutatingChecklistCaller",
)(function* () {
  const context = yield* loadCaller();
  if (yield* isCallerLeafInspector(context)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: LEAF_INSPECTOR_CHECKLIST_DENIED,
    });
  }
  yield* assertLiveCaller(context);
  return context;
});

const resolveCallerInlineCapBytes = Effect.fn("ScratchpadHandlers.resolveCallerInlineCapBytes")(
  function* () {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const providerInstanceId = invocation.thread?.providerInstanceId;
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providers = Option.isSome(registry) ? yield* registry.value.getProviders : undefined;
    const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const settings = Option.isSome(settingsService)
      ? yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    return callerInlineCapBytes({
      providerInstanceId,
      providers,
      providerInstances: settings?.providerInstances,
    });
  },
);

const scratchpadInlineHint = (capBytes: number) =>
  `[Older scratchpad text omitted to fit the ${capBytes}-byte ACP inline budget. Narrow the read with ec_scratchpad(action: "read", author, since, tail, maxBytes).]`;

const utf8PrefixSlice = (value: string, maxBytes: number): string => {
  if (maxBytes <= 0 || value.length === 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = Math.min(value.length, maxBytes);
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (Buffer.byteLength(value.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low > 0) {
    const code = value.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      low -= 1;
    }
  }
  return value.slice(0, low);
};

type ItemContext = typeof ScratchpadItemContext.Type;

interface ScratchpadReadInlineResponse<Entry extends { readonly text: string }> {
  readonly context?: ItemContext;
  readonly byteLength: number;
  readonly revision: string;
  readonly exists: boolean;
  readonly notes: string;
  readonly truncated: boolean;
  readonly entries?: ReadonlyArray<Entry> | undefined;
}

// Bounds the full serialized JSON response (escapes and structured entries included).
function capScratchpadReadForInline<Entry extends { readonly text: string }>(
  response: ScratchpadReadInlineResponse<Entry>,
  capBytes: number,
  keepMode: "head" | "tail" = "tail",
): ScratchpadReadInlineResponse<Entry> {
  const serializedBytes = (value: ScratchpadReadInlineResponse<Entry>) =>
    Buffer.byteLength(JSON.stringify(value), "utf8");
  const compact = response.entries?.length ? { ...response, notes: "" } : response;
  if (serializedBytes(compact) <= capBytes) return compact;
  const hint = scratchpadInlineHint(capBytes);
  const withNotes = (
    base: ScratchpadReadInlineResponse<Entry>,
    body: string,
  ): ScratchpadReadInlineResponse<Entry> => ({
    ...base,
    truncated: true,
    notes: body.length === 0 ? hint : `${hint}\n\n${body}`,
  });

  if (response.entries === undefined) {
    let best = withNotes(response, "");
    if (serializedBytes(best) > capBytes) {
      return { ...response, truncated: true, notes: "" };
    }
    let low = 0;
    let high = Buffer.byteLength(response.notes, "utf8");
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const candidate = withNotes(response, utf8TailSlice(response.notes, mid));
      if (serializedBytes(candidate) <= capBytes) {
        low = mid;
        best = candidate;
      } else {
        high = mid - 1;
      }
    }
    return best;
  }

  const entries = response.entries;
  const takeEntries = (count: number) =>
    keepMode === "head" ? entries.slice(0, count) : entries.slice(entries.length - count);
  const candidateForCount = (count: number): ScratchpadReadInlineResponse<Entry> => {
    const kept = takeEntries(count);
    return withNotes({ ...response, entries: kept }, "");
  };

  if (entries.length > 0 && serializedBytes(candidateForCount(1)) <= capBytes) {
    let low = 1;
    let high = entries.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (serializedBytes(candidateForCount(mid)) <= capBytes) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return candidateForCount(low);
  }

  if (entries.length > 0) {
    const single = keepMode === "head" ? entries[0]! : entries[entries.length - 1]!;
    const emptySingleBase: ScratchpadReadInlineResponse<Entry> = {
      ...response,
      entries: [{ ...single, text: "" }],
    };
    if (serializedBytes(withNotes(emptySingleBase, "")) <= capBytes) {
      let best = withNotes(emptySingleBase, "");
      let low = 0;
      let high = Buffer.byteLength(single.text, "utf8");
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const sliced =
          keepMode === "head" ? utf8PrefixSlice(single.text, mid) : utf8TailSlice(single.text, mid);
        const candidate = withNotes({ ...response, entries: [{ ...single, text: sliced }] }, "");
        if (serializedBytes(candidate) <= capBytes) {
          low = mid;
          best = candidate;
        } else {
          high = mid - 1;
        }
      }
      return best;
    }
  }

  const emptyEntriesBase: ScratchpadReadInlineResponse<Entry> = { ...response, entries: [] };
  let best = withNotes(emptyEntriesBase, "");
  if (serializedBytes(best) > capBytes) {
    return { ...emptyEntriesBase, truncated: true, notes: "" };
  }
  let low = 0;
  let high = Buffer.byteLength(response.notes, "utf8");
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const sliced =
      keepMode === "head"
        ? utf8PrefixSlice(response.notes, mid)
        : utf8TailSlice(response.notes, mid);
    const candidate = withNotes(emptyEntriesBase, sliced);
    if (serializedBytes(candidate) <= capBytes) {
      low = mid;
      best = candidate;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function scratchpadFilterSignature(filters: Record<string, unknown>): string {
  return JSON.stringify(filters);
}

const scratchpadReadDigest = (response: ScratchpadReadInlineResponse<{ readonly text: string }>) =>
  sha256Hex(JSON.stringify(response));

const readItemContext = Effect.fn("ScratchpadHandlers.readItemContext")(function* (
  scope: TeamScratchpadScope,
  id: string,
  canSeeThreads: boolean,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const { items } = yield* readTeamChecklist(scope);
  const item = items.find((candidate) => candidate.id === id);
  if (item === undefined) return undefined;
  const summarize = ({ id, text, status, owner }: OrchestrationV2ThreadScratchpadItem) => ({
    id,
    status,
    text: utf8PrefixSlice(text, 240),
    ...(owner === undefined ? {} : { owner }),
  });
  const dependencies: Array<ItemContext["item"]> = [];
  const threads: Array<ItemContext["threads"][number]> = [];
  const context = { item: summarize(item), dependencies, threads };
  let truncated = context.item.text !== item.text;
  const required = new Set(item.dependsOn);
  for (const prerequisite of items) {
    if (!required.has(prerequisite.id)) continue;
    const summary = summarize(prerequisite);
    dependencies.push(summary);
    if (jsonUtf8Bytes(context) > 1_536) {
      dependencies.pop();
      truncated = true;
      break;
    }
    if (summary.text !== prerequisite.text) truncated = true;
  }
  if (canSeeThreads) {
    const history = yield* readTeamDelegatedTaskBudgetHistory(scope);
    const seen = new Set([invocation.thread?.threadId]);
    const candidates = prioritizeChecklistHandoffs(
      history.filter(
        (task) =>
          task.childThreadId !== null &&
          task.childThreadId !== invocation.thread?.threadId &&
          task.checklistItemId !== undefined &&
          (task.checklistItemId === id || required.has(task.checklistItemId)),
      ),
      id,
      (task) => task.checklistItemId,
    );
    for (const {
      childThreadId,
      checklistItemId,
      taskId,
      ownerRole,
      scratchpadEntryId,
    } of candidates) {
      if (childThreadId === null || checklistItemId === undefined || seen.has(childThreadId))
        continue;
      if (seen.size > 8 || threads.length >= 4) {
        truncated = true;
        break;
      }
      seen.add(childThreadId);
      if (
        (yield* resolveTeamThreadId(childThreadId).pipe(Effect.orElseSucceed(() => null))) !==
        scope.teamThreadId
      )
        continue;
      threads.push({
        checklistItemId,
        taskId,
        threadId: childThreadId,
        link: McpInvocationContext.threadLinkFor(invocation, childThreadId),
        ...(scratchpadEntryId === undefined ? {} : { entryId: scratchpadEntryId }),
        ...(ownerRole === undefined ? {} : { role: ownerRole }),
      });
      if (jsonUtf8Bytes({ ...context, truncated: true }) > 3_072) {
        threads.pop();
        truncated = true;
        break;
      }
    }
  }
  return { ...context, ...(truncated ? { truncated } : {}) } satisfies ItemContext;
});

const scratchpad = Effect.fn("ScratchpadHandlers.ec_scratchpad")(function* (
  input: Tool.Parameters<typeof ScratchpadToolkit.tools.ec_scratchpad>,
) {
  const scope = yield* resolveCallerTeamScope();
  const access = yield* scratchpadAccess(scope);
  if (access.independentReviewer) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: INDEPENDENT_REVIEWER_SCRATCHPAD_DENIED,
    });
  }
  const checklistItemId =
    input.checklistItemId?.trim() ?? (input.action === "append" ? access.assignedId : undefined);
  if (
    checklistItemId !== undefined &&
    (!checklistItemId || (input.action !== "read" && input.action !== "append"))
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "A nonempty checklistItemId is only valid for read or append.",
    });
  }
  const rootsContext =
    input.root !== undefined ? yield* resolveOptionalWorkspaceRootsContext() : undefined;
  const canonicalRoot =
    input.root !== undefined
      ? yield* canonicalizeChecklistRootInput(input.root, rootsContext)
      : undefined;

  if (input.action === "read") {
    const hasRelevanceQuery =
      (input.query !== undefined && input.query.trim().length > 0) ||
      (input.files !== undefined && input.files.length > 0);
    const hasStructuredRead =
      checklistItemId !== undefined ||
      input.id !== undefined ||
      input.query !== undefined ||
      (input.files !== undefined && input.files.length > 0) ||
      input.root !== undefined ||
      input.scope !== undefined ||
      input.kind !== undefined ||
      input.verifiedOnly !== undefined ||
      input.includeStale !== undefined ||
      input.excludeHypotheses !== undefined;
    const inlineCapBytes = yield* resolveCallerInlineCapBytes();
    const limit =
      input.limit ?? (checklistItemId !== undefined && input.tail === undefined ? 5 : undefined);
    const effectiveMaxBytes =
      input.maxBytes !== undefined || hasStructuredRead
        ? Math.min(input.maxBytes ?? inlineCapBytes, inlineCapBytes)
        : undefined;
    const filters = {
      checklistItemId,
      id: input.id?.trim(),
      limit: limit ?? input.tail,
      since: input.since,
      author: input.author?.trim().toLowerCase(),
      maxBytes:
        checklistItemId !== undefined && input.maxBytes === undefined ? 2_048 : effectiveMaxBytes,
      query: input.query?.trim().toLowerCase(),
      files: input.files?.toSorted(),
      root: canonicalRoot,
      scope: input.scope,
      kind: input.kind,
      verifiedOnly: input.verifiedOnly,
      includeStale: input.includeStale,
      excludeHypotheses: input.excludeHypotheses,
    };
    const result = yield* readTeamScratchpadNotes(scope, {
      ...filters,
      limit,
      tail: input.tail,
      author: input.author,
    });
    const context =
      checklistItemId === undefined
        ? undefined
        : yield* readItemContext(scope, checklistItemId, access.canSeeThreads);
    const response = {
      ...(context === undefined ? {} : { context }),
      byteLength: result.byteLength,
      revision: result.revision,
      exists: result.exists,
      notes: result.notes,
      truncated: result.truncated,
      ...(hasStructuredRead && result.entries !== undefined ? { entries: result.entries } : {}),
    };
    const candidate = capScratchpadReadForInline(
      response,
      inlineCapBytes,
      hasRelevanceQuery ? "head" : "tail",
    );
    // A different item's append advances the file revision without changing this view.
    const digest = scratchpadReadDigest(
      checklistItemId === undefined ? candidate : { ...candidate, revision: "", byteLength: 0 },
    );
    const runState = yield* resolveWorkspaceRunState();
    const caller = yield* resolveWorkspaceCallerIdentity(runState);
    const read = {
      threadId: caller.threadId,
      runKey: caller.runKey,
      sessionKey: caller.sessionKey,
      teamThreadId: scope.teamThreadId,
      filterSignature: scratchpadFilterSignature({ ...filters, hasStructuredRead }),
      revision: digest,
    };
    if (runState.checkScratchpadRead({ ...read, force: input.force === true }).deduplicated) {
      return { unchanged: true, revision: result.revision, byteLength: result.byteLength };
    }
    runState.recordScratchpadRead({
      ...read,
      byteLength: result.byteLength,
      exists: result.exists,
    });
    return candidate;
  }

  yield* requireMutatingScratchpadCaller();
  if (
    checklistItemId !== undefined &&
    !(yield* readTeamChecklist(scope)).items.some((item) => item.id === checklistItemId)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass an existing checklistItemId from ec_checklist.",
    });
  }
  const hasStructuredWrite =
    checklistItemId !== undefined ||
    input.id !== undefined ||
    input.kind !== undefined ||
    input.scope !== undefined ||
    input.verified !== undefined ||
    input.confidence !== undefined ||
    input.root !== undefined ||
    (input.files !== undefined && input.files.length > 0) ||
    (input.tags !== undefined && input.tags.length > 0) ||
    input.supersedesId !== undefined ||
    input.ttlMinutes !== undefined ||
    input.expiresAt !== undefined;
  const result = yield* mutateTeamScratchpad(scope, {
    action: input.action,
    checklistItemId,
    note: input.note,
    author: input.author,
    heading: input.heading,
    expectedRevision: input.expectedRevision,
    id: input.id,
    kind: input.kind,
    scope: input.scope,
    verified: input.verified,
    confidence: input.confidence,
    root: canonicalRoot,
    files: input.files,
    tags: input.tags,
    supersedesId: input.supersedesId,
    ttlMinutes: input.ttlMinutes,
    expiresAt: input.expiresAt,
  });
  if (input.action !== "append") {
    (yield* resolveWorkspaceRunState()).invalidateScratchpadReads(scope.teamThreadId);
  }
  return {
    byteLength: result.byteLength,
    revision: result.revision,
    ...(hasStructuredWrite || result.deduplicated === true
      ? {
          ...(result.entryId !== undefined ? { entryId: result.entryId } : {}),
          ...(result.deduplicated !== undefined ? { deduplicated: result.deduplicated } : {}),
          ...(result.version !== undefined ? { version: result.version } : {}),
        }
      : {}),
  };
});

const resolveOptionalWorkspaceRootsContext = Effect.fn(
  "ScratchpadHandlers.resolveOptionalWorkspaceRootsContext",
)(function* () {
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (Option.isNone(projects) || Option.isNone(settings)) {
    return undefined;
  }
  return yield* resolveWorkspaceRootsContext().pipe(
    Effect.provideService(ProjectService.ProjectService, projects.value),
    Effect.provideService(ServerSettings.ServerSettingsService, settings.value),
    Effect.orElseSucceed(() => undefined),
  );
});

const canonicalizeChecklistRootInput = Effect.fn(
  "ScratchpadHandlers.canonicalizeChecklistRootInput",
)(function* (rawRoot: string, rootsContext: WorkspaceRootsContext | undefined) {
  if (rootsContext === undefined || rawRoot.trim().length === 0) return rawRoot;
  const matched = yield* resolvePathWithinAllowedRoots(rootsContext, rawRoot);
  return matched ?? rawRoot;
});

const applyChecklistMutation = Effect.fn("ScratchpadHandlers.applyChecklistMutation")(function* (
  scope: TeamScratchpadScope,
  input: Parameters<typeof mutateTeamChecklistWithTargets>[1],
  options?: Parameters<typeof mutateTeamChecklistWithTargets>[2],
) {
  const capBytes = options?.maxErrorBytes;
  const bound = (failure: OrchestratorMcpFailure) =>
    capBytes === undefined ? failure : boundMcpFailureForCaller(failure, capBytes);
  const result = yield* mutateTeamChecklistWithTargets(scope, input, options).pipe(
    Effect.catchTags({
      ScratchpadValidationError: (error) =>
        Effect.fail(
          bound(new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })),
        ),
    }),
    Effect.mapError(bound),
  );
  return {
    revision: result.checklist.revision,
    items: result.checklist.items,
    mutatedItemIds: result.mutatedItemIds,
  };
});

type ChecklistInput = Tool.Parameters<typeof ScratchpadToolkit.tools.ec_checklist>;

const extendChecklistCap = Effect.fn("ScratchpadHandlers.extendChecklistCap")(function* ({
  action: _action,
  checklistItemId,
  reason,
  additionalReviewRounds,
  additionalFixRounds,
  expectedRevision,
  ...unrelated
}: ChecklistInput & { readonly action: "extend_cap" }) {
  const context = yield* readCaller();
  const { caller, scope } = context;
  if (caller === undefined || scope.thread?.subagent === true || isDelegatedAppThread(caller)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only the active top-level lead may extend a checklist cap.",
    });
  }
  yield* assertLiveCaller(context);
  if (caller.activeRunId === null) {
    return yield* new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: "The calling lead no longer owns an active thread run.",
    });
  }

  if (Object.keys(unrelated).length > 0) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "For 'extend_cap', use checklistItemId and omit other checklist mutation fields.",
    });
  }
  const service = yield* Effect.serviceOption(OrchestratorMcpService);
  if (Option.isNone(service))
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Checklist cap admission is unavailable.",
    });
  const normalizedExpectedRevision = normalizeChecklistExpectedRevision(expectedRevision);
  const { revision, items, extension } = yield* service.value.requestChecklistCapExtension(scope, {
    checklistItemId,
    reason,
    reviewIncrement: additionalReviewRounds,
    fixIncrement: additionalFixRounds,
    expectedRevision: normalizedExpectedRevision,
  });
  const simMemory = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);
  const capRequest = items.find((item) => item.id === checklistItemId?.trim())?.capRequest;
  if (
    Option.isSome(simMemory) &&
    extension === "granted" &&
    checklistItemId !== undefined &&
    capRequest !== undefined &&
    (capRequest.status === "approved" || capRequest.status === "self_granted") &&
    (normalizedExpectedRevision === undefined ||
      capRequest.originRevision === normalizedExpectedRevision)
  ) {
    yield* Effect.gen(function* () {
      const teamScope = yield* resolveCallerTeamScope();
      const targetRun = yield* resolveImplementationSimRunForLineage({
        threads: context.threads,
        teamScope,
        checklistItemId: checklistItemId.trim(),
        preferLatest: true,
        requestedBy: Date.parse(capRequest.grant.recordedAt),
      });
      if (targetRun === undefined) return;
      yield* recordSimRunOutcomeBestEffort(simMemory, targetRun, {
        source: "checklist",
        result: "retry",
        key: `checklist:extend_cap:${checklistItemId.trim()}:${capRequest.requestId}`,
        summary: "Checklist cap extension granted",
        at: capRequest.grant.recordedAt,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Unable to attribute SIM checklist cap outcome", { cause }),
      ),
    );
  }
  return { revision, items, extension };
});

function slimChecklistItem({ id, text, status, owner }: OrchestrationV2ThreadScratchpadItem) {
  return { id, text, status, ...(owner !== undefined ? { owner } : {}) };
}

function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitStringFieldByJsonBytes(
  value: string,
  suffix: string,
  fits: (candidate: string) => boolean,
): string | undefined {
  if (fits(value)) return value;
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    let end = mid;
    if (end > 0 && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) {
      end -= 1;
    }
    if (fits(`${value.slice(0, end)}${suffix}`)) lo = mid;
    else hi = mid - 1;
  }
  if (lo === 0 && !fits(suffix)) return undefined;
  let end = lo;
  if (end > 0 && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, end)}${suffix}`;
}

function boundMcpFailureForCaller(
  failure: OrchestratorMcpFailure,
  capBytes: number,
): OrchestratorMcpFailure {
  if (jsonUtf8Bytes(failure) <= capBytes) return failure;
  const suffix = "...[truncated]";
  const boundedMessage =
    fitStringFieldByJsonBytes(
      failure.message,
      suffix,
      (message) =>
        jsonUtf8Bytes(new OrchestratorMcpFailure({ code: failure.code, message })) <= capBytes,
    ) ?? suffix;
  return new OrchestratorMcpFailure({ code: failure.code, message: boundedMessage });
}

function stripChecklistArrayDetails(
  item: OrchestrationV2ThreadScratchpadItem,
): OrchestrationV2ThreadScratchpadItem {
  const {
    files: _files,
    dependsOn: _dependsOn,
    verificationEvidence: _verificationEvidence,
    capExtensions: _capExtensions,
    ...rest
  } = item;
  return rest;
}

const SINGLE_DETAIL_FIELDS = [
  "root",
  "baseSha",
  "parentId",
  "discoveredFromId",
  "blockedReason",
  "failureReason",
  "capExtensionLimit",
  "verificationRetryCount",
  "consecutiveSameRootErrorCount",
  "lastRootErrorSignature",
  "circuitBreakerTripped",
  "circuitBreakerSummary",
  "lessonDistillationStatus",
  "distilledLessonId",
  "capRequest",
  "verifyCmd",
  "acceptanceCriteria",
  "candidateReview",
  "checkoutEvidence",
] as const;
type ChecklistSingleDetailField = (typeof SINGLE_DETAIL_FIELDS)[number];
type ChecklistCapExtensionEntry = NonNullable<
  OrchestrationV2ThreadScratchpadItem["capExtensions"]
>[number];

type ChecklistDetailSliceEntry =
  | {
      readonly field: ChecklistSingleDetailField;
      readonly value: NonNullable<OrchestrationV2ThreadScratchpadItem[ChecklistSingleDetailField]>;
    }
  | { readonly field: "files"; readonly value: string }
  | { readonly field: "dependsOn"; readonly value: string }
  | {
      readonly field: "verificationEvidence";
      readonly value: NonNullable<
        OrchestrationV2ThreadScratchpadItem["verificationEvidence"]
      >[number];
    }
  | { readonly field: "capExtensions"; readonly value: ChecklistCapExtensionEntry };

function flattenChecklistItemDetails(
  item: OrchestrationV2ThreadScratchpadItem,
): ChecklistDetailSliceEntry[] {
  const singles: ChecklistDetailSliceEntry[] = [];
  for (const field of SINGLE_DETAIL_FIELDS) {
    const value = item[field];
    if (value !== undefined) {
      singles.push({
        field,
        value: value as NonNullable<
          OrchestrationV2ThreadScratchpadItem[ChecklistSingleDetailField]
        >,
      });
    }
  }
  return [
    ...singles,
    ...(item.files ?? []).map((value) => ({ field: "files" as const, value })),
    ...(item.dependsOn ?? []).map((value) => ({ field: "dependsOn" as const, value })),
    ...(item.verificationEvidence ?? []).map((value) => ({
      field: "verificationEvidence" as const,
      value,
    })),
    ...(item.capExtensions ?? []).map((value) => ({ field: "capExtensions" as const, value })),
  ];
}

function assignChecklistDetailSlice(
  entries: ReadonlyArray<ChecklistDetailSliceEntry>,
): Partial<OrchestrationV2ThreadScratchpadItem> {
  const singles: {
    -readonly [
      K in keyof OrchestrationV2ThreadScratchpadItem
    ]?: OrchestrationV2ThreadScratchpadItem[K];
  } = {};
  const files: string[] = [];
  const dependsOn: string[] = [];
  const verificationEvidence: Array<
    NonNullable<OrchestrationV2ThreadScratchpadItem["verificationEvidence"]>[number]
  > = [];
  const capExtensions: ChecklistCapExtensionEntry[] = [];
  for (const entry of entries) {
    if (entry.field === "files") files.push(entry.value);
    else if (entry.field === "dependsOn") dependsOn.push(entry.value);
    else if (entry.field === "verificationEvidence") verificationEvidence.push(entry.value);
    else if (entry.field === "capExtensions") capExtensions.push(entry.value);
    else (singles as Record<string, unknown>)[entry.field] = entry.value;
  }
  return {
    ...singles,
    ...(files.length > 0 ? { files } : {}),
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
    ...(verificationEvidence.length > 0 ? { verificationEvidence } : {}),
    ...(capExtensions.length > 0 ? { capExtensions } : {}),
  };
}

function buildCompactSingleEntryPage(
  entry: ChecklistDetailSliceEntry,
  capBytes: number,
  buildResponse: (
    slice: ReadonlyArray<ChecklistDetailSliceEntry>,
    extraNote?: string,
  ) => {
    revision: string;
    items: OrchestrationV2ThreadScratchpadItem[];
    truncated: boolean;
    totalItems: number;
    detailTotal: number;
    nextDetailOffset?: number;
    note: string;
  },
) {
  const suffix = "...[truncated]";
  const truncatedNote = `Entry truncated to fit ${capBytes}-byte cap.`;
  const fitsSlice = (candidate: ChecklistDetailSliceEntry) =>
    jsonUtf8Bytes(buildResponse([candidate], truncatedNote)) <= capBytes;

  if (entry.field === "verificationEvidence") {
    type EvidenceEntry = Extract<
      ChecklistDetailSliceEntry,
      { readonly field: "verificationEvidence" }
    >["value"];
    const working: { -readonly [K in keyof EvidenceEntry]: EvidenceEntry[K] } = { ...entry.value };
    for (const key of ["receiptId", "command", "summary"] as const) {
      if (fitsSlice({ field: "verificationEvidence", value: working })) {
        return buildResponse([{ field: "verificationEvidence", value: working }], truncatedNote);
      }
      const raw = working[key];
      if (typeof raw !== "string") continue;
      if (key !== "summary") {
        const shrunk = fitStringFieldByJsonBytes(raw, suffix, (text) =>
          fitsSlice({
            field: "verificationEvidence",
            value: { ...working, [key]: text },
          }),
        );
        if (shrunk !== undefined) {
          working[key] = shrunk;
          return buildResponse([{ field: "verificationEvidence", value: working }], truncatedNote);
        }
        delete working[key];
      } else {
        const shrunk = fitStringFieldByJsonBytes(raw, suffix, (text) =>
          fitsSlice({
            field: "verificationEvidence",
            value: { ...working, summary: text },
          }),
        );
        if (shrunk !== undefined) {
          working.summary = shrunk;
          return buildResponse([{ field: "verificationEvidence", value: working }], truncatedNote);
        }
      }
    }
  } else if (entry.field === "capExtensions") {
    const shrunk = fitStringFieldByJsonBytes(entry.value.reason, suffix, (reason) =>
      fitsSlice({
        field: "capExtensions",
        value: { ...entry.value, reason },
      }),
    );
    if (shrunk !== undefined) {
      return buildResponse(
        [{ field: "capExtensions", value: { ...entry.value, reason: shrunk } }],
        truncatedNote,
      );
    }
  } else if (typeof entry.value === "string") {
    const shrunk = fitStringFieldByJsonBytes(entry.value, suffix, (text) =>
      fitsSlice({ field: entry.field, value: text } as ChecklistDetailSliceEntry),
    );
    if (shrunk !== undefined) {
      return buildResponse(
        [{ field: entry.field, value: shrunk } as ChecklistDetailSliceEntry],
        truncatedNote,
      );
    }
  }
  return buildResponse(
    [],
    `Single detail entry omitted because it exceeded the ${capBytes}-byte cap.`,
  );
}

function capChecklistForInline<
  Extra extends {
    readonly revision: string;
    readonly items: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>;
  },
>(
  response: Extra,
  capBytes: number,
  activeIds: ReadonlySet<string>,
  matchingItems = response.items,
  primaryIds: ReadonlySet<string> = activeIds,
  allowSingleItemDetailHint = false,
  isWholeChecklist = true,
) {
  let hasStrippedFields = false;
  const items: OrchestrationV2ThreadScratchpadItem[] = response.items.map((item) => {
    if (activeIds.has(item.id)) return item;
    const slim = slimChecklistItem(item);
    hasStrippedFields ||= Object.entries(item).some(
      ([key, value]) => value !== undefined && !Object.hasOwn(slim, key),
    );
    return slim;
  });
  const result = {
    ...response,
    revision: isWholeChecklist
      ? response.revision
      : `${response.revision}${CHECKLIST_PARTIAL_REVISION_SUFFIX}`,
    items,
  };
  if (
    !hasStrippedFields &&
    items.length === matchingItems.length &&
    jsonUtf8Bytes(result) <= capBytes
  ) {
    return result;
  }

  const originalSingleItem =
    allowSingleItemDetailHint && response.items.length === 1 ? response.items[0] : undefined;
  const originalDetailTotal =
    originalSingleItem === undefined ? 0 : flattenChecklistItemDetails(originalSingleItem).length;
  const defaultNote =
    'Use action="read" with id or offset/limit for omitted items or details. Use add_item/update_item/remove_item instead of set.';
  const detailCursorNote = (keptCount: number) =>
    `Item details trimmed (${keptCount}/${originalDetailTotal}). Pass action="read", id="${originalSingleItem!.id}", offset=${keptCount} for remaining entries.`;
  const reserveDetailCursor = originalSingleItem !== undefined && originalDetailTotal > 0;

  const partial = {
    ...result,
    revision: `${response.revision}${CHECKLIST_PARTIAL_REVISION_SUFFIX}`,
    truncated: true,
    totalItems: matchingItems.length,
    omittedItemIds: [] as string[],
    ...(reserveDetailCursor
      ? {
          detailTotal: originalDetailTotal,
          nextDetailOffset: originalDetailTotal,
          note: detailCursorNote(originalDetailTotal),
        }
      : { note: defaultNote }),
  } as typeof result & {
    revision: string;
    truncated: boolean;
    totalItems: number;
    omittedItemIds: string[];
    detailTotal?: number;
    nextDetailOffset?: number;
    note: string;
  };
  const baseBytes = jsonUtf8Bytes({ ...partial, items: [] });
  const itemBytes = items.map((item) => jsonUtf8Bytes(item));
  let itemsContentBytes = 0;
  for (const bytes of itemBytes) itemsContentBytes += bytes;
  const totalBytes = () =>
    baseBytes + itemsContentBytes + (items.length > 1 ? items.length - 1 : 0);
  const overCap = () => totalBytes() > capBytes;
  const removeItemAt = (index: number) => {
    itemsContentBytes -= itemBytes[index]!;
    items.splice(index, 1);
    itemBytes.splice(index, 1);
  };
  const replaceItemAt = (
    index: number,
    next: OrchestrationV2ThreadScratchpadItem,
    nextBytes = jsonUtf8Bytes(next),
  ) => {
    itemsContentBytes += nextBytes - itemBytes[index]!;
    items[index] = next;
    itemBytes[index] = nextBytes;
  };
  const discardGroup = (predicate: (item: OrchestrationV2ThreadScratchpadItem) => boolean) => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (!overCap()) break;
      if (!predicate(items[i]!)) continue;
      removeItemAt(i);
    }
  };
  const transformGroup = (
    predicate: (item: OrchestrationV2ThreadScratchpadItem) => boolean,
    transform: (item: OrchestrationV2ThreadScratchpadItem) => OrchestrationV2ThreadScratchpadItem,
  ) => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (!overCap()) break;
      if (!predicate(items[i]!)) continue;
      replaceItemAt(i, transform(items[i]!));
    }
  };
  const trimPrimaryArrays = () => {
    const arrayFields = ["capExtensions", "verificationEvidence", "dependsOn", "files"] as const;
    for (let i = items.length - 1; i >= 0; i--) {
      if (!overCap()) break;
      const candidate = items[i]!;
      if (!primaryIds.has(candidate.id)) continue;
      const working: {
        -readonly [
          K in keyof OrchestrationV2ThreadScratchpadItem
        ]: OrchestrationV2ThreadScratchpadItem[K];
      } = { ...candidate };
      for (const field of arrayFields) {
        const current = working[field];
        if (!overCap() || current === undefined || current.length === 0) continue;
        const withoutField: typeof working = { ...working };
        delete withoutField[field];
        const withoutFieldBytes = jsonUtf8Bytes(withoutField);
        const envelopeWithoutItem = totalBytes() - itemBytes[i]!;
        if (envelopeWithoutItem + withoutFieldBytes > capBytes) {
          delete working[field];
          replaceItemAt(i, withoutField, withoutFieldBytes);
          continue;
        }
        const allowedItemBytes = capBytes - envelopeWithoutItem;
        let lo = 0;
        let hi = current.length - 1;
        let bestItem: OrchestrationV2ThreadScratchpadItem = withoutField;
        let bestBytes = withoutFieldBytes;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          const nextCandidate = {
            ...working,
            [field]: current.slice(0, mid),
          } as OrchestrationV2ThreadScratchpadItem;
          const nextBytes = jsonUtf8Bytes(nextCandidate);
          if (nextBytes <= allowedItemBytes) {
            lo = mid;
            bestItem = nextCandidate;
            bestBytes = nextBytes;
          } else {
            hi = mid - 1;
          }
        }
        if (lo === 0) {
          delete working[field];
        } else {
          (working as Record<string, unknown>)[field] = current.slice(0, lo);
        }
        replaceItemAt(i, bestItem, bestBytes);
      }
    }
  };

  const trimPrimaryScalars = () => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (!overCap()) break;
      const candidate = items[i]!;
      if (!primaryIds.has(candidate.id)) continue;
      const slim = slimChecklistItem(candidate);
      const slimBytes = jsonUtf8Bytes(slim);
      if (totalBytes() - itemBytes[i]! + slimBytes > capBytes) {
        replaceItemAt(i, slim, slimBytes);
        continue;
      }
      const working: {
        -readonly [
          K in keyof OrchestrationV2ThreadScratchpadItem
        ]: OrchestrationV2ThreadScratchpadItem[K];
      } = {
        ...candidate,
      };
      for (let f = SINGLE_DETAIL_FIELDS.length - 1; f >= 0; f--) {
        if (!overCap()) break;
        const field = SINGLE_DETAIL_FIELDS[f]!;
        if (working[field] === undefined) continue;
        delete working[field];
        replaceItemAt(i, { ...working });
      }
    }
  };

  discardGroup((item) => !activeIds.has(item.id));
  transformGroup(
    (item) => activeIds.has(item.id) && !primaryIds.has(item.id),
    stripChecklistArrayDetails,
  );
  transformGroup((item) => activeIds.has(item.id) && !primaryIds.has(item.id), slimChecklistItem);
  discardGroup((item) => activeIds.has(item.id) && !primaryIds.has(item.id));
  trimPrimaryArrays();
  trimPrimaryScalars();
  transformGroup((item) => primaryIds.has(item.id), slimChecklistItem);
  discardGroup((item) => primaryIds.has(item.id));

  if (reserveDetailCursor) {
    const keptDetailCount =
      items.length === 1 && items[0]!.id === originalSingleItem.id
        ? flattenChecklistItemDetails(items[0]!).length
        : items.length === 0
          ? 0
          : originalDetailTotal;
    if (keptDetailCount < originalDetailTotal) {
      partial.detailTotal = originalDetailTotal;
      partial.nextDetailOffset = keptDetailCount;
      partial.note = detailCursorNote(keptDetailCount);
    } else {
      delete partial.detailTotal;
      delete partial.nextDetailOffset;
      partial.note = defaultNote;
    }
  }

  let bytes = jsonUtf8Bytes(partial);
  const retained = new Set(items.map((item) => item.id));
  for (const item of matchingItems) {
    if (retained.has(item.id)) continue;
    const addedBytes = jsonUtf8Bytes(item.id) + (partial.omittedItemIds.length > 0 ? 1 : 0);
    if (bytes + addedBytes > capBytes) continue;
    partial.omittedItemIds.push(item.id);
    bytes += addedBytes;
  }
  return partial;
}

const MAX_CHECKLIST_RECONCILIATION_STATES = 256;
const RECONCILED_CHECKLIST_NOTE =
  "All items at this revision have been read; this revision token can now authorize set or clear.";

interface ChecklistReconciliationState {
  readonly revision: string;
  readonly writeGeneration: number;
  readonly fullLabelIds: Set<string>;
  readonly reconciledIds: Set<string>;
  readonly detailOffsetsById: Map<string, Set<number>>;
  complete: boolean;
}

const checklistReconciliationStates = new Map<string, ChecklistReconciliationState>();

const resolveChecklistReconciliationKey = Effect.fn(
  "ScratchpadHandlers.resolveChecklistReconciliationKey",
)(function* (checklistPath: string) {
  const invocationOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const runState = yield* resolveWorkspaceRunState();
  const caller = yield* resolveWorkspaceCallerIdentity(runState).pipe(
    Effect.catchCause(() => Effect.undefined),
  );
  const threadId =
    caller?.threadId ??
    (Option.isSome(invocationOption) ? invocationOption.value.thread?.threadId : undefined);
  const sessionKey =
    caller?.sessionKey ??
    (Option.isSome(invocationOption) &&
    invocationOption.value.thread?.providerSessionId !== undefined
      ? `provider-session:${invocationOption.value.thread.providerSessionId}`
      : undefined);
  return threadId === undefined ? undefined : `${threadId}\0${sessionKey ?? ""}\0${checklistPath}`;
});

function getOrResetChecklistReconciliation(
  key: string,
  revision: string,
  writeGeneration: number,
): ChecklistReconciliationState {
  const existing = checklistReconciliationStates.get(key);
  if (
    existing !== undefined &&
    existing.revision === revision &&
    existing.writeGeneration === writeGeneration
  ) {
    checklistReconciliationStates.delete(key);
    checklistReconciliationStates.set(key, existing);
    return existing;
  }
  const fresh: ChecklistReconciliationState = {
    revision,
    writeGeneration,
    fullLabelIds: new Set(),
    reconciledIds: new Set(),
    detailOffsetsById: new Map(),
    complete: false,
  };
  checklistReconciliationStates.delete(key);
  checklistReconciliationStates.set(key, fresh);
  while (checklistReconciliationStates.size > MAX_CHECKLIST_RECONCILIATION_STATES) {
    const oldestKey = checklistReconciliationStates.keys().next().value;
    if (oldestKey === undefined) break;
    checklistReconciliationStates.delete(oldestKey);
  }
  return fresh;
}

function isCompleteChecklistItemObservation(
  returned: OrchestrationV2ThreadScratchpadItem,
  full: OrchestrationV2ThreadScratchpadItem | undefined,
): boolean {
  if (full === undefined) return false;
  return (
    returned === full ||
    (returned.text === full.text &&
      returned.owner === full.owner &&
      flattenChecklistItemDetails(full).length === 0)
  );
}

function recordChecklistDetailOffsets(
  state: ChecklistReconciliationState,
  itemId: string,
  start: number,
  end: number,
  fullDetailCount: number,
): void {
  const cappedEnd = Math.min(fullDetailCount, end);
  if (cappedEnd <= start) return;
  let offsets = state.detailOffsetsById.get(itemId);
  if (offsets === undefined) {
    offsets = new Set();
    state.detailOffsetsById.set(itemId, offsets);
  }
  for (let idx = start; idx < cappedEnd; idx++) {
    offsets.add(idx);
  }
}

function maybePromoteReconciledChecklistItem(
  state: ChecklistReconciliationState,
  itemId: string,
  fullDetailCount: number,
): void {
  if (!state.fullLabelIds.has(itemId)) return;
  if (
    fullDetailCount === 0 ||
    (state.detailOffsetsById.get(itemId)?.size ?? 0) >= fullDetailCount
  ) {
    state.reconciledIds.add(itemId);
    state.detailOffsetsById.delete(itemId);
  }
}

function recordChecklistReadReconciliation(
  key: string | undefined,
  revision: string,
  writeGeneration: number,
  allItems: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>,
  observation:
    | {
        readonly kind: "detail_page";
        readonly target: OrchestrationV2ThreadScratchpadItem;
        readonly start: number;
        readonly completeEntryCount: number;
        readonly deliveredFullLabel: boolean;
      }
    | {
        readonly kind: "list_or_target";
        readonly items: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>;
        readonly singleTargetId?: string | undefined;
      },
): boolean {
  if (key === undefined) return false;
  const state = getOrResetChecklistReconciliation(key, revision, writeGeneration);
  if (observation.kind === "detail_page") {
    const fullDetailCount = flattenChecklistItemDetails(observation.target).length;
    if (observation.deliveredFullLabel) {
      state.fullLabelIds.add(observation.target.id);
    }
    if (fullDetailCount > 0 && observation.completeEntryCount > 0) {
      recordChecklistDetailOffsets(
        state,
        observation.target.id,
        observation.start,
        observation.start + observation.completeEntryCount,
        fullDetailCount,
      );
    }
    maybePromoteReconciledChecklistItem(state, observation.target.id, fullDetailCount);
  } else {
    const fullById = new Map(allItems.map((item) => [item.id, item]));
    for (const returned of observation.items) {
      const full = fullById.get(returned.id);
      if (full === undefined) continue;
      const fullDetailCount = flattenChecklistItemDetails(full).length;
      if (isCompleteChecklistItemObservation(returned, full)) {
        state.fullLabelIds.add(full.id);
        state.reconciledIds.add(full.id);
        state.detailOffsetsById.delete(full.id);
      } else if (returned.text === full.text && returned.owner === full.owner) {
        state.fullLabelIds.add(full.id);
        if (observation.singleTargetId === full.id) {
          const keptCount = flattenChecklistItemDetails(returned).length;
          recordChecklistDetailOffsets(state, full.id, 0, keptCount, fullDetailCount);
        }
        maybePromoteReconciledChecklistItem(state, full.id, fullDetailCount);
      }
    }
  }
  state.complete =
    allItems.length > 0 && allItems.every((item) => state.reconciledIds.has(item.id));
  return state.complete;
}

function authorizePartialChecklistRevision(
  key: string | undefined,
  context: {
    readonly normalizedExpectedRevision: string;
    readonly currentRevision: string;
    readonly writeGeneration: number;
  },
): "authorized" | "conflict" | "unreconciled" {
  if (key === undefined) return "unreconciled";
  const existing = checklistReconciliationStates.get(key);
  if (
    existing === undefined ||
    !existing.complete ||
    existing.revision !== context.normalizedExpectedRevision
  ) {
    return "unreconciled";
  }
  if (context.currentRevision !== existing.revision) {
    return "conflict";
  }
  if (context.writeGeneration !== existing.writeGeneration) {
    checklistReconciliationStates.delete(key);
    return "unreconciled";
  }
  return "authorized";
}

const checklist = Effect.fn("ScratchpadHandlers.ec_checklist")(function* (input: ChecklistInput) {
  const capBytes = yield* resolveCallerInlineCapBytes();
  if (input.action === "extend_cap") {
    const response = yield* extendChecklistCap({ ...input, action: input.action });
    const primaryIds = new Set(input.checklistItemId?.trim() ? [input.checklistItemId.trim()] : []);
    const activeIds = new Set(primaryIds);
    for (const item of response.items) {
      if (item.status === "in_progress") activeIds.add(item.id);
    }
    return capChecklistForInline(response, capBytes, activeIds, response.items, primaryIds);
  }

  const scope = yield* resolveCallerTeamScope();
  const reconciliationKey = yield* resolveChecklistReconciliationKey(scope.checklistPath);
  if (input.action === "read") {
    const { checklist: result, writeGeneration } = yield* readTeamChecklistWithGeneration(scope);
    const ids = [input.id?.trim(), input.checklistItemId?.trim()].filter(
      (id): id is string => id !== undefined && id.length > 0,
    );
    const uniqueIds = [...new Set(ids)];
    const owner = input.owner?.trim();
    const hasFilter =
      uniqueIds.length > 0 ||
      input.status !== undefined ||
      input.onlyCompleted === true ||
      owner !== undefined;
    const filtered = result.items.filter(
      (item) =>
        uniqueIds.every((id) => item.id === id) &&
        (input.status === undefined || item.status === input.status) &&
        (input.onlyCompleted !== true || item.status === "completed") &&
        (owner === undefined || item.owner === owner),
    );
    const singleTarget = uniqueIds.length === 1 && filtered.length === 1 ? filtered[0] : undefined;
    const shouldPageSingleItemDetails = singleTarget !== undefined && input.offset !== undefined;
    if (shouldPageSingleItemDetails) {
      const fullEntries = flattenChecklistItemDetails(singleTarget);
      const start = Math.min(input.offset ?? 0, fullEntries.length);
      const end =
        input.limit === undefined
          ? fullEntries.length
          : Math.min(start + input.limit, fullEntries.length);
      const kept = fullEntries.slice(start, end);
      const buildPageWithBase = (
        itemBase: ReturnType<typeof slimChecklistItem>,
        slice: ReadonlyArray<ChecklistDetailSliceEntry>,
        extraNote?: string,
        advanceCount = slice.length,
      ) => {
        const nextOffset = start + advanceCount;
        const pageItem: OrchestrationV2ThreadScratchpadItem = {
          ...itemBase,
          ...assignChecklistDetailSlice(slice),
        };
        const hasMore = nextOffset < fullEntries.length;
        const rangeNote = hasMore
          ? `Showing details[${start}..${Math.max(start, nextOffset - 1)}] of ${fullEntries.length}. Pass offset=${nextOffset} with id="${singleTarget.id}" for more.`
          : `Showing details[${start}..${Math.max(start, nextOffset - 1)}] of ${fullEntries.length}.`;
        return {
          revision: `${result.revision}${CHECKLIST_PARTIAL_REVISION_SUFFIX}`,
          items: [pageItem],
          truncated: true,
          totalItems: filtered.length,
          detailTotal: fullEntries.length,
          ...(hasMore ? { nextDetailOffset: nextOffset } : {}),
          note: extraNote === undefined ? rangeNote : `${extraNote} ${rangeNote}`,
        };
      };
      const rawBase = slimChecklistItem(singleTarget);
      let baseItem = rawBase;
      const baseOnlyNote = `Item summary fields truncated to fit ${capBytes}-byte cap.`;
      const baseCheckAdvance = kept.length > 0 ? 1 : 0;
      const baseFitsSinglePage =
        jsonUtf8Bytes(buildPageWithBase(rawBase, [], undefined, baseCheckAdvance)) <= capBytes &&
        (kept.length === 0 ||
          jsonUtf8Bytes(rawBase) <= Math.min(capBytes, 4_096) ||
          jsonUtf8Bytes(buildPageWithBase(rawBase, [kept[0]!], undefined, 1)) <= capBytes);
      let baseTruncated = false;
      if (!baseFitsSinglePage) {
        baseTruncated = true;
        const suffix = "...[truncated]";
        const workingBase: {
          id: string;
          text: string;
          status: OrchestrationV2ThreadScratchpadItem["status"];
          owner?: string;
        } = { ...rawBase };
        if (workingBase.owner !== undefined && jsonUtf8Bytes(workingBase.owner) > 256) {
          const shrunkOwner = fitStringFieldByJsonBytes(
            workingBase.owner,
            suffix,
            (owner) => jsonUtf8Bytes(owner) <= 256,
          );
          if (shrunkOwner !== undefined) workingBase.owner = shrunkOwner;
          else delete workingBase.owner;
        }
        const baseDetailBudget =
          fullEntries.length > 0
            ? Math.min(capBytes, Math.max(256, Math.floor(capBytes / 4)), 2_048)
            : capBytes;
        const shrunkText = fitStringFieldByJsonBytes(workingBase.text, suffix, (text) => {
          const candidate = { ...workingBase, text };
          return (
            jsonUtf8Bytes(candidate) <= baseDetailBudget &&
            jsonUtf8Bytes(buildPageWithBase(candidate, [], baseOnlyNote, baseCheckAdvance)) <=
              capBytes
          );
        });
        workingBase.text = shrunkText ?? "";
        baseItem = workingBase;
      }
      const buildPage = (
        slice: ReadonlyArray<ChecklistDetailSliceEntry>,
        extraNote?: string,
        advanceCount = slice.length,
      ) => {
        const combinedNote = baseTruncated
          ? extraNote === undefined
            ? baseOnlyNote
            : `${baseOnlyNote} ${extraNote}`
          : extraNote;
        return buildPageWithBase(baseItem, slice, combinedNote, advanceCount);
      };
      let response: {
        revision: string;
        items: OrchestrationV2ThreadScratchpadItem[];
        truncated?: boolean;
        totalItems?: number;
        detailTotal?: number;
        nextDetailOffset?: number;
        note?: string;
      } = buildPage(kept);
      let completeEntryCount = kept.length;
      let labelTruncated = baseTruncated;
      if (kept.length > 1 && jsonUtf8Bytes(response) > capBytes) {
        let lo = 1;
        let hi = kept.length - 1;
        let bestCount = 1;
        let bestResponse = buildPage(kept.slice(0, 1));
        if (jsonUtf8Bytes(bestResponse) <= capBytes) {
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            const candidate = buildPage(kept.slice(0, mid));
            if (jsonUtf8Bytes(candidate) <= capBytes) {
              lo = mid;
              bestCount = mid;
              bestResponse = candidate;
            } else {
              hi = mid - 1;
            }
          }
        }
        kept.length = bestCount;
        completeEntryCount = bestCount;
        response = bestResponse;
      }
      if (kept.length === 1 && jsonUtf8Bytes(response) > capBytes) {
        const { note: _omittedNote, ...withoutNote } = response;
        if (jsonUtf8Bytes(withoutNote) <= capBytes) {
          response = withoutNote;
        } else {
          const {
            totalItems: _omittedTotal,
            detailTotal: _omittedDetailTotal,
            ...minimal
          } = withoutNote;
          if (jsonUtf8Bytes(minimal) <= capBytes) {
            response = minimal;
          } else {
            completeEntryCount = 0;
            response = buildCompactSingleEntryPage(kept[0]!, capBytes, (slice, extraNote) =>
              buildPage(slice, extraNote, 1),
            );
          }
        }
      }
      if (jsonUtf8Bytes(response) > capBytes) {
        completeEntryCount = 0;
        response = buildPage(
          [],
          `Detail page exceeded the ${capBytes}-byte cap; omitting payload.`,
          kept.length > 0 ? 1 : 0,
        );
      }
      if (jsonUtf8Bytes(response) > capBytes) {
        const { note: _omittedNote, ...withoutNote } = response;
        if (jsonUtf8Bytes(withoutNote) <= capBytes) {
          response = withoutNote;
        } else {
          const {
            totalItems: _omittedTotal,
            detailTotal: _omittedDetailTotal,
            ...minimal
          } = withoutNote;
          if (jsonUtf8Bytes(minimal) <= capBytes) {
            response = minimal;
          } else {
            labelTruncated = true;
            completeEntryCount = 0;
            const bareItem: OrchestrationV2ThreadScratchpadItem = {
              id: singleTarget.id,
              text: "",
              status: singleTarget.status,
            };
            const bareMinimal = { ...minimal, items: [bareItem] };
            response =
              jsonUtf8Bytes(bareMinimal) <= capBytes ? bareMinimal : { ...minimal, items: [] };
          }
        }
      }
      const deliveredFullLabel =
        !labelTruncated &&
        response.items.length === 1 &&
        response.items[0]!.id === singleTarget.id &&
        response.items[0]!.text === singleTarget.text &&
        response.items[0]!.owner === singleTarget.owner;
      const allReconciled = recordChecklistReadReconciliation(
        reconciliationKey,
        result.revision,
        writeGeneration,
        result.items,
        {
          kind: "detail_page",
          target: singleTarget,
          start,
          completeEntryCount,
          deliveredFullLabel,
        },
      );
      if (allReconciled && response.note !== undefined && response.nextDetailOffset === undefined) {
        const candidate = {
          ...response,
          note: `${response.note} ${RECONCILED_CHECKLIST_NOTE}`,
        };
        if (jsonUtf8Bytes(candidate) <= capBytes) {
          return candidate;
        }
      }
      return response;
    }
    const offset = input.offset ?? 0;
    const items = filtered.slice(
      offset,
      input.limit === undefined ? undefined : offset + input.limit,
    );
    const primaryIds = new Set(uniqueIds);
    const activeIds = new Set(
      uniqueIds.length > 0
        ? uniqueIds
        : items.filter((item) => item.status === "in_progress").map((item) => item.id),
    );
    const capped = capChecklistForInline(
      { revision: result.revision, items },
      capBytes,
      activeIds,
      filtered,
      primaryIds,
      uniqueIds.length === 1,
      !hasFilter && filtered.length === result.items.length,
    );
    const allReconciled = recordChecklistReadReconciliation(
      reconciliationKey,
      result.revision,
      writeGeneration,
      result.items,
      {
        kind: "list_or_target",
        items: capped.items,
        singleTargetId: singleTarget?.id,
      },
    );
    if (
      allReconciled &&
      "note" in capped &&
      typeof capped.note === "string" &&
      !("nextDetailOffset" in capped) &&
      capped.revision.endsWith(CHECKLIST_PARTIAL_REVISION_SUFFIX)
    ) {
      const candidate = { ...capped, note: RECONCILED_CHECKLIST_NOTE };
      if (jsonUtf8Bytes(candidate) <= capBytes) {
        return candidate;
      }
    }
    return capped;
  }

  const context = yield* requireMutatingChecklistCaller();
  const simMemory = yield* Effect.serviceOption(SimMemoryService.SimMemoryService);
  const hasRootInput =
    input.root !== undefined || input.items?.some((item) => item.root !== undefined) === true;
  const rootsContext = hasRootInput ? yield* resolveOptionalWorkspaceRootsContext() : undefined;
  const canonicalRoot =
    input.root !== undefined
      ? yield* canonicalizeChecklistRootInput(input.root, rootsContext)
      : undefined;
  const canonicalItems =
    input.items !== undefined
      ? yield* Effect.forEach(input.items, (item) =>
          item.root !== undefined
            ? canonicalizeChecklistRootInput(item.root, rootsContext).pipe(
                Effect.map((root) => ({ ...item, root })),
              )
            : Effect.succeed(item),
        )
      : undefined;

  const beforeItems = Option.isNone(simMemory)
    ? undefined
    : yield* Effect.gen(function* () {
        if (yield* isCallerIndependentReviewer(scope)) return undefined;
        return (yield* readTeamChecklist(scope)).items;
      }).pipe(Effect.catchCause(() => Effect.undefined));
  const updated = yield* applyChecklistMutation(
    scope,
    {
      ...input,
      ...(canonicalRoot !== undefined ? { root: canonicalRoot } : {}),
      ...(canonicalItems !== undefined ? { items: canonicalItems } : {}),
      authorizedCandidateRoots: rootsContext?.realPathByAllowedRoot,
      action: input.action,
    },
    {
      authorizePartialRevision: (revisionContext) =>
        authorizePartialChecklistRevision(reconciliationKey, revisionContext),
      maxErrorBytes: capBytes,
    },
  );
  if (beforeItems !== undefined) {
    for (const after of updated.items) {
      const before = beforeItems.find((item) => item.id === after.id);
      const completed =
        before?.status !== "completed" &&
        after.status === "completed" &&
        ((after.checkoutEvidence?.freshness === "current" &&
          after.checkoutEvidence.outcome === "passed") ||
          after.verificationEvidence?.some((entry) => entry.passed === true) === true);
      const failed = before?.status !== "failed" && after.status === "failed";
      const reassigned = input.action === "reassign_item" && after.id === input.id?.trim();
      const retried =
        reassigned ||
        ((before?.status === "failed" || before?.status === "blocked") &&
          (after.status === "in_progress" || after.status === "pending"));
      if (!completed && !failed && !retried) continue;
      const targetRun =
        (yield* resolveImplementationSimRunForLineage({
          threads: context.threads,
          teamScope: scope,
          checklistItemId: after.id,
          preferLatest: true,
        })) ??
        (retried ||
        context.caller === undefined ||
        before?.claim !== undefined ||
        (yield* hasDelegatedChecklistItemLineage(scope, after))
          ? undefined
          : yield* resolveThreadSimRun(
              context.threads,
              context.caller.id,
              context.caller.activeRunId,
            ));
      if (targetRun === undefined) continue;
      const result = completed ? "pass" : failed ? "fail" : "retry";
      const key = completed
        ? `checklist:complete:${after.id}:${targetRun.runId}`
        : failed
          ? `checklist:fail:${after.id}:${targetRun.runId}`
          : `checklist:retry:${after.id}:${targetRun.runId}:${after.verificationRetryCount ?? 0}`;
      yield* recordSimRunOutcomeBestEffort(simMemory, targetRun, {
        source: "checklist",
        key,
        result,
        summary: completed
          ? "Checklist item completed with passing verification"
          : failed
            ? "Checklist item failed"
            : "Checklist item retried",
        at: DateTime.formatIso(yield* DateTime.now),
      });
    }
  }
  const primaryIds = new Set(updated.mutatedItemIds);
  const activeIds = new Set(primaryIds);
  for (const item of updated.items) {
    if (item.status === "in_progress") activeIds.add(item.id);
  }
  return capChecklistForInline(
    { revision: updated.revision, items: updated.items },
    capBytes,
    activeIds,
    updated.items,
    primaryIds,
  );
});

const handlers = {
  ec_scratchpad: McpToolAccess.either(
    (input) => input.action === "read",
    McpToolAccess.readsAsCaller((input) => scratchpad(input)),
    McpToolAccess.actsAsCaller((input) => scratchpad(input)),
  ),
  ec_checklist: McpToolAccess.either(
    (input) => input.action === "read",
    McpToolAccess.readsAsCaller((input) => checklist(input)),
    McpToolAccess.actsAsCaller((input) => checklist(input)),
  ),
} satisfies McpToolAccess.Handlers<typeof ScratchpadToolkit.tools>;

export const layer = McpToolAccess.toLayer(ScratchpadToolkit, handlers);
