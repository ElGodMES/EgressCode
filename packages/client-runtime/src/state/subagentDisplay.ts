import type {
  ModelSelection,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2ThreadShell,
  OrchestrationProjectShell,
  ProviderInstanceId,
  ProviderOptionDescriptor,
  ServerProvider,
  RunId,
  TurnItemId,
} from "@egresscode/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@egresscode/shared/model";
import { stripDelegatedPromptMarker } from "@egresscode/shared/delegatedPrompt";
import { fileBasename } from "@egresscode/shared/path";
import {
  isEcMcpServerName,
  resolveEcMcpToolDefinition,
  unwrapMcpWrapperToolCall,
} from "@egresscode/shared/ecMcpToolPresentation";
import { compactDynamicToolOutput } from "@egresscode/shared/toolOutput";
import { ecToolResultIndicatesFailure } from "../ecToolSummary.ts";
import { resolveModelShortName } from "../providerClients.ts";
import { isTerminalSubagentStatus } from "./subagentRuntime.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export function subagentGroupSummary(
  members: ReadonlyArray<{ readonly status: OrchestrationV2TurnItemStatus }>,
  resolve: MFunctionType = mFallback,
) {
  const active = members.some(
    ({ status }) => status === "pending" || status === "running" || status === "waiting",
  );
  return {
    label: active
      ? resolve(
          msg(
            "{count, plural, one {Kicked off {count} subagent} other {Kicked off {count} subagents}}",
            {
              count: members.length,
            },
          ),
        )
      : resolve(
          msg("{count, plural, one {Ran {count} subagent} other {Ran {count} subagents}}", {
            count: members.length,
          }),
        ),
    active,
    failed: members.some(({ status }) => status === "failed"),
  };
}

const SUBAGENT_STATUS_COUNTS = {
  working: msg("{count} working"),
  done: msg("{count} done"),
  failed: msg("{count} failed"),
  stopped: msg("{count} stopped"),
  idle: msg("{count} idle"),
};

export function summarizeSubagentStatuses(
  statuses: ReadonlyArray<OrchestrationV2TurnItemStatus>,
  resolve: MFunctionType = mFallback,
): string {
  const counts = { working: 0, done: 0, failed: 0, stopped: 0, idle: 0 };
  for (const status of statuses) {
    if (status === "pending" || status === "running" || status === "waiting") counts.working += 1;
    else if (status === "completed") counts.done += 1;
    else if (status === "failed") counts.failed += 1;
    else if (status === "idle") counts.idle += 1;
    else counts.stopped += 1;
  }
  return (Object.keys(counts) as Array<keyof typeof counts>)
    .filter((key) => counts[key] > 0)
    .map((key) => resolve(SUBAGENT_STATUS_COUNTS[key], { count: counts[key] }))
    .join(" · ");
}

export function formatSubagentDisplayTitle(title: string): string {
  const displayTitle = stripDelegatedPromptMarker(title.replace(/^Subagent:\s*/i, ""));
  const path = /^\/root\/(?:[^/]+\/)*([^/]+)\/?$/u.exec(displayTitle);
  if (path === null) return displayTitle;

  const name = path[1]!.replace(/[_\s]+/gu, " ").trim();
  return name.replace(/(^|\s)\S/gu, (letter) => letter.toUpperCase()) || displayTitle;
}

