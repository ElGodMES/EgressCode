import {
  OrchestrationV2ConversationExport,
  type ChatAttachment,
  type ConversationExportItem,
  type ConversationExportSubagentItem,
  type ConversationExportThreadNode,
  type ConversationExportTurn,
} from "@egresscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  normalizeEcMcpToolLabel,
  parseMcpQualifiedToolName,
  resolveEcMcpToolDefinition,
} from "./ecMcpToolPresentation.ts";
import { dynamicToolTitle } from "./toolActivity.ts";

type DynamicToolItem = Pick<
  Extract<ConversationExportItem, { type: "dynamic_tool" }>,
  "toolName" | "title" | "input"
>;

export function resolveExportDynamicToolLabel({ toolName, title, input }: DynamicToolItem) {
  const definition = resolveEcMcpToolDefinition(toolName, input);
  const authoritative =
    toolName &&
    (toolName.includes(".") ||
      parseMcpQualifiedToolName(normalizeEcMcpToolLabel(toolName)) ||
      definition);
  const titleDefinition =
    !authoritative && title && parseMcpQualifiedToolName(normalizeEcMcpToolLabel(title))?.isEcServer
      ? resolveEcMcpToolDefinition(title, input)
      : null;
  const effectiveName = (titleDefinition ? title : toolName) ?? null;
  return {
    rawToolName: toolName,
    effectiveName,
    displayName:
      (titleDefinition || definition)?.displayName ??
      dynamicToolTitle(effectiveName, input, authoritative ? undefined : title) ??
      effectiveName ??
      title ??
      "Tool",
  };
}

