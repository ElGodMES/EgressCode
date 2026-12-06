import { tokenizeDiffCodeLine } from "@egresscode/client-runtime/work-log/tool-diff";
import type {
  ParsedToolWorkspace,
  ToolWorkspaceHeader,
  ToolWorkspaceRow,
} from "@egresscode/client-runtime/work-log/tool-workspace";
import { workspaceRelativeFilePath } from "@egresscode/shared/path";
import { Fragment, type ReactNode } from "react";
import { Text as RNText, View, type TextStyle } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { ToolHeaderFlagsView } from "./tool-diff-output";

const mono = "font-mono text-2xs leading-normal";
const muted = "text-foreground-muted";
const numeric = "text-adaptive-sky-700-300";
const tabular: TextStyle = { fontVariant: ["tabular-nums"] };
const MAX_TREE_INDENT = 8;
const tokenStyles = {
  keyword: "text-adaptive-violet-700-300",
  type: numeric,
  string: "text-adaptive-amber-700-300",
  number: "text-adaptive-indigo-700-300",
  comment: "italic " + muted,
  punctuation: "text-foreground-secondary",
};

function CodeText({ text }: { readonly text: string }) {
  if (text === "") return " ";
  return tokenizeDiffCodeLine(text).map((token) =>
    token.kind === "plain" ? (
      <Fragment key={token.offset}>{token.text}</Fragment>
    ) : (
      <RNText key={token.offset} className={tokenStyles[token.kind]}>
        {token.text}
      </RNText>
    ),
  );
}

function Header({ header }: { readonly header: ToolWorkspaceHeader }) {
  return (
    <View className="flex-row flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-border-subtle px-2 py-1.5">
      <Text
        selectable
        className={mono + " max-w-full font-medium text-foreground"}
        style={header.labelKind === "count" ? tabular : undefined}
      >
        {header.label}
      </Text>
      <ToolHeaderFlagsView flags={header.flags} />
    </View>
  );
}

function LineRow(props: {
  readonly gutter: string;
  readonly tone: string;
  readonly tint?: string;
  readonly children: ReactNode;
}) {
  return (
    <View className={"flex-row items-baseline gap-2 px-2 py-px " + (props.tint ?? "")}>
      <Text className={mono + " text-right " + muted} style={tabular}>
        {props.gutter}
      </Text>
      <Text selectable className={mono + " min-w-0 flex-1 " + props.tone}>
        {props.children}
      </Text>
    </View>
  );
}

