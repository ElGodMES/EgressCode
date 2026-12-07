import {
  classifyToolArgValue,
  tokenizeDiffCodeLine,
  type ParsedToolDiff,
  type ToolDiffHeader,
  type ToolDiffHeaderFlag,
  type ToolDiffLine,
} from "@egresscode/client-runtime/work-log/tool-diff";
import { isJavaScriptReplTool } from "@egresscode/shared/toolActivity";
import { T } from "gt-react";
import { Fragment, type ReactNode } from "react";
import { cn } from "../../lib/utils";

const wrap = "[overflow-wrap:anywhere]";
const number = "font-medium tabular-nums text-success-foreground";
const added = "text-diff-addition-foreground";
const removed = "text-diff-deletion-foreground";
const ref = "rounded bg-muted/60 px-1.5 py-px text-foreground/90";
const label = "font-mono text-muted-foreground select-none";
const argStyles = {
  number,
  boolean: "inline-block rounded bg-guest/10 px-1 py-px font-medium text-guest-foreground",
  sha: "inline-block max-w-full rounded bg-muted/70 px-1.5 py-px text-foreground/95",
  ref: cn("inline-block max-w-full", ref),
  path: "text-foreground/90",
  null: "italic text-muted-foreground/75",
  text: "text-foreground/90",
  "json-block": "text-foreground/90",
};

export function ToolCallArgs(props: {
  readonly args: ReadonlyArray<readonly [string, string]>;
  readonly toolName?: string | null | undefined;
  readonly renderCodeBlock: (value: string, language: "html" | "typescript" | "json") => ReactNode;
}) {
  if (props.args.length === 0) return null;
  return (
    <dl
      className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] items-baseline gap-x-2.5 gap-y-1 rounded-md border border-border/50 bg-muted/20 px-2.5 py-1.5"
      data-tool-call-args
    >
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
          <Fragment key={key}>
            <dt className={cn(label, wrap, language && "col-span-2")}>{key}</dt>
            <dd className={cn("min-w-0", language && "col-span-2")}>
              {language ? (
                props.renderCodeBlock(value, language)
              ) : arg.kind === "path-list" ? (
                <div className="flex flex-wrap gap-1 font-mono" data-tool-arg-kind={arg.kind}>
                  {Array.from(new Set(arg.items), (item) => (
                    <span key={item} className={cn("inline-block max-w-full", ref, wrap)}>
                      {item}
                    </span>
                  ))}
                </div>
              ) : (
                <span
                  className={cn("font-mono", wrap, argStyles[arg.kind])}
                  data-tool-arg-kind={arg.kind}
                >
                  {arg.text}
                </span>
              )}
            </dd>
          </Fragment>
        );
      })}
    </dl>
  );
}

export function ToolHeaderFlags(props: { readonly flags: ReadonlyArray<ToolDiffHeaderFlag> }) {
  return Array.from(
    new Map(props.flags.map((flag) => [JSON.stringify([flag.key, flag.value]), flag])),
    ([key, flag]) => (
      <span
        key={key}
        className={cn(
          "min-w-0 text-muted-foreground",
          flag.key === null &&
            (flag.kind === "warning"
              ? "rounded bg-warning/15 px-1.5 py-px text-warning-foreground"
              : "rounded bg-muted/70 px-1.5 py-px"),
        )}
      >
        {flag.key === null ? (
          flag.value
        ) : (
          <>
            {flag.key}=
            <span
              className={flag.kind === "number" ? number : flag.kind === "ref" ? ref : undefined}
            >
              {flag.value}
            </span>
          </>
        )}
      </span>
    ),
  );
}

function DiffHeader({ header }: { readonly header: ToolDiffHeader }) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/50 bg-muted/35 px-2.5 py-1.5",
        wrap,
      )}
      data-tool-diff-header
    >
      {header.kind === "ec-diff" ? (
        <>
          {header.earlierOutputTruncated ? (
            <span className="rounded bg-warning/15 px-1.5 py-px text-warning-foreground">
              <T>Earlier output not shown</T>
            </span>
          ) : header.rangeLabel ? (
            <span className="font-medium tabular-nums text-foreground/90">{header.rangeLabel}</span>
          ) : header.emptyLabel ? (
            <span className="text-muted-foreground">{header.emptyLabel}</span>
          ) : null}
          <ToolHeaderFlags flags={header.flags} />
        </>
      ) : (
        <>
          <span className="min-w-0 font-medium text-foreground/90">{header.path}</span>
          <span className="text-muted-foreground">{header.summaryLabel}</span>
          <span className="tabular-nums text-muted-foreground">{header.rangeLabel}</span>
          <span className={cn("tabular-nums", added)}>+{header.additions}</span>
          <span className={cn("tabular-nums", removed)}>-{header.deletions}</span>
          {header.unchanged ? <span className="text-muted-foreground">unchanged</span> : null}
        </>
      )}
    </div>
  );
}

