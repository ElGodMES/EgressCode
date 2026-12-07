import {
  classifyToolArgValue,
  tokenizeDiffCodeLine,
  type ParsedToolDiff,
  type ToolDiffHeader,
  type ToolDiffHeaderFlag,
  type ToolDiffLine,
} from "@egresscode/client-runtime/work-log/tool-diff";
import { isJavaScriptReplTool } from "@egresscode/shared/toolActivity";
import { T } from "gt-react-native";
import { Fragment, type ReactNode } from "react";
import { Text as RNText, View, type TextStyle } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";

const mono = "font-mono text-2xs leading-normal";
const muted = "text-foreground-muted";
const added = "text-adaptive-emerald-700-300";
const removed = "text-adaptive-rose-700-300";
const numeric = "text-adaptive-sky-700-300";
const pill = "rounded bg-adaptive-neutral-500-a10-a16 px-1.5 py-px";
const tabular: TextStyle = { fontVariant: ["tabular-nums"] };
const argStyles = {
  number: numeric,
  boolean: "text-adaptive-violet-700-300",
  sha: pill + " text-foreground",
  ref: pill + " text-foreground",
  path: "text-foreground",
  text: "text-foreground",
  null: muted + " italic",
  "json-block": "text-foreground",
};

export function ToolCallArgsView(props: {
  readonly args: ReadonlyArray<readonly [string, string]>;
  readonly toolName?: string | null | undefined;
  readonly renderCodeBlock: (value: string, language: "html" | "typescript" | "json") => ReactNode;
}) {
  if (props.args.length === 0) return null;
  return (
    <View className="gap-1 rounded-md border border-border-subtle bg-subtle px-2 py-1.5">
      {props.args.map(([key, value]) => {
        const arg = classifyToolArgValue(key, value);
        const language =
          key === "html"
            ? "html"
            : key === "code" && isJavaScriptReplTool(props.toolName)
              ? "typescript"
              : arg.kind === "json-block"
                ? "json"
                : null;
        return (
          <View key={key} className={language ? "gap-0.5" : "flex-row items-start gap-2"}>
            <Text className={mono + " " + muted + (language ? "" : " max-w-[40%]")}>{key}</Text>
            {language ? (
              props.renderCodeBlock(value, language)
            ) : (
              <View className="min-w-0 flex-1 flex-row flex-wrap gap-1">
                {arg.kind === "path-list" ? (
                  Array.from(new Set(arg.items), (path) => (
                    <Text
                      key={path}
                      selectable
                      className={mono + " " + pill + " max-w-full text-foreground"}
                    >
                      {path}
                    </Text>
                  ))
                ) : (
                  <Text
                    selectable
                    className={mono + " max-w-full " + argStyles[arg.kind]}
                    style={arg.kind === "number" ? tabular : undefined}
                  >
                    {arg.text}
                  </Text>
                )}
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}

export function ToolHeaderFlagsView(props: { readonly flags: ReadonlyArray<ToolDiffHeaderFlag> }) {
  return Array.from(
    new Map(props.flags.map((flag) => [JSON.stringify([flag.key, flag.value]), flag])),
    ([key, flag]) => (
      <Text
        key={key}
        selectable
        className={
          mono +
          " max-w-full " +
          muted +
          (flag.key === null
            ? flag.kind === "warning"
              ? " rounded bg-adaptive-amber-500-a10-400-a10 px-1.5 py-px text-warning-foreground"
              : " " + pill
            : "")
        }
      >
        {flag.key === null ? (
          flag.value
        ) : (
          <>
            {flag.key}=
            <RNText
              className={
                flag.kind === "number" ? numeric : flag.kind === "ref" ? "text-foreground" : muted
              }
              style={flag.kind === "number" ? tabular : undefined}
            >
              {flag.value}
            </RNText>
          </>
        )}
      </Text>
    ),
  );
}

function DiffHeader({ header }: { readonly header: ToolDiffHeader }) {
  const ecDiffLabel = header.kind === "ec-diff" ? (header.rangeLabel ?? header.emptyLabel) : null;
  return (
    <View className="flex-row flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-border-subtle px-2 py-1.5">
      {header.kind === "ec-diff" ? (
        <>
          {header.earlierOutputTruncated ? (
            <Text
              className={
                mono +
                " rounded bg-adaptive-amber-500-a10-400-a10 px-1.5 py-px text-warning-foreground"
              }
            >
              <T>Earlier output not shown</T>
            </Text>
          ) : ecDiffLabel ? (
            <Text
              className={mono + (header.rangeLabel ? " font-medium text-foreground" : " " + muted)}
              style={tabular}
            >
              {ecDiffLabel}
            </Text>
          ) : null}
          <ToolHeaderFlagsView flags={header.flags} />
        </>
      ) : (
        <>
          <Text selectable className={mono + " max-w-full font-medium text-foreground"}>
            {header.path}
          </Text>
          <Text className={mono + " " + muted}>{header.summaryLabel}</Text>
          <Text className={mono + " " + muted} style={tabular}>
            {header.rangeLabel}
          </Text>
          <Text className={mono + " " + added} style={tabular}>
            +{header.additions}
          </Text>
          <Text className={mono + " " + removed} style={tabular}>
            -{header.deletions}
          </Text>
          {header.unchanged ? <Text className={mono + " " + muted}>unchanged</Text> : null}
        </>
      )}
    </View>
  );
}

const tokenStyles = {
  keyword: "text-adaptive-violet-700-300",
  type: numeric,
  string: "text-adaptive-amber-700-300",
  number: "text-adaptive-indigo-700-300",
  comment: "italic " + muted,
  punctuation: "text-foreground-secondary",
};

function DiffLine({ line }: { readonly line: ToolDiffLine }) {
  switch (line.kind) {
    case "addition":
    case "deletion":
    case "context": {
      const color = line.kind === "addition" ? added : line.kind === "deletion" ? removed : muted;
      const tint =
        line.kind === "addition"
          ? "bg-adaptive-emerald-500-a12-a16"
          : line.kind === "deletion"
            ? "bg-adaptive-rose-500-a12-a16"
            : "";
      return (
        <View className={"flex-row items-baseline px-1 py-px " + tint}>
          <Text className={mono + " w-5 text-center font-semibold " + color}>{line.marker}</Text>
          <Text selectable className={mono + " min-w-0 flex-1 " + color}>
            {line.content === ""
              ? "\u00A0"
              : tokenizeDiffCodeLine(line.content).map((token) =>
                  token.kind === "plain" ? (
                    <Fragment key={token.offset}>{token.text}</Fragment>
                  ) : (
                    <RNText
                      key={token.offset}
                      className={tokenStyles[token.kind]}
                      style={token.kind === "number" ? tabular : undefined}
                    >
                      {token.text}
                    </RNText>
                  ),
                )}
          </Text>
        </View>
      );
    }
    case "file-header":
      return (
        <Text
          selectable
          className={mono + " border-t border-border-subtle px-2 py-1 font-medium text-foreground"}
        >
          {line.text}
        </Text>
      );
    case "file-meta":
    case "meta-note":
      return (
        <Text
          selectable
          className={mono + " px-2 py-0.5 " + muted + (line.kind === "meta-note" ? " italic" : "")}
        >
          {line.text}
        </Text>
      );
    case "hunk-header":
      return (
        <Text
          selectable
          className={mono + " bg-adaptive-sky-500-a10-400-a10 px-2 py-0.5 font-medium " + numeric}
          style={tabular}
        >
          {line.range}
          {line.context ? <RNText className={muted}> {line.context}</RNText> : null}
        </Text>
      );
    case "stat-file":
      return (
        <View className="flex-row flex-wrap items-baseline gap-x-1.5 px-2 py-0.5">
          <Text selectable className={mono + " max-w-full text-foreground"}>
            {line.path}
          </Text>
          {line.count !== undefined ? (
            <Text className={mono + " text-foreground-secondary"} style={tabular}>
              {line.count}
            </Text>
          ) : null}
          {line.plusPart ? (
            <Text className={mono + " " + added} style={tabular}>
              {line.plusPart}
            </Text>
          ) : null}
          {line.minusPart ? (
            <Text className={mono + " " + removed} style={tabular}>
              {line.minusPart}
            </Text>
          ) : null}
          {line.detail ? (
            <Text className={mono + " max-w-full " + muted}>{line.detail}</Text>
          ) : null}
        </View>
      );
    case "stat-summary":
      return (
        <Text selectable className={mono + " border-t border-border-subtle px-2 py-1 " + muted}>
          {line.filesText}
          {line.insertionsText ? (
            <RNText className={added} style={tabular}>
              , {line.insertionsText}
            </RNText>
          ) : null}
          {line.deletionsText ? (
            <RNText className={removed} style={tabular}>
              , {line.deletionsText}
            </RNText>
          ) : null}
        </Text>
      );
  }
}

export function ToolDiffOutputView({ diff }: { readonly diff: ParsedToolDiff }) {
  return (
    <View className="overflow-hidden rounded-md border border-border-subtle bg-subtle">
      {diff.header ? <DiffHeader header={diff.header} /> : null}
      {diff.lines.map((line) => (
        <DiffLine key={line.id} line={line} />
      ))}
    </View>
  );
}
