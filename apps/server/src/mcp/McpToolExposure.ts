import {
  EC_MCP_TOOL_NAMES,
  isEcMcpServerName,
  parseMcpQualifiedToolName,
  resolveEcMcpToolId,
} from "@egresscode/shared/ecMcpToolPresentation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { DelegatedLineageRole } from "./delegatedRoleLineage.ts";

export const TOOL_SEARCH = "tool_search";

export const INSPECTOR_CORE_TOOLS: ReadonlySet<string> = new Set([
  "ec_ws_map",
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_ws_recent",
  "ec_lesson_read",
  "ec_lesson_search",
  "ec_scratchpad",
  "ec_checklist",
]);

export const PLANNER_CORE_TOOLS: ReadonlySet<string> = new Set([
  "ec_ws_map",
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_lesson_read",
  "ec_lesson_search",
  "ec_scratchpad",
  "ec_checklist",
  "ec_build_hint",
  "delegate_task",
  "task_status",
]);

export const PREVIEW_INSPECTION_TOOLS: ReadonlySet<string> = new Set([
  "preview_status",
  "preview_snapshot",
  "preview_wait_for",
]);

export const REVIEWER_CORE_TOOLS: ReadonlySet<string> = new Set([
  ...PREVIEW_INSPECTION_TOOLS,
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_diff",
  "ec_lesson_read",
  "ec_lesson_search",
  "ec_checklist",
  "ec_verify",
  "ec_verify_diff",
  "ec_candidate_evidence",
  "ec_build_hint",
]);

export const LESSON_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "ec_lesson_add",
  "ec_lesson_revise",
  "ec_lesson_record_observation",
]);

/** Tools hidden from Independent Reviewer tools/list (both eager and deferred). */
const REVIEWER_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "ec_scratchpad",
  "ec_thread_search",
  ...LESSON_WRITE_TOOLS,
]);

// Preview schemas stay discoverable without exceeding Coder's initial list budget.
export const CODER_CORE_TOOLS: ReadonlySet<string> = new Set([
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_ws_replace",
  "ec_scratchpad",
  "ec_checklist",
  "ec_lesson_read",
  "ec_lesson_search",
  "ec_lesson_add",
  "ec_verify",
  "ec_verify_diff",
  "ec_diff",
  "ec_build_hint",
]);

// Root threads (solo and team lead) share this list: lineage cannot tell them apart and one
// provider session serves both kinds of run. Lessons, build hints and candidate evidence stay
// callable through tool_search so direct workspace edits fit the initial list budget.
export const ORCHESTRATOR_CORE_TOOLS: ReadonlySet<string> = new Set([
  "ec_ws_search",
  "ec_ws_read",
  "ec_ws_replace",
  "delegate_task",
  "task_status",
  "task_cancel",
  "ec_scratchpad",
  "ec_checklist",
  "ec_diff",
  "ec_verify",
  "ec_verify_diff",
  "send_to_user",
]);

/** Root tools moved behind tool_search; registration and call authorization are unchanged. */
export const ORCHESTRATOR_SEARCHABLE_TOOLS: ReadonlySet<string> = new Set([
  "ec_candidate_evidence",
  "ec_lesson_read",
  "ec_lesson_search",
  "ec_build_hint",
]);

/** What a deferring client lists before it searches. Pi also declares the three orchestration tools and workspace read, search and replace direct. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "ec_scratchpad",
  "ec_checklist",
  "ec_lesson_read",
  "ec_lesson_search",
  "ec_lesson_add",
  "ec_build_hint",
  "ec_ws_map",
  "ec_ws_search",
  "ec_ws_symbols",
  "ec_ws_read",
  "ec_ws_replace",
  "ec_ws_recent",
  "ec_diff",
  "ec_verify",
  TOOL_SEARCH,
]);

function isDirectToolForRole(role: DelegatedLineageRole | undefined, tool: string): boolean {
  switch (role) {
    case "inspector":
      return INSPECTOR_CORE_TOOLS.has(tool);
    case "planner":
      return PLANNER_CORE_TOOLS.has(tool) || tool === TOOL_SEARCH;
    case "reviewer":
      return (
        (REVIEWER_CORE_TOOLS.has(tool) && tool !== "ec_candidate_evidence") || tool === TOOL_SEARCH
      );
    case "coder":
      return (CODER_CORE_TOOLS.has(tool) && tool !== "ec_build_hint") || tool === TOOL_SEARCH;
    case "designer":
      return !LESSON_WRITE_TOOLS.has(tool) && DIRECT_TOOLS.has(tool);
    case undefined:
      return ORCHESTRATOR_CORE_TOOLS.has(tool) || tool === TOOL_SEARCH;
    default:
      return DIRECT_TOOLS.has(tool);
  }
}

function isListedForRole(
  tool: string,
  role: DelegatedLineageRole | undefined,
  loaded: boolean,
): boolean {
  return (
    !(role === "reviewer" && REVIEWER_HIDDEN_TOOLS.has(tool)) &&
    !(role === "designer" && LESSON_WRITE_TOOLS.has(tool)) &&
    (isDirectToolForRole(role, tool) || (role !== "inspector" && loaded))
  );
}

const MAX_RESULTS = 10;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      roles?: readonly (DelegatedLineageRole | undefined)[],
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      role?: DelegatedLineageRole,
    ) => boolean;
  }
>()("ec/mcp/McpToolExposure") {}

const searchTerms = (query: string, toolNames: ReadonlySet<string>) => {
  const isKnownTool = (name: string) => toolNames.has(name) || EC_MCP_TOOL_NAMES.has(name);
  return (query.toLowerCase().match(/[a-z0-9_]+(?:(?:::|[./-])[a-z0-9_]+)*/gu) ?? []).flatMap(
    (token) => {
      const qualified = parseMcpQualifiedToolName(token);
      if (qualified) return qualified.isEcServer ? [qualified.tool] : [];

      const ecTool = resolveEcMcpToolId(token);
      if (ecTool) return [ecTool];

      const namespace =
        /^(?<server>[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?<separator>::|[./])(?<tool>[a-z0-9_]+)$/u.exec(
          token,
        )?.groups;
      if (namespace?.server && namespace.tool) {
        if (isEcMcpServerName(namespace.server)) return [namespace.tool];
        // Preserve ordinary query punctuation unless it qualifies a known tool.
        if (
          isKnownTool(namespace.tool) &&
          (namespace.separator === "::" || !namespace.server.split(".").every(isKnownTool))
        )
          return [];
      }

      return token.split(/[^a-z0-9_]+/u);
    },
  );
};

const score = (tool: ListedTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

export const make = (
  tools: () => ReadonlyArray<ListedTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, roles) {
      const available = tools();
      const terms = searchTerms(query, new Set(available.map(({ name }) => name.toLowerCase())));
      const found = available
        .filter(
          ({ name }) =>
            name !== TOOL_SEARCH &&
            (roles === undefined || roles.every((role) => isListedForRole(name, role, true))),
        )
        .map((tool) => ({ tool, score: score(tool, terms) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map((match) => match.tool);
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found;
    }),
    isListed: (providerSessionId, tool, role) =>
      isListedForRole(tool, role, loaded.get(providerSessionId)?.has(tool) === true),
  });
};
