import type { ToolLifecycleItemType } from "@egresscode/contracts";

import {
  isEcMcpServerName,
  isMcpToolIdentifier,
  normalizeEcMcpToolLabel,
  parseMcpQualifiedToolName,
  resolveEcMcpToolDefinition,
  unwrapMcpWrapperToolCall,
} from "./ecMcpToolPresentation.ts";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function claudeSkillInvocation(
  toolName: string | null | undefined,
  input: unknown,
): { readonly name: string; readonly args: string | undefined } | undefined {
  if (toolName !== "Skill") return undefined;
  const record = asRecord(input);
  const name = asTrimmedString(record?.skill);
  return name === undefined ? undefined : { name, args: asTrimmedString(record?.args) };
}

export function isJavaScriptReplTool(toolName: string | null | undefined): boolean {
  return toolName === "js" || toolName === "cua_repl.js" || toolName === "node_repl.js";
}

export const COMPUTER_USE_TOOL_SOURCE = {
  key: "computer-use",
  name: "Computer Use",
  kind: "computer",
} as const;

export function dynamicToolSurface(toolName: string | null | undefined, input: unknown) {
  if (toolName === "cua_repl.js") return "computer" as const;
  const code = asRecord(input)?.code;
  return isJavaScriptReplTool(toolName) &&
    typeof code === "string" &&
    (/\bsky\s*\./u.test(code) || /["']@oai\/sky["']/u.test(code))
    ? ("computer" as const)
    : undefined;
}

export type DynamicToolTitle =
  | { readonly kind: "title"; readonly title: string }
  | { readonly kind: "computer-use" }
  | { readonly kind: "run-javascript" }
  | { readonly kind: "skill"; readonly name: string };

function mcpToolNameForTitle(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const label = normalizeEcMcpToolLabel(value);
  const qualified = parseMcpQualifiedToolName(label);
  if (qualified) return qualified.tool;
  const dot = label.indexOf(".");
  if (dot === -1 || !isEcMcpServerName(label.slice(0, dot))) return undefined;
  const tool = label.slice(dot + 1);
  return isMcpToolIdentifier(tool) ? tool : undefined;
}

export function describeDynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
): DynamicToolTitle | undefined {
  const wrapper = unwrapMcpWrapperToolCall({ toolName, title: retainedTitle, args: input });
  if (wrapper) {
    if (!isEcMcpServerName(wrapper.serverName)) {
      return { kind: "title", title: `${wrapper.serverName}/${wrapper.toolName}` };
    }
    toolName = `eccode.${wrapper.toolName}`;
    input = wrapper.argumentsRecord;
    retainedTitle = undefined;
  }
  if (isJavaScriptReplTool(toolName)) {
    const title = asTrimmedString(retainedTitle);
    const meaningfulTitle =
      title && title.toLowerCase() !== "js" && title.toLowerCase() !== toolName?.toLowerCase()
        ? title
        : undefined;
    const shown = asTrimmedString(asRecord(input)?.title) ?? meaningfulTitle;
    if (shown) return { kind: "title", title: shown };
    return dynamicToolSurface(toolName, input) === "computer"
      ? { kind: "computer-use" }
      : { kind: "run-javascript" };
  }
  const skill = claudeSkillInvocation(toolName, input);
  if (skill) return { kind: "skill", name: skill.name };

  const trimmedName = asTrimmedString(toolName);
  const title = asTrimmedString(retainedTitle);
  const titleTool = mcpToolNameForTitle(title);
  const tool =
    mcpToolNameForTitle(trimmedName) ?? (trimmedName?.includes(".") ? undefined : titleTool);
  if (
    !tool ||
    resolveEcMcpToolDefinition(trimmedName, input) ||
    (!trimmedName?.includes(".") && titleTool && resolveEcMcpToolDefinition(title, input))
  ) {
    return undefined;
  }
  const humanized = tool.replace(/[_-]+/g, " ").trimEnd();
  const normalizedTitle = title ? normalizeEcMcpToolLabel(title).toLowerCase() : undefined;
  if (
    title &&
    !titleTool &&
    normalizedTitle !== normalizeEcMcpToolLabel(trimmedName ?? "").toLowerCase() &&
    normalizedTitle !== tool.toLowerCase() &&
    title !== humanized
  ) {
    return { kind: "title", title };
  }
  return { kind: "title", title: humanized.charAt(0).toUpperCase() + humanized.slice(1) };
}

export function dynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
): string | undefined {
  const title = describeDynamicToolTitle(toolName, input, retainedTitle);
  switch (title?.kind) {
    case undefined:
      return undefined;
    case "title":
      return title.title;
    case "computer-use":
      return "Computer use";
    case "run-javascript":
      return "Run JavaScript";
    case "skill":
      return `Skill: ${title.name}`;
  }
}

