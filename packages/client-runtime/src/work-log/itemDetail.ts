import type { AssetResource, OrchestrationV2TurnItem } from "@egresscode/contracts";
import {
  formatInternalSpillOutputLabel,
  sanitizeToolSpillPaths,
} from "@egresscode/shared/toolActivity";
import { commandItemOutput } from "@egresscode/shared/commandOutput";
import { MCP_APP_OUTPUT_KEY } from "@egresscode/shared/mcpApp";
import { unwrapMcpWrapperToolCall } from "@egresscode/shared/ecMcpToolPresentation";
import {
  mcpToolResultOutput,
  toolOutputImageBlocks,
  toolOutputImages,
  unwrapAcpToolContentText,
} from "@egresscode/shared/toolOutput";
import * as DateTime from "effect/DateTime";

import { matchesEcWsReplaceRoot } from "./ecWsReplacePath.ts";
import { isJsonToolText, parseJson } from "./jsonText.ts";
import {
  isEcVerifyDiffToolCall,
  isEcWsReplaceToolCall,
  parseToolDiffOutput,
  type ParsedToolDiff,
} from "./toolDiff.ts";
import {
  parseToolVerifyDiffOutput,
  verifyDiffCardArgKeys,
  type ParsedToolVerifyDiff,
} from "./toolVerifyDiff.ts";
import {
  fileSearchWorkspaceCard,
  parseToolWorkspaceOutput,
  toolWorkspaceResultSettled,
  webSearchWorkspaceCard,
  workspaceCardArgKeys,
  type ParsedToolWorkspace,
} from "./toolWorkspace.ts";

export { isJsonToolText };

const MAX_TEXT_BLOCK_DEPTH = 4;

function formatResourceUri(uri: string): string {
  const label = formatInternalSpillOutputLabel(uri);
  return label ? "[" + label + "]" : uri;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSummarizedValue(value: unknown): boolean {
  return isRecord(value) && value.truncated === true && typeof value.summary === "string";
}

function textFromBlocks(
  value: unknown,
  depth: number,
  imageBlocks: ReadonlyArray<unknown>,
): string | null {
  if (depth > MAX_TEXT_BLOCK_DEPTH) return null;
  if (typeof value === "string") return unwrapAcpToolContentText(value) ?? value;
  if (Array.isArray(value)) {
    const parts = value.map((block) => textFromBlocks(block, depth + 1, imageBlocks));
    return parts.every((part) => part !== null)
      ? parts.filter((part) => part !== "").join("\n")
      : null;
  }
  if (!isRecord(value)) return null;
  if (value.type === "content") return textFromBlocks(value.content, depth + 1, imageBlocks);
  if (value.type === "text" && typeof value.text === "string") {
    return unwrapAcpToolContentText(value.text) ?? value.text;
  }
  if (value.type === "image") return imageBlocks.includes(value) ? "" : "[image]";
  if (value.type === "resource_link" && typeof value.uri === "string") {
    return formatResourceUri(value.uri);
  }
  if (value.type === "resource" && isRecord(value.resource)) {
    const resource = value.resource;
    if (typeof resource.text === "string") return resource.text;
    if (typeof resource.uri === "string") return formatResourceUri(resource.uri);
  }
  const keys = Object.keys(value).filter((key) => key !== "isError" && key !== "is_error");
  if (keys.length === 1 && keys[0] === "content")
    return textFromBlocks(value.content, depth + 1, imageBlocks);
  if (keys.length === 2 && keys.includes("content") && keys.includes("structuredContent")) {
    const text = textFromBlocks(value.content, depth + 1, imageBlocks);
    const images = Array.isArray(value.content)
      ? value.content.filter((block) => isRecord(block) && block.type === "image")
      : [];
    const structured = formatJsonValue(value.structuredContent);
    if (structured !== null && (images.length > 0 || !text?.trim())) {
      const markers = textFromBlocks(images, depth + 1, imageBlocks);
      return [structured, markers].filter(Boolean).join("\n");
    }
    return text?.trim() ? text : null;
  }
  return null;
}

// Strings match whole so numbers inside them are skipped. Scan only parsed JSON: every string closes.
const JSON_STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** JSON.parse rounds integers beyond 2^53 and overflows to Infinity, so reformatting would change the value. */
function hasLossyJsonNumber(json: string): boolean {
  for (const [token] of json.matchAll(JSON_STRING_OR_NUMBER)) {
    if (token.startsWith('"')) continue;
    const value = Number(token);
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      return true;
    }
  }
  return false;
}

