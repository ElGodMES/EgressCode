import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@egresscode/contracts";
import * as Predicate from "effect/Predicate";

import {
  HTML_RENDER_TOOL_NAME,
  readHtmlRenderReference,
  type HtmlRenderReference,
} from "./htmlRender.ts";
import {
  claudeMcpToolName,
  MCP_APP_OUTPUT_KEY,
  readMcpAppReference,
  type McpAppReference,
} from "./mcpApp.ts";
import { resolveEcMcpToolId, unwrapMcpWrapperToolCall } from "./ecMcpToolPresentation.ts";

export const SEND_TO_USER_TOOL_NAME = "send_to_user";
// 4,000 UTF-16 units stay inside MAX_PARSED_BYTES even as 3-byte characters.
export const SEND_TO_USER_MAX_LENGTH = 4_000;

const MAX_PARSED_BYTES = 16_384;
const MAX_METADATA_BYTES = 8_192;
const MAX_ID_LENGTH = 256;
const MAX_THREADS = 100;
const MAX_CONTENT_BLOCKS = 32;
const MAX_ENVELOPE_DEPTH = 4;
const MAX_ENVELOPE_NODES = 128;
const MAX_ACP_TEXT_DEPTH = 8;
const encoder = new TextEncoder();
// Antigravity's terminal tool prefixes an `acp-mcp-call` result's stdout with timestamps and exit status.
const TERMINAL_OUTPUT_MARKER = "\nCommand output:\n";

interface ResultReadBudget {
  remainingBytes: number;
  remainingNodes: number;
  exceeded: boolean;
}

interface ResultEnvelope {
  data?: Record<PropertyKey, unknown>;
  ecWsReplace?: EcWsReplaceStats;
  failed: boolean;
}

interface EcWsReplaceStats {
  readonly path: string;
  readonly root?: string;
  readonly additions: number;
  readonly deletions: number;
}

interface CompactToolOutput {
  ecWsReplace?: EcWsReplaceStats;
  isError?: true;
  threadId?: string;
  messageId?: string;
  taskId?: string;
  scheduledTaskId?: string;
  status?: "rolled_back";
  htmlRender?: HtmlRenderReference;
  [MCP_APP_OUTPUT_KEY]?: McpAppReference;
  thread?: { threadId: string };
  threads?: Array<{ threadId?: string; status?: "rolled_back" }>;
  linkedCount?: number;
  unlinkedCount?: number;
  sentMessage?: string;
}

