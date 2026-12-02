import type { OrchestrationV2TurnItem } from "@egresscode/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { turnItemOutputText } from "./itemDetail.ts";
import {
  workEntryDisplayIndicatesToolFailure,
  workEntryToolInput,
  type WorkLogPresentationEntry,
} from "./presentation.ts";
import { compactDynamicToolOutput } from "@egresscode/shared/toolOutput";
import { isEcWsReplaceWorkEntry, parseToolDiffOutput } from "./toolDiff.ts";

export interface EcWsReplaceGroupSummary {
  readonly editCount: number;
  readonly filePaths: readonly string[];
  readonly fileCount: number;
  readonly allHaveFilePaths: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly hasDiffStats: boolean;
  readonly allHaveDiffStats: boolean;
  readonly failedCount: number;
  readonly hasFailure: boolean;
  readonly status: "inProgress" | "failed" | "stopped" | "declined" | "completed";
}

export type EcWsReplaceWorkLogSegment<T> =
  | { readonly kind: "entry"; readonly id: string; readonly item: T }
  | {
      readonly kind: "ec-ws-replace-group";
      readonly id: string;
      readonly items: readonly [T, T, ...T[]];
      readonly summary: EcWsReplaceGroupSummary;
    };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizePath(value: string): string {
  const path = value.replaceAll("\\", "/");
  const prefix = /^(?:\/\/[^/]+\/+[^/]+|[a-z]:|\/)/i.exec(path)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of path.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length && parts.at(-1) !== "..") parts.pop();
    else if (!prefix) parts.push(part);
  }
  const base = prefix.replace(/([^/])\/{2,}/g, "$1/");
  return base + (parts.length && base && base !== "/" ? "/" : "") + parts.join("/");
}

function pathKey(value: string): string {
  return /^(?:[a-z]:\/|\/\/)/i.test(value) ? value.toLowerCase() : value;
}

export function withFetchedEcWsReplaceTurnItem(
  entry: WorkLogPresentationEntry,
  item: OrchestrationV2TurnItem,
): WorkLogPresentationEntry {
  const { toolData: _toolData, ...base } = entry;
  const status = item.status;
  return {
    ...base,
    structuredPayload: item,
    toolLifecycleStatus:
      status === "cancelled" || status === "interrupted"
        ? "stopped"
        : status === "running" || status === "pending" || status === "waiting"
          ? "inProgress"
          : status,
  };
}

export function extractEcWsReplaceEntryMeta(
  entry: WorkLogPresentationEntry,
  defaultRoot?: string | null | undefined,
) {
  const payload = entry.structuredPayload;
  const data = asRecord(entry.toolData);
  const output = [data?.output, data?.result, data?.rawOutput, data?.content, entry.detail].find(
    (value): value is string => typeof value === "string",
  );
  const outputText =
    payload?.type === "dynamic_tool" && payload.outputOmitted !== true
      ? turnItemOutputText(payload)
      : output;
  const input = asRecord(workEntryToolInput(entry));
  const parsedDiff = outputText
    ? parseToolDiffOutput(outputText, {
        toolName: payload?.type === "dynamic_tool" ? payload.toolName : entry.toolTitle,
        title: entry.label,
        args: input,
      })
    : null;
  const header = parsedDiff?.header?.kind === "ec-replace" ? parsedDiff.header : null;
  const lifecycle = entry.toolLifecycleStatus;
  const status =
    lifecycle === "inProgress" || lifecycle === "stopped" || lifecycle === "declined"
      ? lifecycle
      : workEntryDisplayIndicatesToolFailure(entry)
        ? "failed"
        : "completed";
  const compact =
    payload?.type === "dynamic_tool" && payload.outputOmitted === true
      ? compactDynamicToolOutput(payload.output)?.ecWsReplace
      : undefined;
  const reportedEdit = header ?? compact;
  const root =
    normalizePath(typeof input?.root === "string" ? input.root.trim() : "") ||
    normalizePath(compact?.root ?? "") ||
    normalizePath(defaultRoot?.trim() ?? "");
  const rootPrefix = root === "/" ? "/" : root ? root + "/" : "";
  const reportedPath =
    (reportedEdit && normalizePath(reportedEdit.path)) ||
    (typeof input?.path === "string" ? normalizePath(input.path) : "") ||
    normalizePath(entry.changedFiles?.[0] ?? "");
  const resolvedPath =
    reportedPath && !/^(?:[a-z]:\/|\/)/i.test(reportedPath)
      ? normalizePath(rootPrefix + reportedPath)
      : reportedPath;
  const fileKey = pathKey(resolvedPath);
  const path =
    rootPrefix && fileKey.startsWith(pathKey(rootPrefix))
      ? resolvedPath.slice(rootPrefix.length)
      : reportedPath;
  const stats = status === "completed" ? reportedEdit : undefined;
  return {
    path,
    fileKey,
    status,
    failed: status === "failed",
    inProgress: status === "inProgress",
    outputText,
    parsedDiff,
    additions: stats?.additions ?? null,
    deletions: stats?.deletions ?? null,
  };
}