function prettyJsonText(text: string): string {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  const whole = parseJson(trimmed);
  if (whole !== undefined) {
    return hasLossyJsonNumber(trimmed) ? text : JSON.stringify(whole, null, 2);
  }
  const lines = trimmed.split("\n").filter((line) => line.trim());
  const documents = lines.map((line) => parseJson(line.trim()));
  if (documents.some((document) => document === undefined) || hasLossyJsonNumber(trimmed)) {
    return text;
  }
  return documents.map((document) => JSON.stringify(document, null, 2)).join("\n\n");
}

function formatJsonValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && !value.trim()) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
  if (json === undefined || json === "{}" || json === "[]") return null;
  return json;
}

function formatToolValue(
  value: unknown,
  hasImagePreview = false,
  previewedImageBlocks = toolOutputImageBlocks(value),
): string | null {
  if (value === undefined || value === null) return null;
  if (hasImagePreview && isRecord(value) && value.type === "image") return null;
  const text = textFromBlocks(value, 0, previewedImageBlocks);
  if (text !== null) {
    const sanitized = sanitizeToolSpillPaths(text);
    return sanitized.trim() ? prettyJsonText(sanitized) : null;
  }
  const json = formatJsonValue(value);
  return json === null ? null : sanitizeToolSpillPaths(json);
}

interface ToolCallLinesInput {
  readonly command?: string | undefined;
  readonly args?: unknown;
  readonly toolName?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly output?: string | null | undefined;
  readonly parsedDiff?: ParsedToolDiff | null | undefined;
  readonly parsedWorkspace?: ParsedToolWorkspace | null | undefined;
  readonly parsedVerifyDiff?: ParsedToolVerifyDiff | null | undefined;
  readonly sharedEditRoot?: string | null | undefined;
  readonly status?: OrchestrationV2TurnItem["status"] | undefined;
  readonly failed?: boolean | undefined;
}

function normalizeComparablePath(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
}

function isWindowsComparablePath(normalized: string): boolean {
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//");
}

function pathMatchesReplaceHeader(
  rawPath: unknown,
  rawRoot: unknown,
  diff: ParsedToolDiff,
): boolean {
  if (diff.header?.kind !== "ec-replace" || typeof rawPath !== "string") return false;
  const headerPath = normalizeComparablePath(diff.header.path);
  const argPath = normalizeComparablePath(rawPath);
  if (!headerPath || !argPath) return false;
  if (argPath === headerPath) return true;
  if (typeof rawRoot !== "string") return false;
  const root = normalizeComparablePath(rawRoot);
  if (!root) return false;
  const joined = root + "/" + headerPath;
  return isWindowsComparablePath(root)
    ? argPath.toLowerCase() === joined.toLowerCase()
    : argPath === joined;
}

function suppressedToolArgKeys(
  input: ToolCallLinesInput,
  args: Record<string, unknown>,
): ReadonlySet<string> | null {
  if (!toolWorkspaceResultSettled(input)) return null;
  if (isEcVerifyDiffToolCall(input)) {
    const verify =
      input.parsedVerifyDiff !== undefined
        ? input.parsedVerifyDiff
        : typeof input.output === "string"
          ? parseToolVerifyDiffOutput(input.output, input)
          : null;
    return verify === null ? null : verifyDiffCardArgKeys(verify, args);
  }
  if (!isEcWsReplaceToolCall(input)) {
    const workspace =
      input.parsedWorkspace !== undefined
        ? input.parsedWorkspace
        : typeof input.output === "string"
          ? parseToolWorkspaceOutput(input.output, input)
          : null;
    return workspace === null ? null : workspaceCardArgKeys(workspace, args);
  }
  const diff =
    input.parsedDiff !== undefined
      ? input.parsedDiff
      : typeof input.output === "string" && input.output.trim().length > 0
        ? parseToolDiffOutput(input.output, input)
        : null;
  if (
    diff === null ||
    !diff.lines.some((line) => line.kind === "addition" || line.kind === "deletion")
  ) {
    return null;
  }
  const suppressed = new Set(["old", "new"]);
  if (pathMatchesReplaceHeader(args.path, args.root, diff)) suppressed.add("path");
  return suppressed;
}

export function toolCallLines(input: ToolCallLinesInput): {
  readonly command: string | null;
  readonly args: ReadonlyArray<readonly [string, string]> | null;
  readonly argsText: string | null;
} {
  if (input.command !== undefined) {
    const command = input.command.trim();
    return { command: command || null, args: null, argsText: null };
  }
  const args = unwrapMcpWrapperToolCall(input)?.argumentsRecord ?? input.args;
  if (isRecord(args) && !isSummarizedValue(args)) {
    const suppressed = suppressedToolArgKeys(input, args);
    const omitRoot =
      input.sharedEditRoot &&
      isEcWsReplaceToolCall(input) &&
      matchesEcWsReplaceRoot(args.root, input.sharedEditRoot);
    const entries = Object.entries(args).flatMap(
      ([key, value]): Array<readonly [string, string]> => {
        if (value === undefined || suppressed?.has(key) || (key === "root" && omitRoot)) return [];
        // An empty string or null can be the point of a call (a clear or reset), so show it.
        return [
          [
            key,
            typeof value === "string" && value !== ""
              ? (formatInternalSpillOutputLabel(value) ?? sanitizeToolSpillPaths(value))
              : sanitizeToolSpillPaths(JSON.stringify(value) ?? String(value)),
          ],
        ];
      },
    );
    return { command: null, args: entries.length > 0 ? entries : null, argsText: null };
  }
  return { command: null, args: null, argsText: formatToolValue(args) };
}

