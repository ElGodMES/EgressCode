import {
  parseEcWsReadSlicesFromWorkEntry,
  type ParsedEcWsReadSlice,
} from "@egresscode/client-runtime/work-log/ec-ws-read-slices";
import {
  AuthFilesystemReadScope,
  type EnvironmentId,
  type ProjectReadFileSliceResult,
  type ThreadId,
} from "@egresscode/contracts";
import { useNavigation } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View, type GestureResponderEvent } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useDeadlinePassed } from "../../lib/clock";
import { cn } from "../../lib/cn";
import type { ThreadFeedActivity } from "../../lib/threadActivity";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { fileRoutePathSegments } from "../files/filePath";

const MAX_COLLAPSED_CHIPS = 6;
const COPY_FEEDBACK_DURATION_MS = 1200;

interface EcWsReadSlicePreviewProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly slices: ReadonlyArray<ParsedEcWsReadSlice>;
  readonly toolCallTimestampMs?: number | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
}

export function resolveThreadWorkGroupFixedItemSize(params: {
  readonly row: Pick<ThreadFeedActivity, "id" | "workEntry">;
  readonly index: number;
  readonly activityCount: number;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly fixedRowHeight: number | undefined;
  readonly rowGap: number;
  readonly workspaceRoot?: string | null | undefined;
  readonly openSliceRows?: Readonly<Record<string, boolean>> | undefined;
}): number | undefined {
  if (
    params.fixedRowHeight === undefined ||
    params.expandedRows[params.row.id] ||
    params.openSliceRows?.[params.row.id] ||
    parseEcWsReadSlicesFromWorkEntry(params.row.workEntry, {
      workspaceRoot: params.workspaceRoot,
    }) !== null
  ) {
    return undefined;
  }
  return params.fixedRowHeight + (params.index < params.activityCount - 1 ? params.rowGap : 0);
}

function stopPressPropagation(event?: GestureResponderEvent) {
  event?.stopPropagation?.();
}

function resolveSliceHeaderPath(
  slice: ParsedEcWsReadSlice,
  result: ProjectReadFileSliceResult | null,
): string {
  const relativePath = result?.resolvedRelativePath.trim();
  return relativePath && relativePath.length > 0 ? relativePath : slice.displayPath;
}

function resolveSliceHeaderLocation(
  slice: ParsedEcWsReadSlice,
  result: ProjectReadFileSliceResult | null,
): string {
  if (result === null) return slice.chipLabel;
  const resolvedPath = resolveSliceHeaderPath(slice, result);
  if (result.endLine >= result.startLine && result.endLine > 0) {
    return `${resolvedPath}:${result.startLine}-${result.endLine}`;
  }
  if (result.status === "ok" && result.totalLines > 0) {
    return `${resolvedPath}:${result.startLine}`;
  }
  return resolvedPath;
}

function resolveOpenTargetLine(result: ProjectReadFileSliceResult): number {
  if (result.status === "symbol_not_found" || result.status === "past_eof") return 1;
  return result.startLine;
}

function SliceCodeBody(props: { readonly result: ProjectReadFileSliceResult }) {
  const lines = props.result.contents.split("\n");
  const lastLineNumber = props.result.startLine + Math.max(0, lines.length - 1);
  const gutterCharWidth = Math.max(2, String(lastLineNumber).length);

  return (
    <ScrollView
      nestedScrollEnabled
      directionalLockEnabled
      showsVerticalScrollIndicator
      className="max-h-60"
    >
      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator
        contentContainerStyle={{ flexGrow: 1 }}
      >
        <View className="py-1.5" style={{ direction: "ltr" }}>
          {lines.map((line, index) => {
            const lineNumber = props.result.startLine + index;
            return (
              <View key={lineNumber} className="flex-row items-start px-2">
                <Text
                  selectable={false}
                  className="mr-2.5 text-right font-mono text-2xs leading-normal text-foreground-subtle"
                  style={{
                    minWidth: gutterCharWidth * 8,
                    fontVariant: ["tabular-nums"],
                    writingDirection: "ltr",
                  }}
                >
                  {lineNumber}
                </Text>
                <Text
                  selectable
                  className="font-mono text-2xs leading-normal text-foreground"
                  style={{ writingDirection: "ltr" }}
                >
                  {line.length > 0 ? line : " "}
                </Text>
              </View>
            );
          })}
        </View>
      </ScrollView>
    </ScrollView>
  );
}

