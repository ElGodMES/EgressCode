import {
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@egresscode/contracts";
import { utf8TailSlice } from "@egresscode/shared/scratchpad";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Tool } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  findTeamDelegatedTaskContextByChildThread,
  mutateTeamChecklist,
  mutateTeamScratchpad,
  readTeamChecklist,
  readTeamScratchpadNotes,
  resolveTeamThreadId,
  teamScratchpadScope,
  type TeamScratchpadScope,
} from "../../../teamScratchpadStore.ts";
import { acpCallerInlineCapBytes } from "../../acpCallers.ts";
import {
  delegatedRoleFromPrompt,
  isIndependentReviewerRole,
  isLeafInspectorPrompt,
} from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, type Caller, loadCaller } from "../../threadAccess.ts";
import {
  resolvePathWithinAllowedRoots,
  resolveWorkspaceRootsContext,
  type WorkspaceRootsContext,
} from "../workspace/handlers.ts";
import { ScratchpadToolkit } from "./tools.ts";

const MAX_LINEAGE_DEPTH = 8;
const LEAF_INSPECTOR_SCRATCHPAD_MUTATION_DENIED =
  "Leaf Inspector threads have read-only access to ec_scratchpad (action: 'read' only).";
const LEAF_INSPECTOR_CHECKLIST_DENIED =
  "Leaf Inspector threads have read-only access to ec_checklist (action: 'read' only).";
const INDEPENDENT_REVIEWER_SCRATCHPAD_DENIED =
  "Independent Reviewer threads cannot access ec_scratchpad (zero-chat-context isolation policy). Use ec_checklist, ec_diff, and ec_verify instead.";

const isCallerIndependentReviewer = Effect.fn("ScratchpadHandlers.isCallerIndependentReviewer")(
  function* (scope: TeamScratchpadScope) {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const callerThreadId = invocation.thread?.threadId;
    if (callerThreadId === undefined) return false;

    const delegatedTask = yield* findTeamDelegatedTaskContextByChildThread(scope, callerThreadId);
    if (delegatedTask !== undefined && isIndependentReviewerRole(delegatedTask.ownerRole)) {
      return true;
    }

    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads
      .getThreadShell(callerThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return false;

    let current:
      | Pick<OrchestrationV2ThreadShell, "id" | "title" | "lineage" | "delegatedFrom">
      | undefined = shell;
    for (let depth = 0; depth < MAX_LINEAGE_DEPTH && current !== undefined; depth += 1) {
      if (current.delegatedFrom != null) {
        const { messages } = yield* threads
          .getThreadRecords(current.id, ["messages"], { messageRoles: ["user"] })
          .pipe(
            Effect.orElseSucceed(() => ({
              messages: [] as ReadonlyArray<{ readonly text: string }>,
            })),
          );
        const openingPrompt = messages[0]?.text;
        return isIndependentReviewerRole(
          delegatedRoleFromPrompt(openingPrompt),
          openingPrompt,
          current.title,
        );
      }
      const currentId: ThreadId = current.id;
      const parentId: ThreadId | null =
        current.lineage.relationshipToParent === "subagent" ? current.lineage.parentThreadId : null;
      if (parentId === null) return false;
      const parentRecord:
        | {
            readonly thread: Pick<
              OrchestrationV2ThreadShell,
              "id" | "title" | "lineage" | "delegatedFrom"
            >;
            readonly subagents: ReadonlyArray<{
              readonly origin: string;
              readonly childThreadId: ThreadId | null;
              readonly prompt: string;
            }>;
          }
        | undefined = yield* threads
        .getThreadRecords(parentId, ["subagents"], { subagentChildThreadIds: [currentId] })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (parentRecord === undefined) return false;
      const matchedTask = parentRecord.subagents.find(
        (task) => task.origin === "app_owned" && task.childThreadId === currentId,
      );
      if (
        matchedTask !== undefined &&
        isIndependentReviewerRole(
          delegatedRoleFromPrompt(matchedTask.prompt),
          matchedTask.prompt,
          current.title,
        )
      ) {
        return true;
      }
      current = parentRecord.thread;
    }
    return false;
  },
);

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

const isCallerLeafInspector = Effect.fn("ScratchpadHandlers.isCallerLeafInspector")(function* ({
  caller,
  threads,
}: Caller) {
  let childId = caller?.id ?? null;
  let parentId =
    caller?.lineage.relationshipToParent === "subagent" ? caller.lineage.parentThreadId : null;
  for (
    let depth = 0;
    depth < MAX_LINEAGE_DEPTH && childId !== null && parentId !== null;
    depth += 1
  ) {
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
          isLeafInspectorPrompt(task.prompt),
      )
    ) {
      return true;
    }
    childId = parent.id;
    parentId =
      parent.lineage.relationshipToParent === "subagent" ? parent.lineage.parentThreadId : null;
  }
  return false;
});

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
});