const changedTokens = {
  keyword: "text-guest-foreground",
  type: "text-info-foreground",
  string: "text-warning-foreground",
  number,
  comment: "italic text-muted-foreground",
};
const contextTokens = {
  keyword: "text-guest-foreground/70",
  type: "text-info-foreground/70",
  string: "text-warning-foreground/70",
  number: "tabular-nums text-success-foreground/70",
  comment: "italic text-muted-foreground/70",
  punctuation: "text-muted-foreground/70",
};

function DiffLine({ line }: { readonly line: ToolDiffLine }) {
  const attrs = { "data-diff-line-kind": line.kind };
  switch (line.kind) {
    case "file-header":
      return (
        <div
          {...attrs}
          className={cn(
            "border-t border-border/50 bg-muted/30 px-2.5 py-1 font-medium text-foreground/90 first:border-t-0",
            wrap,
          )}
        >
          {line.text}
        </div>
      );
    case "file-meta":
      return (
        <div {...attrs} className={cn("px-2.5 py-0.5 text-muted-foreground/85", wrap)}>
          {line.text}
        </div>
      );
    case "meta-note":
      return (
        <div {...attrs} className={cn("px-2.5 py-0.5 italic text-muted-foreground/80", wrap)}>
          {line.text}
        </div>
      );
    case "hunk-header":
      return (
        <div
          {...attrs}
          className={cn("border-y border-border/35 bg-info/8 px-2.5 py-0.5 dark:bg-info/12", wrap)}
        >
          <span className="font-medium tabular-nums text-info-foreground">{line.range}</span>
          {line.context ? <span className="text-muted-foreground"> {line.context}</span> : null}
        </div>
      );
    case "addition":
    case "deletion":
    case "context": {
      const tone =
        line.kind === "addition"
          ? added
          : line.kind === "deletion"
            ? removed
            : "text-muted-foreground";
      const tint =
        line.kind === "addition"
          ? "bg-diff-addition/10 dark:bg-diff-addition/14"
          : line.kind === "deletion"
            ? "bg-diff-deletion/10 dark:bg-diff-deletion/14"
            : undefined;
      return (
        <div
          {...attrs}
          className={cn("grid grid-cols-[1.25rem_minmax(0,1fr)] items-baseline px-1.5 py-px", tint)}
        >
          <span
            className={cn(
              "text-center select-none",
              line.kind === "context" ? "text-muted-foreground/45" : cn("font-semibold", tone),
            )}
          >
            {line.marker}
          </span>
          <span className={cn("min-w-0 whitespace-pre-wrap", wrap, tone)}>
            {line.content === ""
              ? "\u00A0"
              : tokenizeDiffCodeLine(line.content).map((token) => {
                  if (token.kind === "plain")
                    return <Fragment key={token.offset}>{token.text}</Fragment>;
                  const color =
                    line.kind === "context"
                      ? contextTokens[token.kind]
                      : token.kind !== "punctuation"
                        ? changedTokens[token.kind]
                        : line.kind === "addition"
                          ? "text-diff-addition-foreground/75"
                          : "text-diff-deletion-foreground/75";
                  return (
                    <span key={token.offset} data-diff-token={token.kind} className={color}>
                      {token.text}
                    </span>
                  );
                })}
          </span>
        </div>
      );
    }
    case "stat-file":
      return (
        <div {...attrs} className="flex flex-wrap items-baseline gap-x-1.5 px-2.5 py-0.5">
          <span className={cn("min-w-0 text-foreground/90", wrap)}>{line.path}</span>
          {line.count !== undefined ? (
            <span className="tabular-nums text-foreground/80">{line.count}</span>
          ) : null}
          {line.plusPart ? (
            <span className={cn("tabular-nums", added)}>{line.plusPart}</span>
          ) : null}
          {line.minusPart ? (
            <span className={cn("tabular-nums", removed)}>{line.minusPart}</span>
          ) : null}
          {line.detail ? (
            <span className={cn("min-w-0 text-muted-foreground", wrap)}>{line.detail}</span>
          ) : null}
        </div>
      );
    case "stat-summary":
      return (
        <div
          {...attrs}
          className="border-t border-border/45 bg-muted/20 px-2.5 py-1 text-muted-foreground"
        >
          {line.filesText}
          {line.insertionsText ? (
            <>
              , <span className={cn("tabular-nums", added)}>{line.insertionsText}</span>
            </>
          ) : null}
          {line.deletionsText ? (
            <>
              , <span className={cn("tabular-nums", removed)}>{line.deletionsText}</span>
            </>
          ) : null}
        </div>
      );
  }
}

export function ToolDiffOutput({ diff }: { readonly diff: ParsedToolDiff }) {
  return (
    <div
      className="max-h-80 overflow-x-hidden overflow-y-auto rounded-md border border-border/60 bg-code/75 font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text"
      data-tool-diff-output
    >
      {diff.header ? <DiffHeader header={diff.header} /> : null}
      {diff.lines.map((line) => (
        <DiffLine key={line.id} line={line} />
      ))}
    </div>
  );
}