export function summarizeEcWsReplaceGroup(
  entries: readonly WorkLogPresentationEntry[],
  defaultRoot?: string | null | undefined,
): EcWsReplaceGroupSummary {
  const paths = new Map<string, string>();
  let hasUnknownFilePath = false;
  let additions = 0;
  let deletions = 0;
  let statsCount = 0;
  let hasUnknownCompletedStats = false;
  let failedCount = 0;
  let completedCount = 0;
  let declinedCount = 0;
  let inProgress = false;
  for (const entry of entries) {
    const meta = extractEcWsReplaceEntryMeta(entry, defaultRoot);
    if (!meta.fileKey) hasUnknownFilePath = true;
    else if (!paths.has(meta.fileKey)) paths.set(meta.fileKey, meta.path);
    if (meta.additions !== null && meta.deletions !== null) {
      additions += meta.additions;
      deletions += meta.deletions;
      statsCount += 1;
    } else if (meta.status === "completed") {
      hasUnknownCompletedStats = true;
    }
    if (meta.failed) failedCount += 1;
    if (meta.status === "completed") completedCount += 1;
    if (meta.status === "declined") declinedCount += 1;
    inProgress ||= meta.inProgress;
  }
  const hasDiffStats = statsCount > 0 && !hasUnknownCompletedStats;
  return {
    editCount: entries.length,
    filePaths: [...paths.values()],
    allHaveFilePaths: !hasUnknownFilePath,
    fileCount: hasUnknownFilePath ? 0 : paths.size,
    additions: hasDiffStats ? additions : 0,
    deletions: hasDiffStats ? deletions : 0,
    hasDiffStats,
    allHaveDiffStats: statsCount === entries.length,
    failedCount,
    hasFailure: failedCount > 0,
    status: inProgress
      ? "inProgress"
      : completedCount > 0
        ? "completed"
        : failedCount > 0
          ? "failed"
          : declinedCount === entries.length
            ? "declined"
            : "stopped",
  };
}

export function groupConsecutiveEcWsReplaceEntries<T>(
  items: readonly T[],
  getWorkEntry: (item: T) => WorkLogPresentationEntry,
  defaultRoot?: string | null | undefined,
): EcWsReplaceWorkLogSegment<T>[] {
  const segments: EcWsReplaceWorkLogSegment<T>[] = [];
  let index = 0;
  while (index < items.length) {
    const first = items[index]!;
    const firstEntry = getWorkEntry(first);
    const next = index + 1;
    if (
      next < items.length &&
      isEcWsReplaceWorkEntry(firstEntry) &&
      isEcWsReplaceWorkEntry(getWorkEntry(items[next]!))
    ) {
      const second = items[next]!;
      let end = next + 1;
      while (end < items.length && isEcWsReplaceWorkEntry(getWorkEntry(items[end]!))) end += 1;
      const rest = items.slice(next + 1, end);
      segments.push({
        kind: "ec-ws-replace-group",
        id: "ec-ws-replace-group:" + firstEntry.id,
        items: [first, second, ...rest],
        summary: summarizeEcWsReplaceGroup(
          [firstEntry, getWorkEntry(second), ...rest.map(getWorkEntry)],
          defaultRoot,
        ),
      });
      index = end;
    } else {
      segments.push({ kind: "entry", id: firstEntry.id, item: first });
      index = next;
    }
  }
  return segments;
}

export function formatEcWsReplaceGroupLabel(
  summary: Pick<EcWsReplaceGroupSummary, "editCount" | "status">,
  resolve: MFunctionType = mFallback,
): string {
  const count = summary.editCount;
  switch (summary.status) {
    case "inProgress":
      return resolve(msg("Editing workspace files ({count})", { count }));
    case "failed":
      return resolve(msg("Failed to edit workspace files ({count})", { count }));
    case "stopped":
      return resolve(msg("Stopped editing workspace files ({count})", { count }));
    case "declined":
      return resolve(msg("Declined to edit workspace files ({count})", { count }));
    case "completed":
      return resolve(msg("Edited workspace files ({count})", { count }));
  }
}

export function formatEcWsReplaceGroupFileCount(
  fileCount: number,
  resolve: MFunctionType = mFallback,
): string | null {
  return fileCount <= 0
    ? null
    : resolve(
        msg("{count, plural, one {{count} file} other {{count} files}}", { count: fileCount }),
      );
}