export function EcWsReadSlicePreview(props: EcWsReadSlicePreviewProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const [activeSliceKey, setActiveSliceKey] = useState<string | null>(null);
  const [showAllChips, setShowAllChips] = useState(false);
  const [copiedState, setCopiedState] = useState<{
    readonly sliceKey: string;
    readonly copiedAtMs: number;
  } | null>(null);

  const activeSlice =
    activeSliceKey === null
      ? null
      : (props.slices.find((slice) => slice.key === activeSliceKey) ?? null);

  const canReadFiles = useEnvironmentScope(
    activeSlice !== null ? props.environmentId : null,
    AuthFilesystemReadScope,
  );

  const sliceAtom =
    activeSlice !== null && canReadFiles && activeSlice.cwd !== null
      ? projectEnvironment.readFileSlice({
          environmentId: props.environmentId,
          input: {
            cwd: activeSlice.cwd,
            path: activeSlice.rawPath,
            ...(activeSlice.startLine !== undefined ? { startLine: activeSlice.startLine } : {}),
            ...(activeSlice.endLine !== undefined ? { endLine: activeSlice.endLine } : {}),
            ...(activeSlice.maxLines !== undefined ? { maxLines: activeSlice.maxLines } : {}),
            ...(activeSlice.symbol !== undefined ? { symbol: activeSlice.symbol } : {}),
            ...(activeSlice.contextLines !== undefined
              ? { contextLines: activeSlice.contextLines }
              : {}),
            ...(props.toolCallTimestampMs !== undefined
              ? { toolCallTimestampMs: props.toolCallTimestampMs }
              : {}),
          },
        })
      : null;

  const sliceQuery = useEnvironmentQuery(sliceAtom);
  const isLoading = sliceAtom !== null && sliceQuery.isPending;

  const copyFeedbackEnded = useDeadlinePassed(
    copiedState !== null && activeSlice !== null && copiedState.sliceKey === activeSlice.key
      ? copiedState.copiedAtMs + COPY_FEEDBACK_DURATION_MS
      : null,
  );
  const isCopied =
    copiedState !== null &&
    activeSlice !== null &&
    copiedState.sliceKey === activeSlice.key &&
    !copyFeedbackEnded;

  const visibleSlices =
    showAllChips || props.slices.length <= MAX_COLLAPSED_CHIPS
      ? props.slices
      : props.slices.slice(0, MAX_COLLAPSED_CHIPS);
  const hiddenCount = props.slices.length - visibleSlices.length;

  const handleToggleSlice = (slice: ParsedEcWsReadSlice, event?: GestureResponderEvent) => {
    stopPressPropagation(event);
    void Haptics.selectionAsync();
    const nextKey = activeSliceKey === slice.key ? null : slice.key;
    setActiveSliceKey(nextKey);
    props.onOpenChange?.(nextKey !== null);
  };

  const handleCopyPath = (slice: ParsedEcWsReadSlice) => {
    void Haptics.selectionAsync();
    void Clipboard.setStringAsync(slice.displayPath).catch(() => undefined);
  };

  const result = sliceQuery.data;
  const resolvedRelativePath =
    activeSlice !== null ? resolveSliceHeaderPath(activeSlice, result) : "";
  const headerLocation =
    activeSlice !== null ? resolveSliceHeaderLocation(activeSlice, result) : "";
  const canCopyContents =
    activeSlice !== null &&
    result !== null &&
    result.status === "ok" &&
    result.totalLines > 0 &&
    result.endLine >= result.startLine &&
    result.endLine > 0 &&
    !isLoading;
  const canOpenFile =
    activeSlice !== null && canReadFiles && result !== null && result.exists && !isLoading;

  const handleCopySlice = (event?: GestureResponderEvent) => {
    stopPressPropagation(event);
    if (!canCopyContents || activeSlice === null || result === null) return;
    void Haptics.selectionAsync();
    void Clipboard.setStringAsync(result.contents)
      .then(() => {
        setCopiedState({ sliceKey: activeSlice.key, copiedAtMs: Date.now() });
      })
      .catch(() => undefined);
  };

  const handleOpenFile = (event?: GestureResponderEvent) => {
    stopPressPropagation(event);
    if (!canOpenFile || activeSlice === null || activeSlice.cwd === null || result === null) return;
    void Haptics.selectionAsync();
    const targetLine = resolveOpenTargetLine(result);
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(resolvedRelativePath),
      line: String(targetLine),
      cwd: activeSlice.cwd,
    });
  };

  const renderPreviewBody = () => {
    if (activeSlice === null) return null;

    if (!canReadFiles) {
      return (
        <View className="px-2.5 py-2">
          <Text className="text-xs text-foreground-muted">
            {gt("Connect with file access to preview current disk contents.")}
          </Text>
        </View>
      );
    }

    if (activeSlice.cwd === null) {
      return (
        <View className="px-2.5 py-2">
          <Text className="text-xs text-foreground-muted">
            {gt("Source worktree or file is no longer available on disk.")}
          </Text>
        </View>
      );
    }

    if (isLoading && result === null) {
      return (
        <View className="px-2.5 py-2">
          <Text className="text-xs text-foreground-muted">{gt("Loading preview...")}</Text>
        </View>
      );
    }

    if (sliceQuery.error !== null && result === null) {
      return (
        <View className="px-2.5 py-2">
          <Text className="text-xs text-foreground-muted">{sliceQuery.error}</Text>
        </View>
      );
    }

    if (result === null) {
      return (
        <View className="px-2.5 py-2">
          <Text className="text-xs text-foreground-muted">
            {gt("Could not load file preview.")}
          </Text>
        </View>
      );
    }

    switch (result.status) {
      case "missing_root":
      case "missing_file":
        return (
          <View className="px-2.5 py-2">
            <Text className="text-xs text-foreground-muted">
              {gt("Source worktree or file is no longer available on disk.")}
            </Text>
          </View>
        );
      case "binary_file":
        return (
          <View className="px-2.5 py-2">
            <Text className="text-xs text-foreground-muted">
              {gt("Binary file: text preview unavailable.")}
            </Text>
          </View>
        );
      case "too_large":
        return (
          <View className="px-2.5 py-2">
            <Text className="text-xs text-foreground-muted">
              {gt("File exceeds the inline preview size limit.")}
            </Text>
          </View>
        );
      case "symbol_not_found":
        return (
          <View className="px-2.5 py-2">
            <Text className="text-xs text-foreground-muted">
              {gt('Symbol "{symbol}" was not found in the current file.', {
                symbol: activeSlice.symbol ?? result.resolvedSymbolName ?? "",
              })}
            </Text>
          </View>
        );
      case "past_eof":
        return (
          <View className="px-2.5 py-2">
            <Text className="text-xs text-foreground-muted">
              {gt("Requested lines are past the end of the current file ({total} lines).", {
                total: result.totalLines,
              })}
            </Text>
          </View>
        );
      case "ok":
        if (result.totalLines === 0) {
          return (
            <View className="px-2.5 py-2">
              <Text className="text-xs text-foreground-muted">{gt("File is empty.")}</Text>
            </View>
          );
        }
        if (result.endLine < result.startLine || result.endLine === 0) {
          return null;
        }
        return <SliceCodeBody result={result} />;
    }
  };

  const clampedLine =
    result !== null && result.clampedToEof
      ? result.endLine > 0
        ? result.endLine
        : result.totalLines
      : null;

  return (
    <View className="ml-7 pb-1 pt-0.5">
      <View className="flex-row flex-wrap items-center gap-1.5">
        {visibleSlices.map((slice) => {
          const isSelected = activeSlice?.key === slice.key;
          return (
            <Pressable
              key={slice.key}
              accessibilityRole="button"
              accessibilityLabel={gt("Preview {target}", { target: slice.chipLabel })}
              accessibilityState={{ expanded: isSelected, busy: isSelected && isLoading }}
              hitSlop={6}
              onPress={(event) => handleToggleSlice(slice, event)}
              onLongPress={() => handleCopyPath(slice)}
              className={cn(
                "min-h-7 max-w-full flex-row items-center rounded-md border px-2 py-1",
                isSelected
                  ? "border-primary/40 bg-subtle-strong"
                  : "border-border bg-subtle active:bg-subtle-strong",
              )}
            >
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                className={cn(
                  "min-w-0 shrink font-mono text-2xs",
                  isSelected ? "font-ec-medium text-foreground" : "text-foreground-muted",
                )}
                style={{ writingDirection: "ltr" }}
              >
                {slice.displayPath}
              </Text>
              {slice.chipSuffix.length > 0 ? (
                <Text
                  numberOfLines={1}
                  className={cn(
                    "shrink-0 font-mono text-2xs",
                    isSelected ? "font-ec-medium text-foreground" : "text-foreground-subtle",
                  )}
                  style={{ writingDirection: "ltr" }}
                >
                  {slice.chipSuffix}
                </Text>
              ) : null}
            </Pressable>
          );
        })}

        {hiddenCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Show {count} more slices", { count: hiddenCount })}
            hitSlop={6}
            onPress={(event) => {
              stopPressPropagation(event);
              void Haptics.selectionAsync();
              setShowAllChips(true);
            }}
            className="min-h-7 items-center justify-center rounded-md border border-border bg-subtle px-2 py-1 active:bg-subtle-strong"
          >
            <Text className="font-ec-medium text-2xs text-foreground-muted">
              {gt("+{count} more", { count: hiddenCount })}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {activeSlice !== null ? (
        <View
          className="mt-1.5 overflow-hidden rounded-lg border border-border bg-subtle"
          style={{ direction: "ltr" }}
        >
          <View className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5">
            <View className="min-w-0 flex-1 gap-1">
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                className="font-mono text-2xs font-ec-medium text-foreground"
                style={{ writingDirection: "ltr" }}
              >
                {headerLocation}
              </Text>
              {result !== null && (result.exists || clampedLine !== null) ? (
                <View className="flex-row flex-wrap items-center gap-1.5">
                  {result.exists ? (
                    <View
                      className={cn(
                        "rounded px-1.5 py-0.5",
                        result.modifiedSinceRead ? "bg-warning" : "bg-grouped-card",
                      )}
                    >
                      <Text
                        className={cn(
                          "text-3xs font-ec-medium",
                          result.modifiedSinceRead
                            ? "text-warning-foreground"
                            : "text-foreground-muted",
                        )}
                      >
                        {result.modifiedSinceRead
                          ? gt("Modified since read")
                          : gt("Current file on disk")}
                      </Text>
                    </View>
                  ) : null}
                  {clampedLine !== null ? (
                    <Text className="text-3xs text-foreground-subtle">
                      {gt("Clamped to line {line}", { line: clampedLine })}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>

            <View className="shrink-0 flex-row items-center gap-1.5">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isCopied ? gt("Copied") : gt("Copy file slice")}
                disabled={!canCopyContents}
                hitSlop={6}
                onPress={handleCopySlice}
                className={cn(
                  "min-h-7 flex-row items-center gap-1 rounded-md border border-border bg-card px-2 py-1 active:opacity-70",
                  !canCopyContents && "opacity-40",
                )}
              >
                <SymbolView
                  name={
                    isCopied
                      ? { ios: "checkmark", android: "check" }
                      : { ios: "doc.on.doc", android: "content_copy" }
                  }
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                />
                <Text className="font-ec-medium text-2xs text-foreground-muted">
                  {isCopied ? gt("Copied") : gt("Copy")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Open {path}", { path: resolvedRelativePath })}
                disabled={!canOpenFile}
                hitSlop={6}
                onPress={handleOpenFile}
                className={cn(
                  "min-h-7 flex-row items-center gap-1 rounded-md border border-border bg-card px-2 py-1 active:opacity-70",
                  !canOpenFile && "opacity-40",
                )}
              >
                <SymbolView
                  name="doc.text"
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                />
                <Text className="font-ec-medium text-2xs text-foreground-muted">
                  {gt("Open file")}
                </Text>
              </Pressable>
            </View>
          </View>

          {renderPreviewBody()}
        </View>
      ) : null}
    </View>
  );
}
