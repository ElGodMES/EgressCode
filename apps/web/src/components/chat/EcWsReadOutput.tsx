import { Suspense, use } from "react";
import type { EcWsReadResultBlock } from "@egresscode/client-runtime/work-log/ec-ws-read-slices";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { resolveDiffThemeName } from "../../lib/diffRendering";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { RenderErrorBoundary } from "../RenderErrorBoundary";

type HighlightedRows = ReturnType<
  Awaited<ReturnType<typeof getSyntaxHighlighterPromise>>["codeToTokens"]
>["tokens"];

function NumberedLines({
  block,
  tokens,
}: {
  readonly block: EcWsReadResultBlock;
  readonly tokens?: HighlightedRows | undefined;
}) {
  const gutterWidth = String(block.lines.at(-1)?.number ?? 1).length;
  return (
    <pre className="m-0 max-h-80 overflow-auto px-2 py-1">
      <code>
        {block.lines.map((line, index) => (
          <span key={line.number} className="block">
            <span
              aria-hidden
              className="mr-3 inline-block text-right text-muted-foreground tabular-nums select-none"
              style={{ width: `${gutterWidth}ch` }}
            >
              {line.number}
            </span>
            <span data-ws-read-source-line={line.number}>
              {tokens?.[index]?.length
                ? tokens[index].map((token) => (
                    <span key={token.offset} style={{ color: token.color }}>
                      {token.content}
                    </span>
                  ))
                : line.text}
            </span>
            {"\n"}
          </span>
        ))}
      </code>
    </pre>
  );
}

function HighlightedLines({ block }: { readonly block: EcWsReadResultBlock }) {
  const appearance = useRenderedAppearance();
  const language = block.language ?? "text";
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const code = block.lines.map((line) => line.text).join("\n");
  let tokens: HighlightedRows | undefined;
  try {
    tokens = highlighter.codeToTokens(code, {
      lang: language,
      theme: resolveDiffThemeName(appearance),
    }).tokens;
  } catch {
    // The server can record a language that the browser highlighter does not support.
  }
  return <NumberedLines block={block} tokens={tokens} />;
}

function isSourceBlock(block: EcWsReadResultBlock | undefined): boolean {
  return block?.kind === "source" || block?.kind === "empty";
}

export function EcWsReadOutput({
  blocks,
  sliceIndex,
}: {
  readonly blocks: readonly EcWsReadResultBlock[];
  readonly sliceIndex?: number | undefined;
}) {
  const selected = sliceIndex === undefined ? undefined : blocks[sliceIndex];
  return (
    <div className="space-y-2" data-ws-read-output>
      {blocks.map((block) => {
        if (block.kind !== "source" && block.kind !== "empty") {
          return (
            <pre key={block.slice.key} className="max-h-80 overflow-auto whitespace-pre-wrap">
              {block.rawText}
            </pre>
          );
        }
        const showLines = !isSourceBlock(selected) || block === selected;
        if (!showLines && !block.note) return null;
        const { displayPath, startLine, endLine } = block.slice;
        const range = `L${startLine ?? 1}-${endLine ?? 0}/${block.totalLines}`;
        const location = block.symbolAnnotation
          ? `${displayPath} ${block.symbolAnnotation}`
          : displayPath;
        const fallback = <NumberedLines block={block} />;
        return (
          <div key={block.slice.key} className="overflow-hidden rounded-md border border-border/45">
            <div className="bg-muted/20 px-2 py-1 text-muted-foreground">
              {`${location} ${range} (${block.language}, ${block.bytes}B)`}
            </div>
            {block.note ? <pre className="whitespace-pre-wrap px-2">{block.note}</pre> : null}
            {showLines && block.lines.length > 0 ? (
              <RenderErrorBoundary fallback={fallback} resetKeys={[block.language]}>
                <Suspense fallback={fallback}>
                  <HighlightedLines block={block} />
                </Suspense>
              </RenderErrorBoundary>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