/** Matches web: protocol-relative URLs open over https, and only http(s) URLs become links. */
export function webLinkHref(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.startsWith("//") ? `https:${url}` : url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function displayPath(path: string, workspaceRoot: string | null | undefined): string {
  const relative = workspaceRelativeFilePath(path, workspaceRoot);
  return relative && relative !== "." ? relative : path;
}

function Row({
  row,
  first,
  workspaceRoot,
}: {
  readonly row: ToolWorkspaceRow;
  readonly first: boolean;
  readonly workspaceRoot?: string | null | undefined;
}) {
  const divider = first ? "" : " border-t border-border-subtle";
  switch (row.kind) {
    case "file":
      return (
        <Text selectable className={mono + divider + " px-2 py-1 font-medium text-foreground"}>
          {row.path}
          {row.detail ? <RNText className={muted}> {row.detail}</RNText> : null}
        </Text>
      );
    case "scope":
      return (
        <Text selectable className={mono + " px-2 py-0.5 " + numeric}>
          {row.text}
        </Text>
      );
    case "hit":
      return (
        <LineRow
          gutter={row.column === undefined ? String(row.line) : `${row.line}:${row.column}`}
          tone="text-foreground"
          tint="bg-adaptive-amber-500-a10-400-a10"
        >
          <CodeText text={row.text} />
        </LineRow>
      );
    case "context":
      return (
        <LineRow gutter={String(row.line)} tone={muted}>
          {row.text || " "}
        </LineRow>
      );
    case "symbol":
      return (
        <LineRow gutter={String(row.line)} tone="text-foreground">
          <RNText className={muted}>{row.symbolKind} </RNText>
          <CodeText text={row.text} />
        </LineRow>
      );
    case "tree":
      return (
        <Text
          selectable
          className={
            mono +
            " py-px pr-2 " +
            (row.directory ? "font-medium text-foreground" : "text-foreground-secondary")
          }
          style={{ paddingLeft: 8 + Math.min(row.depth, MAX_TREE_INDENT) * 12 }}
        >
          {row.name}
          {row.directory ? <RNText className={muted}>/</RNText> : null}
          {row.size ? (
            <RNText className={muted} style={tabular}>
              {" "}
              {row.size}
            </RNText>
          ) : null}
        </Text>
      );
    case "section":
      return (
        <Text
          selectable
          className={mono + " border-y border-border-subtle px-2 py-1 font-medium " + muted}
        >
          {row.text}
        </Text>
      );
    case "diagnostic":
      return (
        <Text selectable className={mono + " px-2 py-0.5 text-foreground"}>
          {row.path}
          <RNText className={muted} style={tabular}>
            :{row.line}:{row.column}{" "}
          </RNText>
          <RNText
            className={
              row.severity === "error"
                ? "text-danger-foreground"
                : row.severity === "warning"
                  ? "text-warning-foreground"
                  : muted
            }
          >
            {row.code ? `${row.code}/${row.severity}` : row.severity}
          </RNText>{" "}
          {row.message}
        </Text>
      );
    case "root":
      return (
        <Text
          selectable
          className={mono + " px-2 py-px " + (row.selected ? "font-medium text-foreground" : muted)}
        >
          {row.selected ? "* " : "- "}
          {row.label}
          <RNText className={muted}> {row.path}</RNText>
        </Text>
      );
    case "recent":
      return (
        <Text selectable className={mono + " px-2 py-px text-foreground"}>
          <RNText className={muted} style={tabular}>
            {row.timestamp}
          </RNText>
          {"  "}
          {row.path}
        </Text>
      );
    case "result":
      return (
        <View className="px-2 py-0.5">
          <Text selectable className={mono + " text-foreground"}>
            {displayPath(row.path, workspaceRoot)}
            {row.location ? (
              <RNText className={muted} style={tabular}>
                :{row.location}
              </RNText>
            ) : null}
          </Text>
          {row.preview ? (
            <Text selectable className={mono + " " + muted}>
              {row.preview}
            </Text>
          ) : null}
        </View>
      );
    case "link": {
      const text = row.title ?? row.url;
      const href = webLinkHref(row.url);
      return (
        <View className={"gap-0.5 px-2 py-1" + divider}>
          {text === undefined ? null : href ? (
            <Text
              accessibilityRole="link"
              onPress={() => void tryOpenExternalUrl(href, "web-search")}
              className={mono + " font-medium text-foreground underline"}
            >
              {text}
            </Text>
          ) : (
            <Text selectable className={mono + " font-medium text-foreground"}>
              {text}
            </Text>
          )}
          {row.title && row.url ? (
            <Text selectable className={mono + " " + muted}>
              {row.url}
            </Text>
          ) : null}
          {row.snippet ? (
            <Text selectable className={"text-2xs leading-normal " + muted}>
              {row.snippet}
            </Text>
          ) : null}
        </View>
      );
    }
    case "note":
      return (
        <Text
          selectable
          className={
            mono +
            " px-2 py-0.5 italic " +
            (row.tone === "warning" ? "text-warning-foreground" : muted)
          }
        >
          {row.text}
        </Text>
      );
  }
}

export function ToolWorkspaceOutputView({
  card,
  workspaceRoot,
}: {
  readonly card: ParsedToolWorkspace;
  readonly workspaceRoot?: string | null | undefined;
}) {
  return (
    <View className="overflow-hidden rounded-md border border-border-subtle bg-subtle">
      {card.header ? <Header header={card.header} /> : null}
      {card.rows.map((row, index) => (
        <Row key={row.id} row={row} first={index === 0} workspaceRoot={workspaceRoot} />
      ))}
    </View>
  );
}