export function unwrapAcpToolContentText(value: unknown): string | null {
  function unwrap(value: unknown, depth: number): string | null {
    if (depth > MAX_ACP_TEXT_DEPTH) return null;
    if (typeof value === "string") {
      if (!/^\s*[[{]/.test(value)) return null;
      try {
        return unwrap(JSON.parse(value), depth + 1);
      } catch {
        return null;
      }
    }
    if (Array.isArray(value)) {
      const parts = value.flatMap((block) => {
        const text = unwrap(block, depth + 1);
        return text === null ? [] : [text];
      });
      return parts.length === 0 ? null : parts.filter((part) => part.trim() !== "").join("\n");
    }
    if (!Predicate.isObject(value)) return null;
    if (value.type === "content") return unwrap(value.content, depth + 1);
    if (value.type === "text" && typeof value.text === "string") {
      return unwrap(value.text, depth + 1) ?? value.text;
    }
    return null;
  }
  return unwrap(value, 0);
}

function boundedWorkspaceRoot(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 1024 && !/[\r\n]/.test(value)
    ? value.trim() || undefined
    : undefined;
}

function readEcWsReplaceStats(value: unknown): EcWsReplaceStats | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const { path, additions, deletions } = value;
  if (
    typeof path !== "string" ||
    path.length > 1024 ||
    path.trim() === "" ||
    /[\r\n]/.test(path) ||
    typeof additions !== "number" ||
    !Number.isSafeInteger(additions) ||
    additions < 0 ||
    typeof deletions !== "number" ||
    !Number.isSafeInteger(deletions) ||
    deletions < 0
  )
    return undefined;
  const root = boundedWorkspaceRoot(value.root);
  if (value.root !== undefined && root === undefined) return undefined;
  return { path, additions, deletions, ...(root === undefined ? {} : { root }) };
}

function readEcWsReplaceHeader(value: string): EcWsReplaceStats | undefined {
  if (!value.startsWith("OK ")) return undefined;
  const prefix = value.slice(0, 1200);
  const newline = prefix.indexOf("\n");
  if (newline === -1 && value.length > prefix.length) return undefined;
  const line = (newline === -1 ? prefix : prefix.slice(0, newline)).trimEnd();
  const match = /^OK (.+) \((\d+ replacements?), (L\d+-\d+), \+(\d+) -(\d+)(, unchanged)?\)$/.exec(
    line,
  );
  return (
    (match &&
      readEcWsReplaceStats({
        path: match[1],
        additions: Number(match[4]),
        deletions: Number(match[5]),
      })) ||
    undefined
  );
}

function isFailedEnvelope(value: Record<PropertyKey, unknown>): boolean {
  return (
    value.isError === true ||
    value.is_error === true ||
    value._tag === "OrchestratorMcpFailure" ||
    value.error != null
  );
}

function readResult(value: unknown, budget: ResultReadBudget, depth = 0): ResultEnvelope {
  if (depth > MAX_ENVELOPE_DEPTH || budget.remainingNodes-- <= 0) {
    budget.exceeded = true;
    return { failed: false };
  }
  if (typeof value === "string") {
    const ecWsReplace = readEcWsReplaceHeader(value);
    if (ecWsReplace !== undefined) return { ecWsReplace, failed: false };
    if (value.length > budget.remainingBytes) {
      budget.exceeded = true;
      return { failed: false };
    }
    const bytes = encoder.encode(value).byteLength;
    if (bytes > budget.remainingBytes) {
      budget.exceeded = true;
      return { failed: false };
    }
    budget.remainingBytes -= bytes;
    try {
      return readResult(JSON.parse(value), budget, depth + 1);
    } catch {
      return { failed: false };
    }
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CONTENT_BLOCKS) {
      budget.exceeded = true;
      return { failed: false };
    }
    let data: ResultEnvelope["data"];
    let ecWsReplace: EcWsReplaceStats | undefined;
    let failed = false;
    for (const block of value) {
      if (!Predicate.isObject(block)) continue;
      failed ||= isFailedEnvelope(block);
      const text = block.text;
      const payload =
        block.type === "content" ||
        block.type === "text" ||
        block.content !== undefined ||
        block.structuredContent !== undefined
          ? block
          : Predicate.isObject(text)
            ? (text.text ?? text)
            : text;
      if (payload === undefined) continue;
      const result = readResult(payload, budget, depth + 1);
      data ??= result.data;
      ecWsReplace ??= result.ecWsReplace;
      failed ||= result.failed;
    }
    return {
      ...(data === undefined ? {} : { data }),
      ...(ecWsReplace === undefined ? {} : { ecWsReplace }),
      failed,
    };
  }
  if (!Predicate.isObject(value)) return { failed: false };
  const failed = isFailedEnvelope(value);
  const terminal = typeof value.output === "string" ? value.output : "";
  const marker = terminal.indexOf(TERMINAL_OUTPUT_MARKER);
  const content =
    value.structuredContent ??
    value.content ??
    (marker === -1 ? undefined : terminal.slice(marker + TERMINAL_OUTPUT_MARKER.length));
  if (content !== undefined) {
    const nested = readResult(content, budget, value.type === "content" ? depth : depth + 1);
    return { ...nested, failed: failed || nested.failed };
  }
  if (value.type === "text") {
    const text = value.text;
    const nested = readResult(Predicate.isObject(text) ? (text.text ?? text) : text, budget, depth);
    return { ...nested, failed: failed || nested.failed };
  }
  if (value.type === "image" || value.type === "audio") return { failed };
  return { data: value, failed };
}

function boundedId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH || value.trim() === "") {
    return undefined;
  }
  return Array.from(value).join("");
}