function toolCallHasLines(lines: ReturnType<typeof toolCallLines>): boolean {
  return lines.command !== null || lines.args !== null || lines.argsText !== null;
}

const LIVE_TURN_ITEM_STATUSES: ReadonlySet<OrchestrationV2TurnItem["status"]> = new Set([
  "idle",
  "pending",
  "running",
  "waiting",
]);

/**
 * A running item keeps one key, so an open row fetches once while it streams and
 * again when it finishes, not on every update.
 */
export function turnItemDetailRevision(item: OrchestrationV2TurnItem): string {
  return LIVE_TURN_ITEM_STATUSES.has(item.status) ? "live" : DateTime.formatIso(item.updatedAt);
}

export function turnItemNeedsDetailFetch(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "command_execution":
      return item.outputOmitted === true;
    case "dynamic_tool":
      return item.outputOmitted === true || isSummarizedValue(item.input);
    default:
      return false;
  }
}

// App calls store the provider result beside the app reference; its images get no preview.
function dynamicToolOutputText(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
): string | null {
  const output = item.output;
  if (!isRecord(output) || !(MCP_APP_OUTPUT_KEY in output) || !("result" in output)) {
    return formatToolValue(output, item.viewedImagePath !== undefined);
  }
  const result = output.result;
  return formatToolValue(isRecord(result) ? mcpToolResultOutput(result) : result, false, []);
}

export function turnItemOutputText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution": {
      const output = commandItemOutput(item);
      return output?.trim() ? sanitizeToolSpillPaths(output) : null;
    }
    case "dynamic_tool":
      return item.outputOmitted === true ? null : dynamicToolOutputText(item);
    case "file_search":
      return item.results?.length
        ? item.results
            .map((result) =>
              [
                `${result.fileName}${result.line === undefined ? "" : `:${result.line}`}`,
                result.preview?.trim(),
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n")
        : null;
    case "web_search":
      return item.results?.length
        ? item.results
            .map((result) =>
              [
                result.title?.trim() || result.url?.trim(),
                result.title?.trim() && result.title.trim() !== result.url?.trim()
                  ? result.url?.trim()
                  : undefined,
                result.snippet?.trim(),
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .filter(Boolean)
            .join("\n\n") || null
        : null;
    default:
      return null;
  }
}

export function turnItemOutputImages(
  item: OrchestrationV2TurnItem,
): ReadonlyArray<Extract<AssetResource, { readonly _tag: "tool-output-image" }>> {
  if (item.type !== "dynamic_tool" || item.outputOmitted === true) return [];
  return toolOutputImages(item.output).map((_, index) => ({
    _tag: "tool-output-image",
    threadId: item.threadId,
    itemId: item.id,
    index,
  }));
}

export function turnItemHasDetail(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "reasoning":
      return item.text.trim().length > 0;
    case "command_execution":
      return (
        toolCallLines({ command: item.input }).command !== null ||
        item.outputOmitted === true ||
        Boolean(item.output?.trim()) ||
        (item.exitCode !== undefined && item.exitCode !== 0)
      );
    case "file_change":
    case "checkpoint":
    case "fork":
    case "handoff":
      return true;
    case "file_search":
      return fileSearchWorkspaceCard(item) !== null;
    case "web_search":
      return webSearchWorkspaceCard(item) !== null;
    case "dynamic_tool":
      return (
        item.outputOmitted === true ||
        toolCallHasLines(
          toolCallLines({ args: item.input, toolName: item.toolName, title: item.title }),
        ) ||
        dynamicToolOutputText(item) !== null
      );
    case "approval_request":
      return Boolean(item.prompt?.trim());
    case "user_input_request":
      return item.questions.length > 0;
    case "notification":
      return Boolean(item.detail?.trim());
    case "system_notice":
      return item.message.trim().length > 0;
    case "error":
      return item.failure.message.trim().length > 0;
    case "proposed_plan":
      return item.markdown.trim().length > 0;
    case "todo_list":
      return item.steps.length > 0;
    case "subagent":
      return item.childThreadId !== null;
    default:
      return false;
  }
}