export function buildConversationExportFilename(title: string, format: "md" | "json", now: Date) {
  const sanitized = title
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/['"`‘’“”]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");
  const year = String(now.getFullYear()).padStart(4, "0");
  const [month, day, hour, minute] = [
    now.getMonth() + 1,
    now.getDate(),
    now.getHours(),
    now.getMinutes(),
  ].map((value) => String(value).padStart(2, "0"));
  const suffix = `-${year}${month}${day}-${hour}${minute}.${format}`;
  const encoder = new TextEncoder();
  const slugPoints = Array.from(sanitized).slice(0, 60);
  while (encoder.encode(slugPoints.join("") + suffix).byteLength > 255) slugPoints.pop();
  const capped = slugPoints.join("").replace(/-$/, "");
  const slug =
    !capped || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(capped) ? "conversation" : capped;
  return slug + suffix;
}

const formatNumber = new Intl.NumberFormat("en-US").format;
const encodeConversationExport = Schema.encodeSync(OrchestrationV2ConversationExport);

export function formatConversationExportJson(data: OrchestrationV2ConversationExport): string {
  return JSON.stringify(encodeConversationExport(data), null, 2) + "\n";
}

function escapeHtml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function singleLine(text: string) {
  return text.replace(/\r\n?|\n/g, " ");
}

function plain(text: string) {
  return escapeHtml(singleLine(text)).replace(/[\\`*_{}#[\]]/g, "\\$&");
}

function backtickFence(text: string, minimum: number) {
  let length = minimum;
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  return "`".repeat(length);
}

function code(value: string | number) {
  const text = singleLine(String(value));
  const fence = backtickFence(text, 1);
  const padding = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${padding}${text}${padding}${fence}`;
}

function fenceCodeBlock(body: string, lang: string) {
  const fence = backtickFence(body, 3);
  return `${fence}${lang.replaceAll("`", "")}\n${body}${body.endsWith("\n") ? "" : "\n"}${fence}`;
}

function details(summary: string, body: string) {
  return `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`;
}

function summaryText(value: string) {
  return escapeHtml(singleLine(value));
}

function summaryCode(value: string) {
  return `<code>${summaryText(value)}</code>`;
}

function table(rows: ReadonlyArray<readonly [field: string, value: string | undefined]>) {
  return [
    "| Field | Value |",
    "| --- | --- |",
    ...rows.flatMap(([field, value]) =>
      value === undefined
        ? []
        : [`| **${field}** | ${value.replaceAll("|", "\\|").replace(/\r\n?|\n/g, "<br>")} |`],
    ),
  ].join("\n");
}

function tableCode(value: string) {
  return value
    .split(/\r\n?|\n/)
    .map(code)
    .join("<br>");
}

function heading(level: number, text: string) {
  return `${"#".repeat(Math.min(6, level))} ${text}`;
}

function iso(value: DateTime.Utc) {
  return code(DateTime.formatIso(value));
}

function duration(ms: number) {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1_000)}s`;
}

function modelLabel(
  provider: string | null | undefined,
  model: string | null | undefined,
  options: ConversationExportTurn["options"],
) {
  const identity = [provider, model].flatMap((part) => (part ? [code(part)] : [])).join(" / ");
  const effort = options?.find(({ id }) =>
    /^(?:effort|reasoning[-_]?effort|thinking[-_]?level)$/i.test(id),
  );
  return effort ? `${identity} (effort: ${code(String(effort.value))})`.trimStart() : identity;
}

function turnTokens({ turnTokenUsage, tokenUsage }: ConversationExportTurn) {
  const usage = turnTokenUsage ?? tokenUsage;
  const input = usage?.inputTokens;
  const output = usage?.outputTokens;
  const used = tokenUsage?.usedTokens;
  const turnTotal = input !== undefined && output !== undefined ? input + output : undefined;
  return {
    input,
    output,
    cached: usage?.cachedInputTokens,
    reasoning: turnTokenUsage ? turnTokenUsage.reasoningTokens : tokenUsage?.reasoningOutputTokens,
    total: turnTokenUsage ? (turnTotal ?? used) : (used ?? turnTotal),
    used,
  };
}

function tokensWithSubset(
  value: number | undefined,
  label: string,
  subset: number | undefined,
  subsetLabel: string,
) {
  const main = value === undefined ? "" : `${code(formatNumber(value))} ${label}`;
  if (subset === undefined) return main;
  const extra = `${code(formatNumber(subset))} ${subsetLabel}`;
  return main ? `${main} (${extra})` : extra;
}

function assistantMetadata(turn: ConversationExportTurn, level: number) {
  const provider = turn.providerDisplayName ?? turn.providerInstanceId;
  const model = turn.executedModel ?? turn.requestedModel;
  const label = modelLabel(provider, model, turn.options);
  const requested =
    turn.requestedModel !== undefined && turn.requestedModel !== model
      ? `**Requested:** ${code(turn.requestedModel)}`
      : undefined;
  const { input, output, cached, reasoning, total, used } = turnTokens(turn);
  const max = turn.tokenUsage?.maxTokens ?? undefined;
  const tokens = [
    tokensWithSubset(input, "in", cached, "cached"),
    tokensWithSubset(output, "out", reasoning, "reasoning"),
  ]
    .filter(Boolean)
    .join(" / ");
  const metadata = [
    turn.runId ? `**Run:** ${code(turn.runId)}` : undefined,
    turn.status ? `**Status:** ${code(turn.status)}` : undefined,
    turn.startedAt ? `**Started:** ${iso(turn.startedAt)}` : undefined,
    turn.durationMs == null ? undefined : `**Duration:** ${code(duration(turn.durationMs))}`,
    requested,
    tokens ? `**Tokens:** ${tokens}` : undefined,
    total === undefined ? undefined : `**Total:** ${code(formatNumber(total))}`,
    used !== undefined && (used !== total || max !== undefined)
      ? `**Used:** ${code(formatNumber(used))}${max === undefined ? "" : ` / ${code(formatNumber(max))}`}`
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return [heading(level, label ? `Assistant · ${label}` : "Assistant"), metadata && `> ${metadata}`]
    .filter(Boolean)
    .join("\n\n");
}

function turnActor(
  turn: ConversationExportTurn,
  thread: ConversationExportThreadNode,
  index: number,
) {
  const user = turn.items.find((item) => item.type === "user_message");
  if (turn.scheduledTaskId || user?.scheduledTaskId) return "Scheduled Task";
  if (
    turn.idleCompaction ||
    user?.idleCompaction ||
    turn.restartContinuationOfRunId ||
    turn.manualContinuationOfRunId ||
    turn.usageLimitContinuationOfRunId
  )
    return "Continuation";
  if (
    turn.senderThreadId ||
    turn.linkedSender ||
    user?.senderThreadId ||
    user?.linkedSender ||
    (index === 0 &&
      (user || turn.runId != null) &&
      (thread.delegatedFrom || thread.lineage.relationshipToParent === "subagent"))
  )
    return "Delegated Prompt";
  const actor = turn.createdBy ?? user?.createdBy;
  if (actor === "user") return "User";
  if (actor === "agent") return "Agent";
  if (user && actor === undefined) return "User";
  if (
    turn.runId == null &&
    !user &&
    turn.items.some(({ type }) => standaloneAssistantItems.has(type))
  )
    return "Assistant";
  return "System";
}

const standaloneAssistantItems = new Set<ConversationExportItem["type"]>([
  "assistant_message",
  "reasoning",
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "proposed_plan",
  "todo_list",
  "subagent",
  "approval_request",
  "user_input_request",
]);

function attachments(items: ReadonlyArray<ChatAttachment> | undefined) {
  if (!items?.length) return "";
  return (
    "**Attachments:**\n" +
    items
      .map(({ name, mimeType, sizeBytes }) => {
        const size =
          sizeBytes >= 1024 ? `${formatNumber(Math.round(sizeBytes / 1024))} KB` : `${sizeBytes} B`;
        return `- ${code(name)} (${code(mimeType)}, ${size})`;
      })
      .join("\n")
  );
}

function toolPayload(value: unknown) {
  if (typeof value !== "string")
    return fenceCodeBlock(JSON.stringify(value, null, 2) ?? "", "json");
  try {
    JSON.parse(value);
    return fenceCodeBlock(value, "json");
  } catch {
    return fenceCodeBlock(value, "text");
  }
}

function taskMarker(status: string) {
  return status === "completed" ? "[x]" : "[ ]";
}

function taskProgress(status: string) {
  return status === "in_progress" || status === "running" ? "*(in progress)* " : "";
}

function callout(label: string, body: string) {
  return `> **${label}:** ${body.replace(/\r\n?|\n/g, "\n> ")}`;
}

function renderSubagent(item: ConversationExportSubagentItem, level: number): string {
  const { subagent, childExport } = item;
  const model = subagent?.executedModel ?? subagent?.model;
  const status = subagent?.status ?? item.status;
  const startedAt = subagent?.startedAt ?? item.startedAt;
  const completedAt = subagent?.completedAt ?? item.completedAt;
  const elapsed =
    startedAt && completedAt
      ? Math.max(0, completedAt.epochMilliseconds - startedAt.epochMilliseconds)
      : undefined;
  const childId =
    childExport?.status === "exported"
      ? childExport.thread.threadId
      : childExport?.status === "remote"
        ? childExport.remoteChild.threadId
        : (childExport?.threadId ?? item.childThreadId ?? item.remoteChild?.threadId);
  const title = subagent?.title ?? item.title ?? item.subagentId;
  const summary = `🤖 Subagent: <strong>${summaryText(title)}</strong> · ${summaryCode(model ?? item.driver)} · ${summaryCode(status)}${elapsed === undefined ? "" : ` (${duration(elapsed)})`}`;
  const timestamps = [startedAt, completedAt]
    .flatMap((time) => (time ? [iso(time)] : []))
    .join(" → ");
  const metadata = table([
    ["Subagent ID", code(item.subagentId)],
    ["Child Thread ID", childId == null ? undefined : code(childId)],
    [
      "Origin / Driver",
      `${code(item.origin)} / ${code(item.driver)} (${code(item.providerInstanceId)})`,
    ],
    ["Model", model == null ? undefined : code(model)],
    ["Status", timestamps ? `${code(status)} (${timestamps})` : code(status)],
  ]);
  const prompt = subagent?.prompt ?? item.prompt;
  const childRendersPrompt =
    childExport?.status === "exported" &&
    childExport.thread.turns[0]?.items.some(
      (entry) => entry.type === "user_message" && entry.text === prompt,
    );
  const body = [
    metadata,
    ...(childRendersPrompt ? [] : ["**Delegated Task Prompt**", fenceCodeBlock(prompt, "text")]),
    "**Final Subagent Result**",
    subagent?.result ?? item.result ?? "_No final result recorded._",
  ];
  if (childExport?.status === "exported") {
    const child = childExport.thread;
    body.push(
      heading(level + 2, `Child Thread Transcript (${code(child.threadId)})`),
      renderTurns(child, level + 2),
    );
  } else if (childExport) {
    const reason = {
      cycle_detected: "cycle detected",
      not_found: "thread not found",
      deleted: "thread deleted",
      remote: "remote environment",
    }[childExport.status];
    body.push(
      `> _Child thread transcript unavailable (${reason}); delegated prompt and final result are preserved above._`,
    );
  }
  return details(summary, body.filter(Boolean).join("\n\n"));
}

function renderFileDiff(item: Extract<ConversationExportItem, { type: "file_change" }>) {
  if (item.diffStr !== undefined) return item.diffStr;
  const lines = (text: string | undefined, prefix: string) =>
    text
      ? text
          .replace(/\r?\n$/, "")
          .split(/\r?\n/)
          .map((line) => prefix + line)
      : [];
  return [...lines(item.oldStr, "-"), ...lines(item.newStr, "+")].join("\n");
}

function renderItem(item: ConversationExportItem, level: number): string {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return [item.text, attachments(item.attachments)].filter(Boolean).join("\n\n");
    case "reasoning":
      return details(
        `💭 Reasoning (${formatNumber(item.text.length)} chars)`,
        fenceCodeBlock(item.text, "text"),
      );
    case "command_execution": {
      const exit = item.exitCode !== undefined ? ` (exit ${item.exitCode})` : "";
      const output =
        item.output === undefined ? "" : `\n\n**Output**\n${fenceCodeBlock(item.output, "text")}`;
      return details(
        `💻 Command: ${summaryCode(item.input)}${exit}`,
        `**Command**\n${fenceCodeBlock(item.input, "sh")}${output}`,
      );
    }
    case "dynamic_tool": {
      const { effectiveName, displayName } = resolveExportDynamicToolLabel(item);
      const input = item.input === undefined ? "" : `**Input**\n${toolPayload(item.input)}`;
      const output = item.output === undefined ? "" : `**Output**\n${toolPayload(item.output)}`;
      return details(
        `🔧 Tool: ${summaryCode(effectiveName ? normalizeEcMcpToolLabel(effectiveName) : displayName)}`,
        [effectiveName && displayName !== effectiveName ? plain(displayName) : "", input, output]
          .filter(Boolean)
          .join("\n\n"),
      );
    }
    case "file_change": {
      const stats = [
        item.additions === undefined ? undefined : `+${item.additions}`,
        item.deletions === undefined ? undefined : `-${item.deletions}`,
      ]
        .filter(Boolean)
        .join(" / ");
      const diff = renderFileDiff(item);
      const changes = item.changes
        ?.map(
          ({ operation, path, oldPath }) =>
            `- ${plain(operation)} ${oldPath ? `${code(oldPath)} → ` : ""}${code(path)}`,
        )
        .join("\n");
      return details(
        `📝 File Change: ${summaryCode(item.fileName)}${stats ? ` (${stats})` : ""}`,
        [diff ? fenceCodeBlock(diff, "diff") : "", changes].filter(Boolean).join("\n\n"),
      );
    }
    case "file_search": {
      const results = item.results
        ?.map(({ fileName, line, column, preview }) => {
          const location = [fileName, line, column].filter((part) => part !== undefined).join(":");
          return `- ${code(location)}${preview ? ` · ${plain(preview)}` : ""}`;
        })
        .join("\n");
      return details(
        "File Search",
        [item.pattern && code(item.pattern), results].filter(Boolean).join("\n\n"),
      );
    }
    case "web_search": {
      const queries = item.patterns?.map((pattern) => `- ${code(pattern)}`).join("\n");
      const results = item.results
        ?.map(
          ({ title, url, snippet }) =>
            `- ${[title && plain(title), url && code(url), snippet && plain(snippet)].filter(Boolean).join(" · ")}`,
        )
        .join("\n");
      return details("Web Search", [queries, results].filter(Boolean).join("\n\n"));
    }
    case "proposed_plan":
      return `${heading(level + 2, "📋 Proposed Plan")}\n\n${item.markdown}`;
    case "todo_list":
      return [
        item.explanation,
        item.steps
          .map(
            ({ status, text }) => `- ${taskMarker(status)} ${taskProgress(status)}${plain(text)}`,
          )
          .join("\n"),
      ]
        .filter(Boolean)
        .join("\n\n");
    case "subagent":
      return renderSubagent(item, level);
    case "approval_request":
      return callout("Approval request", plain(item.prompt ?? item.reason ?? item.requestKind));
    case "user_input_request":
      return callout(
        "User input request",
        item.questions.map(({ question }) => plain(question)).join("\n"),
      );
    case "checkpoint":
      return callout(
        "🔖 Checkpoint",
        `${code(item.checkpointId)} (${formatNumber(item.filesTotal?.count ?? item.files.length)} files)`,
      );
    case "error":
      return callout("⚠️ Error", plain(item.failure.message));
    case "compaction":
      return callout("Compaction", plain(item.summary ?? item.status));
    case "handoff":
      return callout(
        "Handoff",
        `${code(item.toProviderInstanceId)} · ${plain(item.summary ?? item.strategy)}`,
      );
    case "fork":
      return callout("Fork", `${code(item.targetThreadId)} (${plain(item.source.type)})`);
    case "thread_created":
      return callout(
        "Thread created",
        `${code(item.targetThreadId)} · ${modelLabel(item.targetProviderInstanceId, item.targetModel, undefined)}`,
      );
    case "system_notice":
      return callout("System notice", plain(item.message));
    case "run_interrupt_request":
      return callout("Interrupt requested", plain(item.message));
    case "run_interrupt_result":
      return callout("Interrupt result", plain(item.message));
    case "notification":
      return callout(
        "Notification",
        [item.summary, item.detail].flatMap((text) => (text ? [plain(text)] : [])).join("\n"),
      );
    case "secret_request":
      return callout(
        "Secret request",
        `${plain(item.label)} · ${code(item.secretStatus)} · ${plain(item.reason)}`,
      );
    case "link_request":
      return callout(
        "Environment link request",
        `${code(item.linkStatus)} · ${plain(item.reason)}`,
      );
  }
}

function renderTurns(thread: ConversationExportThreadNode, level: number) {
  return thread.turns
    .map((turn, index) => {
      const role = turn.agentRole ? ` (${plain(turn.agentRole)})` : "";
      const actor = turnActor(turn, thread, index);
      const first = turn.items[0];
      const timestamp =
        turn.requestedAt ?? first?.startedAt ?? first?.updatedAt ?? thread.createdAt;
      const blocks = [
        "---",
        heading(level, `Turn ${index + 1} · ${actor}${role} · ${iso(timestamp)}`),
      ];
      const hasRunMetadata = Boolean(
        turn.runId ||
        turn.status ||
        turn.requestedModel ||
        turn.executedModel ||
        turn.providerInstanceId ||
        turn.providerDisplayName ||
        turn.tokenUsage ||
        turn.turnTokenUsage ||
        turn.startedAt ||
        turn.durationMs != null,
      );
      let assistantRendered = false;
      for (const item of turn.items) {
        if (
          item.type !== "user_message" &&
          !assistantRendered &&
          (hasRunMetadata || (item.type === "assistant_message" && actor !== "Assistant"))
        ) {
          blocks.push(assistantMetadata(turn, level + 1));
          assistantRendered = true;
        }
        blocks.push(renderItem(item, level));
      }
      if (hasRunMetadata && !assistantRendered) blocks.push(assistantMetadata(turn, level + 1));
      return blocks.filter(Boolean).join("\n\n");
    })
    .join("\n\n");
}

const scratchpadParser = unified().use(remarkParse);

function demoteScratchpadHeadings(notes: string) {
  const parts: string[] = [];
  let cursor = 0;
  for (const node of scratchpadParser.parse(notes).children) {
    if (node.type !== "heading" || node.depth >= 6) continue;
    const offset = node.position?.start.offset;
    if (offset === undefined || notes[offset] !== "#") continue;
    parts.push(notes.slice(cursor, offset), "#".repeat(Math.min(2, 6 - node.depth)));
    cursor = offset;
  }
  return parts.length === 0 ? notes : parts.join("") + notes.slice(cursor);
}

function threadTokenTotals(
  thread: ConversationExportThreadNode,
  countedChildThreadIds = new Set<string>([thread.threadId]),
) {
  let input = 0;
  let output = 0;
  let childInput = 0;
  let childOutput = 0;
  let subagents = 0;
  for (const turn of thread.turns) {
    const usage = turnTokens(turn);
    input += usage.input ?? 0;
    output += usage.output ?? 0;
    for (const item of turn.items) {
      if (item.type !== "subagent") continue;
      subagents += 1;
      if (item.childExport?.status !== "exported") continue;
      const childThreadId = item.childExport.thread.threadId;
      if (countedChildThreadIds.has(childThreadId)) continue;
      countedChildThreadIds.add(childThreadId);
      const child = threadTokenTotals(item.childExport.thread, countedChildThreadIds);
      childInput += child.input + child.childInput;
      childOutput += child.output + child.childOutput;
    }
  }
  return { input, output, childInput, childOutput, subagents };
}

export function formatConversationExportMarkdown(data: OrchestrationV2ConversationExport): string {
  const { thread, teamWorkspace } = data;
  const parent = thread.delegatedFrom?.threadId ?? thread.lineage.parentThreadId;
  const relation = thread.lineage.relationshipToParent ?? "subagent";
  const path = thread.worktreePath ?? thread.workspaceRoot;
  const project = [
    tableCode(thread.projectTitle ?? thread.projectId),
    path && `(${tableCode(path)})`,
  ]
    .filter(Boolean)
    .join(" ");
  const { input, output, childInput, childOutput, subagents } = threadTokenTotals(thread);
  const totals = `${formatNumber(thread.turns.length)} turns · ${formatNumber(subagents)} subagents · ${formatNumber(input)} in / ${formatNumber(output)} out`;
  const blocks = [
    heading(1, plain(thread.title)),
    table([
      ["Thread ID", code(thread.threadId)],
      ["Exported At", code(data.exportedAt)],
      ["Created / Updated", `${iso(thread.createdAt)} / ${iso(thread.updatedAt)}`],
      ["Project", project],
      ["Branch", thread.branch == null ? undefined : tableCode(thread.branch)],
      [
        "Default Model",
        modelLabel(
          thread.providerInstanceId,
          thread.modelSelection.model,
          thread.modelSelection.options,
        ),
      ],
      ["Parent Thread", parent ? `${code(relation)} of ${code(parent)}` : undefined],
      [
        "Totals",
        subagents === 0
          ? `${totals} tokens`
          : `${totals} root tokens (${formatNumber(input + childInput)} in / ${formatNumber(output + childOutput)} out team total)`,
      ],
    ]),
    renderTurns(thread, 2),
  ];
  if (teamWorkspace?.checklist.length) {
    blocks.push(
      "---",
      "## Checklist",
      teamWorkspace.checklist
        .map(
          ({
            text,
            id,
            status,
            owner,
            root,
            files,
            dependsOn,
            verifyCmd,
            acceptanceCriteria,
            baseSha,
          }) => {
            const ownerLabel = owner ? `**[${plain(owner)}]** ` : "";
            const metadata = [
              root && `root: ${code(root)}`,
              files?.length && `files: ${files.map(code).join(", ")}`,
              dependsOn?.length && `dependsOn: ${dependsOn.map(code).join(", ")}`,
              verifyCmd && `verifyCmd: ${code(verifyCmd)}`,
              acceptanceCriteria && `acceptanceCriteria: ${plain(acceptanceCriteria)}`,
              baseSha && `baseSha: ${code(baseSha)}`,
            ].filter(Boolean);
            const details = metadata.length > 0 ? `\n  - ${metadata.join(" · ")}` : "";
            return `- ${taskMarker(status)} ${ownerLabel}${taskProgress(status)}${plain(text)} (${code(id)})${details}`;
          },
        )
        .join("\n"),
    );
  }
  if (teamWorkspace?.notes.trim()) {
    blocks.push("---", "## Scratchpad", demoteScratchpadHeadings(teamWorkspace.notes));
  }
  return blocks.filter(Boolean).join("\n\n") + "\n";
}
