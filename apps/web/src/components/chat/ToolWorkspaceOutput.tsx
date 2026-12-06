import { tokenizeDiffCodeLine } from "@egresscode/client-runtime/work-log/tool-diff";
import type {
  ParsedToolWorkspace,
  ToolWorkspaceHeader,
  ToolWorkspaceRow,
} from "@egresscode/client-runtime/work-log/tool-workspace";
import { useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { cn } from "../../lib/utils";
import { resolveExternalWebLinkHref } from "./externalLinkContextMenu";
import { ToolHeaderFlags } from "./ToolDiffOutput";

const wrap = "[overflow-wrap:anywhere]";
const gutter = "text-right tabular-nums text-muted-foreground/70 select-none";
const tokenColors = {
  keyword: "text-guest-foreground",
  type: "text-info-foreground",
  string: "text-warning-foreground",
  number: "tabular-nums text-success-foreground",
  comment: "italic text-muted-foreground",
  punctuation: "text-muted-foreground",
};
const MAX_TREE_INDENT = 8;

function CodeText({ text }: { readonly text: string }) {
  if (text === "") return " ";
  return tokenizeDiffCodeLine(text).map((token) =>
    token.kind === "plain" ? (
      <Fragment key={token.offset}>{token.text}</Fragment>
    ) : (
      <span key={token.offset} className={tokenColors[token.kind]}>
        {token.text}
      </span>
    ),
  );
}

function Header({ header }: { readonly header: ToolWorkspaceHeader }) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/50 bg-muted/35 px-2.5 py-1.5",
        wrap,
      )}
      data-tool-workspace-header
    >
      <span
        className={cn(
          "min-w-0 font-medium text-foreground/90",
          header.labelKind === "count" && "tabular-nums",
          header.labelKind === "query" && "whitespace-pre-wrap",
        )}
      >
        {header.label}
      </span>
      <ToolHeaderFlags flags={header.flags} />
    </div>
  );
}

function LineRow(props: {
  readonly gutter: string;
  readonly className?: string;
  readonly kind: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-tool-workspace-row={props.kind}
      className={cn("grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 px-2.5 py-px", props.className)}
    >
      <span className={gutter}>{props.gutter}</span>
      <span className={cn("min-w-0 whitespace-pre-wrap", wrap)}>{props.children}</span>
    </div>
  );
}

function WebLink(props: {
  readonly title?: string | undefined;
  readonly url?: string | undefined;
}) {
  const gt = useGT();
  const href = props.url ? resolveExternalWebLinkHref(props.url) : null;
  const text = props.title ?? props.url ?? gt("Search result");
  if (!href) return <span className={cn("font-medium text-foreground/90", wrap)}>{text}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "inline-flex max-w-full items-baseline gap-1 rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        wrap,
      )}
    >
      <span className="min-w-0">{text}</span>
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0 self-center" />
    </a>
  );
}