const resolveCallerInlineCapBytes = Effect.fn("ScratchpadHandlers.resolveCallerInlineCapBytes")(
  function* () {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const providerInstanceId = invocation.thread?.providerInstanceId;
    if (providerInstanceId === undefined) return undefined;
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providers = Option.isSome(registry) ? yield* registry.value.getProviders : undefined;
    const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const settings = Option.isSome(settingsService)
      ? yield* settingsService.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    return acpCallerInlineCapBytes({
      providerInstanceId,
      providers,
      providerInstances: settings?.providerInstances,
    });
  },
);

const scratchpadInlineHint = (capBytes: number) =>
  `[Older scratchpad text omitted to fit the ${capBytes}-byte ACP inline budget. Narrow the read with ec_scratchpad(action: "read", author, since, tail, maxBytes).]`;

// Bounds the serialized response (JSON escapes included), keeping the newest
// notes since reads return the scratchpad tail.
function capScratchpadReadForInline<
  T extends { readonly notes: string; readonly truncated: boolean },
>(response: T, capBytes: number): T {
  const serializedBytes = (value: T) => Buffer.byteLength(JSON.stringify(value), "utf8");
  if (serializedBytes(response) <= capBytes) return response;
  const hint = scratchpadInlineHint(capBytes);
  const withTail = (tail: string): T => ({
    ...response,
    truncated: true,
    notes: tail.length === 0 ? hint : `${hint}\n\n${tail}`,
  });
  let best = withTail("");
  if (serializedBytes(best) > capBytes) return best;
  let low = 0;
  let high = Buffer.byteLength(response.notes, "utf8");
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = withTail(utf8TailSlice(response.notes, mid));
    if (serializedBytes(candidate) <= capBytes) {
      low = mid;
      best = candidate;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

const scratchpad = Effect.fn("ScratchpadHandlers.ec_scratchpad")(function* (
  input: Tool.Parameters<typeof ScratchpadToolkit.tools.ec_scratchpad>,
) {
  const scope = yield* resolveCallerTeamScope();
  if (yield* isCallerIndependentReviewer(scope)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: INDEPENDENT_REVIEWER_SCRATCHPAD_DENIED,
    });
  }
  const rootsContext =
    input.root !== undefined ? yield* resolveOptionalWorkspaceRootsContext() : undefined;
  const canonicalRoot =
    input.root !== undefined
      ? yield* canonicalizeChecklistRootInput(input.root, rootsContext)
      : undefined;

  if (input.action === "read") {
    const hasStructuredRead =
      input.query !== undefined ||
      (input.files !== undefined && input.files.length > 0) ||
      input.root !== undefined ||
      input.scope !== undefined ||
      input.kind !== undefined ||
      input.verifiedOnly !== undefined ||
      input.includeStale !== undefined ||
      input.excludeHypotheses !== undefined;
    const result = yield* readTeamScratchpadNotes(scope, {
      limit: input.limit,
      tail: input.tail,
      since: input.since,
      author: input.author,
      maxBytes: input.maxBytes,
      query: input.query,
      files: input.files,
      root: canonicalRoot,
      scope: input.scope,
      kind: input.kind,
      verifiedOnly: input.verifiedOnly,
      includeStale: input.includeStale,
      excludeHypotheses: input.excludeHypotheses,
    });
    const response = {
      byteLength: result.byteLength,
      revision: result.revision,
      exists: result.exists,
      notes: result.notes,
      truncated: result.truncated,
      ...(hasStructuredRead && result.entries !== undefined ? { entries: result.entries } : {}),
    };
    const inlineCapBytes = yield* resolveCallerInlineCapBytes();
    return inlineCapBytes === undefined
      ? response
      : capScratchpadReadForInline(response, inlineCapBytes);
  }

  yield* requireMutatingScratchpadCaller();
  const hasStructuredWrite =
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

const checklist = Effect.fn("ScratchpadHandlers.ec_checklist")(function* (
  input: Tool.Parameters<typeof ScratchpadToolkit.tools.ec_checklist>,
) {
  const scope = yield* resolveCallerTeamScope();
  if (input.action === "read") {
    const result = yield* readTeamChecklist(scope);
    return {
      revision: result.revision,
      items: result.items,
    };
  }

  yield* requireMutatingChecklistCaller();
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

  const result = yield* mutateTeamChecklist(scope, {
    ...input,
    ...(canonicalRoot !== undefined ? { root: canonicalRoot } : {}),
    ...(canonicalItems !== undefined ? { items: canonicalItems } : {}),
    action: input.action,
  }).pipe(
    Effect.catchTags({
      ScratchpadValidationError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
    }),
  );
  return {
    revision: result.revision,
    items: result.items,
  };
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