export function compactDynamicToolOutput(
  value: unknown,
  input?: unknown,
  context?: {
    readonly toolName?: string | null | undefined;
    readonly title?: string | null | undefined;
  },
): CompactToolOutput | undefined {
  const budget: ResultReadBudget = {
    remainingBytes: MAX_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
  };
  const result = readResult(value, budget);
  const output: CompactToolOutput = result.failed ? { isError: true } : {};
  const data = budget.exceeded ? undefined : result.data;
  if (!result.failed) {
    const ecWsReplace = readEcWsReplaceStats(result.data?.ecWsReplace) ?? result.ecWsReplace;
    if (ecWsReplace?.root !== undefined) {
      output.ecWsReplace = ecWsReplace;
    } else if (ecWsReplace !== undefined) {
      const args =
        unwrapMcpWrapperToolCall({
          toolName: context?.toolName,
          title: context?.title,
          args: input,
        })?.argumentsRecord ??
        unwrapMcpWrapperToolCall({ args: input })?.argumentsRecord ??
        input;
      const inputRoot = Predicate.isObject(args) ? args.root : undefined;
      const root = boundedWorkspaceRoot(inputRoot);
      if (root !== undefined) {
        output.ecWsReplace = { ...ecWsReplace, root };
      } else if (
        inputRoot == null ||
        (typeof inputRoot === "string" &&
          inputRoot.length <= 1024 &&
          !/[\r\n]/.test(inputRoot) &&
          inputRoot.trim() === "")
      ) {
        output.ecWsReplace = ecWsReplace;
      }
    }
  }
  if (data !== undefined) {
    for (const key of ["threadId", "messageId", "taskId", "scheduledTaskId"] as const) {
      const id = boundedId(data[key]);
      if (id !== undefined) output[key] = id;
    }
    if (data.status === "rolled_back") output.status = "rolled_back";
    for (const key of ["linkedCount", "unlinkedCount"] as const) {
      const count = data[key];
      if (typeof count === "number" && Number.isSafeInteger(count)) output[key] = count;
    }
    if (
      typeof data.sentMessage === "string" &&
      data.sentMessage.trim() !== "" &&
      data.sentMessage.length <= SEND_TO_USER_MAX_LENGTH
    ) {
      output.sentMessage = data.sentMessage;
    }
    const htmlRender = readHtmlRenderReference(data.htmlRender);
    if (htmlRender !== undefined) output.htmlRender = htmlRender;
    const mcpApp = readMcpAppReference(data[MCP_APP_OUTPUT_KEY]);
    if (mcpApp !== undefined) output[MCP_APP_OUTPUT_KEY] = mcpApp;
    const nestedThreadId = Predicate.isObject(data.thread)
      ? boundedId(data.thread.threadId)
      : undefined;
    if (nestedThreadId !== undefined) output.thread = { threadId: nestedThreadId };

    if (Array.isArray(data.threads)) {
      let complete = data.threads.length <= MAX_THREADS;
      const threads: NonNullable<CompactToolOutput["threads"]> = [];
      if (complete) {
        for (const entry of data.threads) {
          if (!Predicate.isObject(entry)) {
            complete = false;
            break;
          }
          const threadId = boundedId(entry.threadId);
          const rolledBack = entry.status === "rolled_back";
          if (threadId === undefined && !rolledBack) {
            complete = false;
            break;
          }
          threads.push({
            ...(threadId === undefined ? {} : { threadId }),
            ...(rolledBack ? { status: "rolled_back" as const } : {}),
          });
        }
      }
      if (complete) output.threads = threads;
      else {
        // Partial batches or top-level ids make the summary parser report a false creation count.
        delete output.threadId;
        delete output.status;
      }
    }
  }
  const oversized = () => encoder.encode(JSON.stringify(output)).byteLength > MAX_METADATA_BYTES;
  if (oversized()) {
    delete output.threads;
    delete output.threadId;
    delete output.status;
  }
  const app = output[MCP_APP_OUTPUT_KEY];
  if (app?.csp !== undefined && oversized()) {
    const { csp: _csp, ...rest } = app;
    output[MCP_APP_OUTPUT_KEY] = rest;
  }
  if (oversized()) delete output.ecWsReplace;
  if (oversized()) delete output[MCP_APP_OUTPUT_KEY];
  return Object.keys(output).length === 0 ? undefined : output;
}

// OpenCode 2 Code Mode reports a script's nested EC tool calls as one item with the script's result.
const OPENCODE_CODE_MODE_TOOL_NAME = "execute";

export function htmlRenderFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): HtmlRenderReference | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveEcMcpToolId(item.toolName) !== HTML_RENDER_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.htmlRender;
}

/** The text `send_to_user` showed the user, which clients render as the agent's own words. */
export function sentMessageFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveEcMcpToolId(item.toolName) !== SEND_TO_USER_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.sentMessage;
}

/** The thread-owned file `preview_recording_stop` stored for the agent. */
export function previewRecordingIdFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (resolveEcMcpToolId(item.toolName) !== "preview_recording_stop") return undefined;
  const budget: ResultReadBudget = {
    remainingBytes: MAX_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
  };
  const result = readResult(item.output, budget);
  return result.failed || budget.exceeded ? undefined : boundedId(result.data?.id);
}

/** Accept app references only when server and tool match the item, so tools cannot impersonate another app source. */
export function mcpAppFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): McpAppReference | undefined {
  const app = compactDynamicToolOutput(item.output)?.[MCP_APP_OUTPUT_KEY];
  return app !== undefined &&
    (item.toolName === `${app.server}.${app.tool}` ||
      item.toolName === claudeMcpToolName(app.server, app.tool))
    ? app
    : undefined;
}