export function resolveSubagentMetadata(
  input: {
    readonly model: string | null;
    readonly modelSelection?: Pick<ModelSelection, "model"> | undefined;
    readonly provider?: Pick<ServerProvider, "driver" | "models"> | null | undefined;
    readonly parentThread?:
      | Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">
      | null
      | undefined;
    readonly childThread?:
      | Pick<OrchestrationV2ThreadShell, "branch" | "worktreePath">
      | null
      | undefined;
    readonly parentProject?: Pick<OrchestrationProjectShell, "workspaceRoot"> | null | undefined;
    readonly childProject?:
      | Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot">
      | null
      | undefined;
  },
  resolve: MFunctionType = mFallback,
) {
  const model = input.model?.trim() || input.modelSelection?.model.trim();
  const slug = input.provider
    ? resolveSelectableModel(input.provider.driver, model, input.provider.models)
    : model;
  const catalogModel = input.provider?.models.find((candidate) => candidate.slug === slug);
  const reportedLabel = catalogModel
    ? (resolveModelShortName(catalogModel, input.provider?.driver) ?? catalogModel.name)
    : model
      ? formatModelSlugName(model)
      : resolve(msg("Not reported"));
  const qualifier = catalogModel?.subProvider?.trim();
  const modelLabel = qualifier
    ? reportedLabel
        .replace(
          new RegExp(
            `^${qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[.:/-]\\s*|\\s+)`,
            "iu",
          ),
          "",
        )
        .trim() || reportedLabel
    : reportedLabel;
  const parentWorkspace = input.parentThread?.worktreePath ?? input.parentProject?.workspaceRoot;
  const childWorkspace = input.childThread?.worktreePath ?? input.childProject?.workspaceRoot;
  const workspace = [
    ...(input.parentThread &&
    input.childProject &&
    input.childProject.id !== input.parentThread.projectId
      ? [
          {
            label: resolve(msg("Project", { $context: "field label" })),
            value: input.childProject.title,
          },
        ]
      : []),
    ...(parentWorkspace && childWorkspace && parentWorkspace !== childWorkspace
      ? [
          {
            label: input.childThread?.branch
              ? resolve(msg("Branch", { $context: "field label" }))
              : input.childThread?.worktreePath
                ? resolve(msg("Worktree", { $context: "field label" }))
                : resolve(msg("Workspace", { $context: "field label" })),
            value: input.childThread?.branch ?? fileBasename(childWorkspace),
          },
        ]
      : []),
  ];
  return { modelLabel, modelSlug: slug ?? model ?? null, workspace };
}

// Mirrors REASONING_EFFORT_OPTION_IDS plus speed options handled separately in subagent cards.
const SUBAGENT_EXCLUDED_OPTION_IDS: ReadonlySet<string> = new Set([
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "fastMode",
  "serviceTier",
]);

function humanizeSubagentOptionToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const spaced = trimmed
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (spaced.length === 0) return trimmed;
  return spaced
    .split(" ")
    .map((word) => word.replace(/^[a-z]/u, (ch) => ch.toUpperCase()))
    .join(" ");
}

function humanizeSubagentOptionLabel(rawId: string): string {
  const trimmed = rawId.trim();
  if (trimmed === "_ec/session-mode") return "Mode";
  const withoutInternalPrefix = trimmed.startsWith("_ec/") ? trimmed.slice("_ec/".length) : trimmed;
  return humanizeSubagentOptionToken(withoutInternalPrefix || trimmed);
}

export function resolveSubagentOptionTraits(input: {
  readonly model?: string | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly provider?: Pick<ServerProvider, "driver" | "models"> | null | undefined;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined;
}): ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly text: string;
}> {
  const matchingSelection =
    input.modelSelection &&
    (input.providerInstanceId === undefined ||
      input.modelSelection.instanceId === input.providerInstanceId)
      ? input.modelSelection
      : undefined;
  const options = matchingSelection?.options;
  if (!options || options.length === 0) return [];

  const descriptorGroups: Array<ReadonlyArray<ProviderOptionDescriptor>> = [];
  if (input.optionDescriptors && input.optionDescriptors.length > 0) {
    descriptorGroups.push(input.optionDescriptors);
  }
  if (input.provider) {
    const candidateModels = [input.model?.trim(), matchingSelection.model.trim()].filter(
      (value): value is string => Boolean(value),
    );
    const seenSlugs = new Set<string>();
    for (const candidate of candidateModels) {
      const slug =
        resolveSelectableModel(input.provider.driver, candidate, input.provider.models) ??
        candidate;
      if (seenSlugs.has(slug)) continue;
      seenSlugs.add(slug);
      const descriptors = input.provider.models.find((m) => m.slug === slug)?.capabilities
        ?.optionDescriptors;
      if (descriptors && descriptors.length > 0) {
        descriptorGroups.push(descriptors);
      }
    }
  }

  const findDescriptor = (id: string): ProviderOptionDescriptor | undefined => {
    for (const group of descriptorGroups) {
      const match = group.find((descriptor) => descriptor.id === id);
      if (match !== undefined) return match;
    }
    return undefined;
  };

  const traits: Array<{
    readonly id: string;
    readonly label: string;
    readonly value: string;
    readonly text: string;
  }> = [];
  const seenIds = new Set<string>();
  for (const option of options) {
    const id = option.id.trim();
    if (id.length === 0 || SUBAGENT_EXCLUDED_OPTION_IDS.has(id) || seenIds.has(id)) continue;
    seenIds.add(id);

    const descriptor = findDescriptor(id);
    const label = descriptor?.label.trim() || humanizeSubagentOptionLabel(id);
    let formattedValue: string;
    if (typeof option.value === "boolean") {
      formattedValue = option.value ? "On" : "Off";
    } else {
      const trimmedValue = option.value.trim();
      if (trimmedValue.length === 0) continue;
      const choiceLabel =
        descriptor?.type === "select"
          ? descriptor.options.find((choice) => choice.id === trimmedValue)?.label.trim()
          : undefined;
      formattedValue = choiceLabel || humanizeSubagentOptionToken(trimmedValue);
    }
    traits.push({
      id,
      label,
      value: formattedValue,
      text: `${label}: ${formattedValue}`,
    });
  }
  return traits;
}