function Row(props: {
  readonly row: ToolWorkspaceRow;
  readonly first: boolean;
  readonly workspaceRoot?: string | undefined;
}) {
  const { row } = props;
  const divider = !props.first && "border-t";
  switch (row.kind) {
    case "file":
      return (
        <div
          data-tool-workspace-row={row.kind}
          className={cn(
            "flex flex-wrap items-baseline gap-x-2 border-border/50 bg-muted/30 px-2.5 py-1",
            divider,
            wrap,
          )}
        >
          <span className="min-w-0 font-medium text-foreground/90">{row.path}</span>
          {row.detail ? <span className="text-muted-foreground">{row.detail}</span> : null}
        </div>
      );
    case "scope":
      return (
        <div
          data-tool-workspace-row={row.kind}
          className={cn("px-2.5 py-0.5 text-info-foreground/85", wrap)}
        >
          {row.text}
        </div>
      );
    case "hit":
      return (
        <LineRow
          kind={row.kind}
          gutter={row.column === undefined ? String(row.line) : `${row.line}:${row.column}`}
          className="bg-warning/8 text-foreground dark:bg-warning/10"
        >
          <CodeText text={row.text} />
        </LineRow>
      );
    case "context":
      return (
        <LineRow kind={row.kind} gutter={String(row.line)} className="text-muted-foreground">
          {row.text || " "}
        </LineRow>
      );
    case "symbol":
      return (
        <LineRow kind={row.kind} gutter={String(row.line)} className="text-foreground/90">
          <span className="mr-1.5 rounded bg-muted/70 px-1 py-px text-muted-foreground">
            {row.symbolKind}
          </span>
          <CodeText text={row.text} />
        </LineRow>
      );
    case "tree":
      return (
        <div
          data-tool-workspace-row={row.kind}
          className={cn("flex flex-wrap items-baseline gap-x-1.5 py-px pr-2.5", wrap)}
          style={{ paddingLeft: `${0.625 + Math.min(row.depth, MAX_TREE_INDENT) * 0.75}rem` }}
        >
          <span
            className={cn(
              "min-w-0",
              row.directory ? "font-medium text-foreground/90" : "text-foreground/80",
            )}
          >
            {row.name}
            {row.directory ? <span className="text-muted-foreground">/</span> : null}
          </span>
          {row.size ? <span className="tabular-nums text-muted-foreground">{row.size}</span> : null}
        </div>
      );
    case "section":
      return (
        <div
          data-tool-workspace-row={row.kind}
          className={cn(
            "border-y border-border/50 bg-muted/35 px-2.5 py-1 font-medium text-muted-foreground",
            wrap,
          )}
        >
          {row.text}
        </div>
      );
    case "diagnostic":
      return (
        <div data-tool-workspace-row={row.kind} className={cn("px-2.5 py-0.5", wrap)}>
          <span className="text-foreground/90">{row.path}</span>
          <span className="tabular-nums text-muted-foreground">
            :{row.line}:{row.column}
          </span>{" "}
          <span
            className={cn(
              "rounded px-1 py-px",
              row.severity === "error"
                ? "bg-destructive/10 text-destructive"
                : row.severity === "warning"
                  ? "bg-warning/15 text-warning-foreground"
                  : "bg-muted/70 text-muted-foreground",
            )}
          >
            {row.code ? `${row.code}/${row.severity}` : row.severity}
          </span>{" "}
          <span className="text-foreground/85">{row.message}</span>
        </div>
      );
    case "root":
      return (
        <div
          data-tool-workspace-row={row.kind}
          className={cn("flex flex-wrap items-baseline gap-x-2 px-2.5 py-px", wrap)}
        >
          <span
            className={cn(
              "min-w-0",
              row.selected ? "font-medium text-foreground/90" : "text-foreground/75",
            )}
          >
            <span className="select-none text-muted-foreground">{row.selected ? "* " : "- "}</span>
            {row.label}
          </span>
          <span className="min-w-0 text-muted-foreground">{row.path}</span>
        </div>
      );
    case "recent":
      return (
        <div
          data-tool-workspace-row={row.kind}
          className={cn("flex flex-wrap items-baseline gap-x-2 px-2.5 py-px", wrap)}
        >
          <span className="tabular-nums text-muted-foreground">{row.timestamp}</span>
          <span className="min-w-0 text-foreground/90">{row.path}</span>
        </div>
      );
    case "result":
      return (
        <div data-tool-workspace-row={row.kind} className={cn("px-2.5 py-0.5", wrap)}>
          <span className="text-foreground/90">
            {formatWorkspaceRelativePath(row.path, props.workspaceRoot)}
          </span>
          {row.location ? (
            <span className="tabular-nums text-muted-foreground">:{row.location}</span>
          ) : null}
          {row.preview ? (
            <div className="whitespace-pre-wrap text-muted-foreground">{row.preview}</div>
          ) : null}
        </div>
      );
    case "link":
      return (
        <div
          data-tool-workspace-row={row.kind}
          className={cn("border-border/35 px-2.5 py-1", divider, wrap)}
        >
          <WebLink title={row.title} url={row.url} />
          {row.title && row.url ? <div className="text-muted-foreground/80">{row.url}</div> : null}
          {row.snippet ? (
            <div className="font-sans whitespace-pre-wrap text-muted-foreground">{row.snippet}</div>
          ) : null}
        </div>
      );
    case "note":
      return (
        <div
          data-tool-workspace-row={row.kind}
          className={cn(
            "px-2.5 py-0.5 italic",
            row.tone === "warning" ? "text-warning-foreground" : "text-muted-foreground/80",
            wrap,
          )}
        >
          {row.text}
        </div>
      );
  }
}

export function ToolWorkspaceOutput(props: {
  readonly card: ParsedToolWorkspace;
  readonly workspaceRoot?: string | undefined;
}) {
  return (
    <div
      className="max-h-80 overflow-x-hidden overflow-y-auto rounded-md border border-border/60 bg-code/75 font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text"
      data-tool-workspace-output={props.card.kind}
    >
      {props.card.header ? <Header header={props.card.header} /> : null}
      {props.card.rows.map((row, index) => (
        <Row key={row.id} row={row} first={index === 0} workspaceRoot={props.workspaceRoot} />
      ))}
    </div>
  );
}