// A superset of every needle below, so most outputs are rejected by this single scan.
const FAILURE_HINT =
  /enoent|no such|no files found|not found|commandnotfound|not recognized|cannot (?:find path|be found)|exit/i;

/** Some providers report completion even when command output describes a failure. */
export function toolOutputIndicatesFailure(text: string): boolean {
  return (
    FAILURE_HINT.test(text) &&
    (/file not found|no files found|enoent|no such file|commandnotfoundexception|command not found|is not recognized as the name of a cmdlet|a parameter cannot be found that matches parameter name/i.test(
      text,
    ) ||
      (/cannot find path/i.test(text) && /because it does not exist/i.test(text)) ||
      (/is not recognized/i.test(text) && /the term '/i.test(text)) ||
      /exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text) ||
      /exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text))
  );
}

/** Whether a command failed. A reported exit code outranks text in its output. */
export function commandIndicatesFailure(command: {
  readonly exitCode?: number | undefined;
  readonly outputIndicatesFailure?: boolean | undefined;
  readonly output?: string | undefined;
}): boolean {
  if (command.exitCode !== undefined) return command.exitCode !== 0;
  return (
    command.outputIndicatesFailure === true ||
    (command.output !== undefined && toolOutputIndicatesFailure(command.output.slice(0, 32_768)))
  );
}

export interface ToolOutputImage {
  readonly mimeType: string;
  readonly data?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x2000));
  }
  return btoa(binary);
}

/** Node `JSON.stringify(Buffer)` and a live `Uint8Array` both arrive here. */
function imageBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data;
  if (!Predicate.isObject(data) || data.type !== "Buffer" || !Array.isArray(data.data)) {
    return undefined;
  }
  if (data.data.length > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return undefined;
  const bytes = new Uint8Array(data.data.length);
  for (let index = 0; index < data.data.length; index += 1) {
    const byte = data.data[index];
    if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) {
      return undefined;
    }
    bytes[index] = byte;
  }
  return bytes;
}

function imageDataBase64(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  const bytes = imageBytes(data);
  return bytes === undefined || bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
    ? undefined
    : bytesToBase64(bytes);
}

/** Raster types only, so agent SVG/HTML cannot be served inline. */
export function readToolOutputImage(block: unknown): ToolOutputImage | null {
  if (!Predicate.isObject(block) || block.type !== "image") return null;
  const source = Predicate.isObject(block.source) ? block.source : undefined;
  if (source !== undefined && source.type !== "base64") return null;
  const mimeType = source === undefined ? block.mimeType : source.media_type;
  const data = source === undefined ? block.data : source.data;
  if (typeof mimeType !== "string" || !isProviderSendTurnSupportedImageMimeType(mimeType)) {
    return null;
  }
  const image = { mimeType: mimeType.toLowerCase() };
  const encoded = imageDataBase64(data);
  return encoded === undefined ? image : { ...image, data: encoded };
}

function outputBlocks(value: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(value)) return value;
  if (Predicate.isObject(value) && Array.isArray(value.content)) return value.content;
  return [value];
}

export const MAX_TOOL_OUTPUT_IMAGES = 8;

export const MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH =
  Math.ceil(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / 3) * 4;

export function toolOutputImageBlocks(value: unknown): ReadonlyArray<unknown> {
  const blocks: unknown[] = [];
  for (const block of outputBlocks(value)) {
    if (readToolOutputImage(block) === null) continue;
    blocks.push(block);
    if (blocks.length === MAX_TOOL_OUTPUT_IMAGES) break;
  }
  return blocks;
}

/** Order defines the shared tool-output-image asset index. */
export function toolOutputImages(value: unknown): ReadonlyArray<ToolOutputImage> {
  return toolOutputImageBlocks(value).flatMap((block) => readToolOutputImage(block) ?? []);
}

export function mcpToolResultOutput(result: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}): unknown {
  const structuredContent =
    (Array.isArray(result.structuredContent) || Predicate.isObject(result.structuredContent)) &&
    Object.keys(result.structuredContent).length === 0
      ? undefined
      : result.structuredContent;
  if (structuredContent != null && toolOutputImages(result.content).length > 0) {
    return { content: result.content, structuredContent };
  }
  return structuredContent ?? result.content;
}

export function omitToolOutputImageData(value: unknown): unknown {
  const omit = (block: unknown) => {
    const image = readToolOutputImage(block);
    return image?.data === undefined ? block : { type: "image", mimeType: image.mimeType };
  };
  if (Array.isArray(value)) return value.map(omit);
  if (Predicate.isObject(value) && Array.isArray(value.content)) {
    return { ...value, content: value.content.map(omit) };
  }
  return omit(value);
}