export function subagentDetailPreview(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly result?: string | null | undefined;
  readonly progress?: string | null | undefined;
}): string | null {
  const terminal = isTerminalSubagentStatus(input.status);
  const preferred = terminal ? input.result : input.progress;
  const fallback = terminal ? input.progress : input.result;
  const detail = preferred?.trimStart() || fallback?.trimStart() || "";
  if (detail.length <= 280) return detail.trimEnd().replace(/\s+/gu, " ") || null;
  const whitespace = /\s+/uy;
  let compact = "";
  for (let index = 0; index < detail.length; index += 1) {
    whitespace.lastIndex = index;
    const gap = whitespace.exec(detail);
    if (gap) {
      index += gap[0].length;
      if (index === detail.length) break;
      if (compact.length > 0) compact += " ";
    }
    compact += detail[index];
    if (compact.length > 280) {
      let end = 280;
      const previous = compact.charCodeAt(end - 1);
      const next = compact.charCodeAt(end);
      if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        end -= 1;
      }
      return `${compact.slice(0, end).trimEnd()}…`;
    }
  }
  return compact || null;
}

export function subagentCardDetail(detail: string | null | undefined): string | null {
  if (!detail || /^Child task ended with status\b/i.test(detail)) return null;
  return (
    detail
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/^[ \t]*(?:>[ \t]*)+/gm, "")
      .replace(/^[ \t]*(?:`{3,}|~{3,})[^\r\n]*/gm, "")
      .replace(/^[ \t]*(?:([*_-])[ \t]*)\1(?:[ \t]*\1)+[ \t]*$/gm, "")
      .replace(/^[ \t]*#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/gm, "$1")
      .replace(/^[ \t]*(?:(?:[-*+]|\d+[.)]|\[[ xX]\])[ \t]+)+/gm, "")
      .replace(/!?\[([^\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g, "$1")
      .replace(/!?\[([^\]]+)\]\[[^\]]*\]/g, "$1")
      .replace(/<(https?:\/\/[^<>\s]+)>/g, "$1")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/?[A-Za-z][\w:-]*(?:\s+[^<>]*?)?\s*\/?>/g, "")
      .replace(/`+/g, "")
      .replace(/(\*{1,3}|~~)(?=\S)([^\r\n]*?\S)\1/g, "$2")
      .replace(/(?<![\p{L}\p{N}_])(_{1,2})(?![\s_])([^\r\n]*?[^_\s])\1(?![\p{L}\p{N}_])/gu, "$2")
      .replace(/\s+/g, " ")
      .trim() || null
  );
}

type SubagentItem = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;
const DELEGATED_PROMPT_PREAMBLE =
  /^(?:Act as the [^\r\n]+ sub-agent for this task\.|Before editing, call ec_lesson_read\b)/;