function recordHasKeys(
  value: Record<string, unknown> | undefined,
): value is Record<string, unknown> {
  return value !== undefined && Object.keys(value).length > 0;
}

function normalizeCommandValue(value: unknown): string | undefined {
  const direct = asTrimmedString(value);
  if (direct) {
    return direct;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const entry of value) {
    const part = asTrimmedString(entry);
    if (part !== undefined) {
      parts.push(part);
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function stripTrailingExitCode(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  const match = /^(?<output>[\s\S]*?)(?:\s*<exited with exit code \d+>)\s*$/iu.exec(trimmed);
  const output = match?.groups?.output?.trim() ?? trimmed;
  return output.length > 0 ? output : undefined;
}

function extractCommandFromTitle(title: string | undefined): string | undefined {
  if (!title) {
    return undefined;
  }
  const backtickMatch = /`([^`]+)`/u.exec(title);
  return backtickMatch?.[1]?.trim() || undefined;
}

function extractToolCommand(data: Record<string, unknown> | undefined, title: string | undefined) {
  const item = asRecord(data?.item);
  const itemInput = asRecord(item?.input);
  const itemResult = asRecord(item?.result);
  const rawInput = asRecord(data?.rawInput);
  const candidates = [
    normalizeCommandValue(item?.command),
    normalizeCommandValue(itemInput?.command),
    normalizeCommandValue(itemResult?.command),
    normalizeCommandValue(data?.command),
    normalizeCommandValue(rawInput?.command),
  ];
  const direct = candidates.find((candidate) => candidate !== undefined);
  if (direct) {
    return direct;
  }
  const executable = asTrimmedString(rawInput?.executable);
  const args = normalizeCommandValue(rawInput?.args);
  if (executable && args) {
    return `${executable} ${args}`;
  }
  if (executable) {
    return executable;
  }
  return extractCommandFromTitle(title);
}

const PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "absolute_path",
  "AbsolutePath",
  "relativePath",
  "filename",
  "fileName",
  "newPath",
  "oldPath",
] as const;

function collectPaths(
  value: unknown,
  paths: string[],
  seen: Set<string>,
  depth: number,
  limit: number,
): void {
  if (depth > 4 || paths.length >= limit) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectPaths(entry, paths, seen, depth + 1, limit);
      if (paths.length >= limit) {
        return;
      }
    }
    return;
  }
  const record = asRecord(value);
  if (!record) {
    return;
  }
  for (const key of PATH_KEYS) {
    const candidate = asTrimmedString(record[key]);
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    paths.push(candidate);
    if (paths.length >= limit) {
      return;
    }
  }
  for (const nestedKey of ["locations", "item", "input", "result", "rawInput", "data", "changes"]) {
    if (!(nestedKey in record)) {
      continue;
    }
    collectPaths(record[nestedKey], paths, seen, depth + 1, limit);
    if (paths.length >= limit) {
      return;
    }
  }
}

export function collectToolFilePaths(data: unknown): string[] {
  const paths: string[] = [];
  collectPaths(data, paths, new Set<string>(), 0, 8);
  return paths;
}

function extractPrimaryPath(data: Record<string, unknown> | undefined): string | undefined {
  return collectToolFilePaths(data)[0];
}

/**
 * A null field clears it (ACP v2) and a nonempty rawInput replaces the previous one.
 * An empty rawInput keeps the previous one; later ACP updates often resend an empty object.
 */
export function mergeToolActivityData(
  previous: unknown,
  next: unknown,
): Record<string, unknown> | undefined {
  const previousRecord = asRecord(previous);
  const nextRecord = asRecord(next);
  if (!nextRecord) {
    return previousRecord;
  }
  const merged = { ...previousRecord, ...nextRecord };
  for (const [key, value] of Object.entries(merged)) {
    if (value === null) {
      delete merged[key];
    }
  }
  if (!previousRecord || nextRecord.rawInput === null) {
    return merged;
  }
  const previousInput = asRecord(previousRecord.rawInput);
  const nextInput = asRecord(nextRecord.rawInput);
  const rawInput = recordHasKeys(nextInput) ? nextInput : (previousInput ?? nextInput);
  if (recordHasKeys(rawInput)) {
    merged.rawInput = rawInput;
  } else {
    delete merged.rawInput;
  }
  return merged;
}

function normalizeEquivalentValue(value: string | undefined): string | undefined {
  const trimmed = asTrimmedString(value);
  if (!trimmed) {
    return undefined;
  }
  return trimmed
    .replace(/\s+/gu, " ")
    .replace(/\s+(?:complete|completed|started)\s*$/iu, "")
    .trim();
}

function isEquivalent(left: string | undefined, right: string | undefined): boolean {
  const normalizedLeft = normalizeEquivalentValue(left)?.toLowerCase();
  const normalizedRight = normalizeEquivalentValue(right)?.toLowerCase();
  return normalizedLeft !== undefined && normalizedLeft === normalizedRight;
}

export type ToolActivityAction = "command" | "read" | "file_change" | "search" | "other";

function toolNameToken(value: string | undefined): string | undefined {
  const trimmed = asTrimmedString(value);
  if (!trimmed || /__|[./]/u.test(trimmed)) {
    return undefined;
  }
  return trimmed.replace(/[_\s-]/gu, "").toLowerCase();
}

export function classifyToolActivity(input: {
  readonly itemType?: ToolLifecycleItemType | string | null | undefined;
  readonly requestKind?: string | null | undefined;
  readonly title?: string | undefined;
  readonly data?: Record<string, unknown> | undefined;
}): ToolActivityAction {
  const itemType = input.itemType ?? undefined;
  const requestKind = asTrimmedString(input.requestKind)?.toLowerCase();
  const kind = asTrimmedString(input.data?.kind)?.toLowerCase();
  const rawToolName =
    asTrimmedString(input.data?.toolName) ?? asTrimmedString(asRecord(input.data?.item)?.tool);
  const toolName = toolNameToken(rawToolName?.replace(/^(?:Running |Run )|\?$/giu, ""));

  if (itemType === "command_execution") {
    return "command";
  }
  if (itemType === "image_view") {
    return "read";
  }
  if (itemType === "file_change") {
    return "file_change";
  }
  if (itemType === "web_search") {
    return "search";
  }
  if (requestKind === "command" || kind === "execute") {
    return "command";
  }
  if (
    requestKind === "file-change" ||
    kind === "edit" ||
    kind === "move" ||
    kind === "delete" ||
    kind === "write"
  ) {
    return "file_change";
  }
  if (
    kind === "search" ||
    toolName === "find" ||
    toolName === "grep" ||
    toolName === "glob" ||
    toolName === "rg" ||
    toolName === "ls"
  ) {
    return "search";
  }
  if (requestKind === "file-read" || kind === "read") {
    return "read";
  }
  if (toolName === "terminal" || toolName === "bash" || toolName === "shell") {
    return "command";
  }
  if (
    toolName === "read" ||
    toolName === "readfile" ||
    toolName === "viewfile" ||
    toolName === "clientviewfile"
  ) {
    return "read";
  }
  return "other";
}

const SEARCH_QUERY_KEYS = ["pattern", "query", "searchTerm", "regex", "grep", "needle"] as const;
const SEARCH_GLOB_KEYS = [
  "glob",
  "globPattern",
  "glob_pattern",
  "include",
  "filePattern",
  "file_pattern",
] as const;
const SEARCH_TARGET_KEYS = [
  "path",
  "target_directory",
  "targetDirectory",
  "directory",
  "cwd",
  "root",
] as const;

const INTERNAL_PROVIDER_DIRECTORY =
  /\/(?:userdata\/providers|antigravity-tmp|antigravity-acp\/brain\/[^/]+\/(?:mcp|\.system_generated))(?=\/|$)/u;

function stripLocalFileUri(value: string): string {
  let path = value.trim();
  if (/^file:\/\//i.test(path)) {
    path = path.replace(/^file:\/\/(?:localhost(?=\/))?/i, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      // Keep malformed URI escapes literal.
    }
    path = path.replace(/^\/(?=[a-z]:[\\/]|\\\\\?\\)/i, "");
  }
  return path.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, "");
}

function normalizeRuntimePath(value: string, preserveCase = false): string {
  const path = stripLocalFileUri(value).replaceAll("\\", "/");
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  const normalized = `/${segments.join("/")}`;
  return !preserveCase && /^(?:[a-z]:\/|\/\/)/i.test(path) ? normalized.toLowerCase() : normalized;
}

export function isInternalProviderRuntimePath(rawPath: string, workspaceRoot?: string | null) {
  const stripped = stripLocalFileUri(rawPath);
  if (!/^(?:[a-z]:[\\/]|~[\\/]|[\\/])/iu.test(stripped)) return false;
  const path = normalizeRuntimePath(stripped);
  const match = INTERNAL_PROVIDER_DIRECTORY.exec(path);
  if (!match) return false;
  if (!workspaceRoot) return true;
  const directory = path.slice(0, match.index + match[0].length);
  const root = normalizeRuntimePath(workspaceRoot);
  return root !== directory && !root.startsWith(`${directory}/`);
}

function parseInternalSpillOutputPath(
  rawPath: string,
  workspaceRoot?: string | null,
): { readonly stepId?: string } | null {
  const stripped = stripLocalFileUri(rawPath);
  if (!/^(?:[a-z]:[\\/]|~[\\/]|[\\/])/i.test(stripped)) return null;

  const path = normalizeRuntimePath(rawPath, true);
  const step = /\/\.system_generated\/steps\/([^/]+)\/output\.txt$/i.exec(path);
  const marker = step ?? /\/\.system_generated\//i.exec(path);
  if (!marker || (!step && !isInternalProviderRuntimePath(rawPath, workspaceRoot))) return null;

  if (workspaceRoot) {
    const directory = normalizeRuntimePath(rawPath).slice(
      0,
      marker.index + "/.system_generated".length,
    );
    const root = normalizeRuntimePath(workspaceRoot);
    if (root === directory || root.startsWith(directory + "/")) return null;
  }

  return step?.[1] ? { stepId: step[1] } : {};
}

export function formatInternalSpillOutputLabel(
  rawPath: string,
  workspaceRoot?: string | null,
): string | null {
  const spill = parseInternalSpillOutputPath(rawPath, workspaceRoot);
  if (!spill) return null;
  const step = spill.stepId;
  if (!step) return "internal tool output";
  return /^step[-_\s]/i.test(step)
    ? "truncated output (" + step + ")"
    : "truncated output (step " + step + ")";
}

const SPILL_SEPARATOR = /(?:\\\\|[\\/])/.source;
const SPILL_QUOTE = /["'`]/.source;
const SPILL_QUOTED_BODY = /[^\r\n"'`<>]*?/.source;
const SPILL_CHAR = /[^\s"'`<>,;:()[\]{}]/.source;
const SPILL_DRIVE_PREFIX = /(?:\\{2,4}\?\\{1,2})?[a-z]:/.source;
const SPILL_URI_PREFIX = /file:\/\/(?:localhost)?/.source;
const SPILL_START = `(?:${SPILL_URI_PREFIX}|(?:${SPILL_DRIVE_PREFIX}|~?)(?=${SPILL_SEPARATOR}))`;
const SPILL_DIRECTORY = String.raw`${SPILL_SEPARATOR}\.system_generated${SPILL_SEPARATOR}`;
const SPILL_STEP_ID = /[^\\/\s"'`<>]+/.source;
const SPILL_STEP = String.raw`${SPILL_DIRECTORY}steps${SPILL_SEPARATOR}${SPILL_STEP_ID}${SPILL_SEPARATOR}output\.txt`;
const SPILL_TOKEN_END = /(?=\.?(?:$|[\s"'`<>,;)\]}:(]))/.source;
const SPILL_NOTICE_INTRO =
  /(The tool's output was truncated due to being too long\.\s*)?You can find the full output in a file at\s+/
    .source;
const SPILL_NOTICE = new RegExp(
  String.raw`${SPILL_NOTICE_INTRO}(${SPILL_QUOTE}?)(${SPILL_START}${SPILL_QUOTED_BODY}${SPILL_STEP})\2\.?${SPILL_TOKEN_END}`,
  "gi",
);

const SPILL_OTHER_END = /[^\s"'`<>,;:().[\]{}]/.source;
const SPILL_WINDOWS_BODY = /(?:(?![ \t]+~?[\\/])[^\r\n"'`<>:])*?/.source;
const SPILL_HTTP_URL = /https?:\/\/[^\s"'`<>]+/.source;
const SPILL_TOKEN_START = /(?<![\w\\/.:~%-])/.source;
const SPILL_QUOTED = String.raw`(${SPILL_QUOTE})(${SPILL_START}${SPILL_QUOTED_BODY}(?:${SPILL_STEP}|${SPILL_DIRECTORY}${SPILL_QUOTED_BODY}))\1`;
const SPILL_BARE = `(${SPILL_DRIVE_PREFIX}(?=${SPILL_SEPARATOR})${SPILL_WINDOWS_BODY}${SPILL_STEP}|${SPILL_START}${SPILL_CHAR}*?(?:${SPILL_STEP}|${SPILL_DIRECTORY}${SPILL_CHAR}*${SPILL_OTHER_END}))${SPILL_TOKEN_END}`;
const SPILL_TOKENS = new RegExp(
  `${SPILL_TOKEN_START}(?:${SPILL_HTTP_URL}|${SPILL_QUOTED}|${SPILL_BARE})`,
  "gi",
);

function unescapeSpillPath(path: string): string {
  const extendedPrefix = /^(?:file:\/\/(?:localhost)?\/?)?\\\\\?\\(?!\\)/i.exec(path)?.[0] ?? "";
  return extendedPrefix + path.slice(extendedPrefix.length).replaceAll("\\\\", "\\");
}

export function sanitizeToolSpillPaths(text: string, workspaceRoot?: string | null): string {
  if (!/\.system_generated|antigravity-tmp/i.test(text)) return text;
  return text
    .replace(SPILL_NOTICE, (match, intro: string | undefined, _quote: string, path: string) => {
      if (!parseInternalSpillOutputPath(unescapeSpillPath(path), workspaceRoot)) return match;
      return intro
        ? "The tool's output was truncated due to being too long (full output saved internally)."
        : "Full output saved internally.";
    })
    .replace(
      SPILL_TOKENS,
      (match, quote: string | undefined, quoted: string | undefined, bare: string | undefined) => {
        const path = quoted ?? bare;
        if (!path) return match;
        const label = formatInternalSpillOutputLabel(unescapeSpillPath(path), workspaceRoot);
        if (!label) return match;
        const safeLabel = label.replace(/["\\\u0000-\u001f]/g, (character) =>
          encodeURIComponent(character),
        );
        const boundary = quote ?? "";
        return boundary + "[" + safeLabel + "]" + boundary;
      },
    );
}

const INSPECTION_TITLE =
  /^(?:read(?:ing)?(?: file)?|view(?:ing)?(?: file)?|list(?:ed|ing)?(?: directory)?|search(?:ed|ing)?(?: in)?)\s+/iu;

export function isInternalProviderSchemaRead(input: {
  readonly status?: string | null | undefined;
  readonly requestKind?: string | null | undefined;
  readonly itemType?: string | null | undefined;
  readonly toolName?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly detail?: string | null | undefined;
  readonly rawInput?: unknown;
  readonly workspaceRoot?: string | null | undefined;
}): boolean {
  if (
    input.status === "failed" ||
    input.itemType === "image_view" ||
    input.itemType === "file_change" ||
    input.itemType === "command_execution"
  )
    return false;

  const data = asRecord(input.rawInput);
  const name = asTrimmedString(input.toolName) ?? asTrimmedString(data?.toolName);
  const nativeName = name?.replace(/^(?:Running |Run )|\?$/giu, "");
  const token = toolNameToken(nativeName);
  if (
    /^(?:(?:client)?(?:write|edit|replace|delete|move|create|patch|update|insert|append)|applypatch|(?:client)?viewimage|imageview)/u.test(
      token ?? "",
    )
  ) {
    return false;
  }
  const kind = asTrimmedString(data?.kind)?.toLowerCase();
  const action = classifyToolActivity({
    itemType: input.itemType,
    requestKind: input.requestKind,
    data: { kind, toolName: nativeName },
  });
  const search = action === "search" || input.itemType === "file_search";
  const inspection =
    search ||
    action === "read" ||
    kind === "list" ||
    /^(?:(?:client)?(?:viewfile|readfile)|list(?:files|directory|dir)?|search(?:files|code)?|grepsearch|findfiles)$/u.test(
      token ?? "",
    ) ||
    ((!name || name === "Tool" || name === input.title) &&
      INSPECTION_TITLE.test(input.title?.trim() ?? ""));
  if (!inspection || action === "file_change" || action === "command") return false;

  const paths: string[] = [];
  const seen = new Set<string>();
  const pathLimit = 64;
  for (const value of [input.rawInput, input.detail, input.title]) {
    if (typeof value === "string") {
      const text = value.trim();
      if (text.startsWith("{")) {
        try {
          collectPaths(JSON.parse(text), paths, seen, 0, pathLimit);
        } catch {
          // Provider details are often plain text.
        }
      } else {
        const path = text.replace(INSPECTION_TITLE, "").replace(/^[`'"]|[`'"]$/gu, "");
        if (/^(?:[A-Za-z]:)?(?:~?[\\/]|\.\.?[\\/])/u.test(path) && !/[\r\n]/u.test(path)) {
          if (/\s\+\d+ more$/u.test(path)) {
            if (paths.length === 0) return false;
          } else {
            paths.push(path);
          }
        }
      }
    } else {
      collectPaths(value, paths, seen, 0, pathLimit);
    }
  }
  if (search || kind === "list" || token?.startsWith("list")) {
    const target = searchInputRecord(data);
    for (const key of SEARCH_TARGET_KEYS) {
      const path = asTrimmedString(target?.[key]);
      if (path) paths.push(path);
    }
  }
  return (
    paths.length > 0 &&
    paths.length < pathLimit &&
    paths.every((path) => isInternalProviderRuntimePath(path, input.workspaceRoot))
  );
}

function firstInputString(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = asTrimmedString(record[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function searchInputRecord(
  data: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return (
    [data?.rawInput, data?.input, asRecord(data?.item)?.input]
      .map(asRecord)
      .find((record) => recordHasKeys(record ?? undefined)) ?? data
  );
}

function searchTargetName(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.split(/[\\/]/u).findLast((part) => part.length > 0 && part !== ".");
}

export function searchToolLabelParts(data: Record<string, unknown> | undefined) {
  const input = searchInputRecord(data);
  return {
    query: firstInputString(input, SEARCH_QUERY_KEYS),
    glob: firstInputString(input, SEARCH_GLOB_KEYS),
    target: searchTargetName(firstInputString(input, SEARCH_TARGET_KEYS)),
  };
}

export function formatSearchToolLabel(
  data: Record<string, unknown> | undefined,
): string | undefined {
  const { query, glob, target } = searchToolLabelParts(data);
  if (query && target) {
    return `Searched ${query} in ${target}`;
  }
  if (glob && target) {
    return `Searched files ${glob} in ${target}`;
  }
  if (glob) {
    return `Searched files ${glob}`;
  }
  if (query) {
    return `Searched ${query}`;
  }
  if (target) {
    return `Searched in ${target}`;
  }
  return undefined;
}

export function formatReadToolLabel(path: string, extraCount = 0): string {
  const trimmed = path.trim();
  const suffix = extraCount > 0 ? ` +${extraCount} more` : "";
  if (!trimmed) {
    return `Read file${suffix}`;
  }
  return `Read ${trimmed}${suffix}`;
}

export interface ToolActivityPresentationInput {
  readonly itemType?: ToolLifecycleItemType | null | undefined;
  readonly title?: string | null | undefined;
  readonly detail?: string | null | undefined;
  readonly data?: unknown;
  readonly fallbackSummary?: string | null | undefined;
}

export interface ToolActivityPresentation {
  readonly summary: string;
  readonly detail?: string | undefined;
}

export function deriveToolActivityPresentation(
  input: ToolActivityPresentationInput,
): ToolActivityPresentation {
  const title = asTrimmedString(input.title);
  const detail = stripTrailingExitCode(asTrimmedString(input.detail));
  const fallbackSummary = asTrimmedString(input.fallbackSummary) ?? "Tool";
  const data = asRecord(input.data);
  const command = extractToolCommand(data, title);
  const primaryPath = extractPrimaryPath(data);
  const action = classifyToolActivity({
    itemType: input.itemType,
    title,
    data,
  });

  if (action === "command") {
    return {
      summary: "Ran command",
      ...(command ? { detail: command } : {}),
    };
  }

  if (action === "read") {
    if (primaryPath) {
      return {
        summary: formatReadToolLabel(primaryPath),
      };
    }
    return {
      summary: "Read file",
    };
  }

  if (action === "file_change") {
    return {
      summary: "Changed files",
      ...(primaryPath ? { detail: primaryPath } : {}),
    };
  }

  if (action === "search") {
    const searchLabel = formatSearchToolLabel(data);
    if (searchLabel) {
      return { summary: searchLabel };
    }
    return {
      summary: "Searched files",
    };
  }

  if (detail && !isEquivalent(detail, title) && !isEquivalent(detail, fallbackSummary)) {
    return {
      summary: title ?? fallbackSummary,
      detail,
    };
  }

  return {
    summary: title ?? fallbackSummary,
  };
}