function normalizeDelegationText(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function matchesDelegationPrompt(prompt: string | null, task: string): boolean {
  if (prompt === null || task === "") return false;
  const text = stripDelegatedPromptMarker(prompt).trim();
  if (normalizeDelegationText(text) === task) return true;
  if (!DELEGATED_PROMPT_PREAMBLE.test(text)) return false;
  let end = task.length;
  for (const paragraph of text.split(/(?:\r?\n[ \t]*){2,}/).reverse()) {
    const part = normalizeDelegationText(paragraph);
    const start = end - part.length;
    if (start < 0 || !task.startsWith(part, start)) return false;
    if (start === 0) return true;
    if (task[start - 1] !== " ") return false;
    end = start - 1;
  }
  return false;
}

function delegationRequestSuffix(id: unknown): string | null {
  if (typeof id !== "string" || id === "") return null;
  return ":delegate-task:" + encodeURIComponent(id.replace(/[\uD800-\uDFFF]/gu, "\uFFFD"));
}

export function duplicateDelegateTaskItemIds(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlySet<TurnItemId> {
  const childrenByRun = new Map<RunId, Map<string, SubagentItem>>();
  for (const item of items) {
    if (item.type !== "subagent" || item.origin !== "app_owned" || item.runId === null) continue;
    let siblings = childrenByRun.get(item.runId);
    if (siblings === undefined) childrenByRun.set(item.runId, (siblings = new Map()));
    siblings.set(item.subagentId, item);
  }

  const duplicates = new Set<TurnItemId>();
  const inFlight: Array<{
    id: TurnItemId;
    input: Record<string, unknown> | undefined;
    children: Map<string, SubagentItem>;
  }> = [];
  for (const item of items) {
    if (
      item.type !== "dynamic_tool" ||
      item.runId === null ||
      (item.status !== "running" && item.status !== "completed")
    )
      continue;
    const delegatedCall = resolveDelegateTaskCall(item);
    if (delegatedCall === null) continue;
    const children = childrenByRun.get(item.runId);
    if (children === undefined) continue;
    const output = compactDynamicToolOutput(item.output);
    if (output?.isError || ecToolResultIndicatesFailure(item.output)) continue;
    if (output?.taskId !== undefined) {
      if (children.delete(output.taskId)) duplicates.add(item.id);
    } else if (item.status === "running") {
      inFlight.push({ id: item.id, input: delegatedCall.input, children });
    }
  }

  const textMatches = inFlight.filter(({ id, input, children }) => {
    const suffix = delegationRequestSuffix(input?.clientRequestId);
    if (suffix === null) return true;
    const child = Array.from(children.keys()).find((childId) => childId.endsWith(suffix));
    if (child !== undefined && children.delete(child)) duplicates.add(id);
    return false;
  });
  for (const { id, input, children } of textMatches) {
    const task = normalizeDelegationText(input?.task);
    const title = normalizeDelegationText(input?.title);
    const candidates = Array.from(children.values());
    const child =
      candidates.find((child) => matchesDelegationPrompt(child.prompt, task)) ??
      (title === ""
        ? undefined
        : candidates.find((child) => normalizeDelegationText(child.title) === title));
    if (child !== undefined && children.delete(child.subagentId)) duplicates.add(id);
  }
  return duplicates;
}

function resolveDelegateTaskCall(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
): { readonly input: Record<string, unknown> | undefined } | null {
  const wrapper = unwrapMcpWrapperToolCall({
    toolName: item.toolName,
    title: item.title,
    args: item.input,
  });
  const toolName = wrapper
    ? isEcMcpServerName(wrapper.serverName)
      ? `eccode.${wrapper.toolName}`
      : null
    : item.toolName;
  if (resolveEcMcpToolDefinition(toolName)?.summaryAction !== "delegate") return null;
  return {
    input: wrapper ? wrapper.argumentsRecord : delegationArguments(item.input),
  };
}

function delegationArguments(input: unknown): Record<string, unknown> | undefined {
  const wrapper = unwrapMcpWrapperToolCall({ args: input });
  if (wrapper) return wrapper.argumentsRecord;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  if (typeof record.toolName !== "string" || !("args" in record)) return record;
  return typeof record.args === "object" && record.args !== null && !Array.isArray(record.args)
    ? (record.args as Record<string, unknown>)
    : undefined;
}
