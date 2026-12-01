import {
  deriveScratchpadEpistemicBadge,
  filterScratchpadEntries,
  normalizeScratchpadEntries,
  summarizeScratchpadEpistemics,
  type EpistemicBadgeTone,
  type ExtractedVisualSnapshot,
  type ParsedScratchpadDisplayEntry,
  type ScratchpadEntryFilter,
} from "@egresscode/client-runtime/mission-control";
import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import type {
  AssetResource,
  EnvironmentId,
  OrchestrationV2ThreadScratchpad,
  ProjectId,
  ScratchpadScope,
  ThreadId,
  TimestampFormat,
} from "@egresscode/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  FolderIcon,
  ImageIcon,
  NotebookTextIcon,
  RotateCcwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useThreadShell } from "~/state/entities";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import ChatMarkdown from "../../ChatMarkdown";
import { resolveMemoryProjectScope } from "../../CommandPalette.logic";
import { validateMemoryLedgerSearch } from "../../settings/simMemory/simMemoryLedger.logic";
import { useSettingsProjectGroups } from "../../settings/useSettingsProjectGroups";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { MiddleTruncate } from "../../ui/middle-truncate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { ExpandedImageDialog } from "../ExpandedImageDialog";
import type { ExpandedImagePreview } from "../ExpandedImagePreview";
import { ScratchpadSnapshotCard } from "./ScratchpadSnapshotCard";

export interface MissionControlVisualScratchpadProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly notesPage: Pick<
    OrchestrationV2ThreadScratchpad,
    "notes" | "entries" | "truncated" | "totalBytes" | "nextCursor"
  > | null;
  readonly cursor: string | null;
  readonly isOlderPending: boolean;
  readonly olderError: string | null;
  readonly timestampFormat?: TimestampFormat;
  readonly defaultExpanded?: boolean;
  readonly onLoadOlder: (nextCursor: string) => void;
  readonly onShowLatest: () => void;
}

type EpistemicFilterChip = "all" | "verified" | "hypotheses" | "decisions" | "issues" | "stale";

function epistemicBadgeVariant(
  tone: EpistemicBadgeTone,
): "success" | "warning" | "info" | "secondary" | "error" | "outline" {
  switch (tone) {
    case "verified":
      return "success";
    case "hypothesis":
      return "warning";
    case "decision":
      return "info";
    case "constraint":
      return "secondary";
    case "danger":
      return "error";
    case "info":
      return "info";
    case "neutral":
      return "outline";
  }
}

function buildEpistemicFilterPatch(chip: EpistemicFilterChip): Partial<ScratchpadEntryFilter> {
  switch (chip) {
    case "all":
      return {};
    case "verified":
      return { epistemicStatus: "verified" };
    case "hypotheses":
      return { epistemicStatus: "hypothesis" };
    case "decisions":
      return { kinds: ["decision"] };
    case "issues":
      return { kinds: ["failed_approach", "unresolved_problem"] };
    case "stale":
      return { staleOnly: true };
  }
}

const SNAPSHOT_MARKER_STRIP_REGEX = /<!--\s*ec-snapshot:v1[^>]*-->/gu;
const STANDALONE_MARKDOWN_IMAGE_LINE_REGEX =
  /^[ \t]*!\[[^\]\r\n]*\]\(\s*(?:<(?<angled>[^>\r\n]+)>|(?<plain>[^)\r\n\s]+))[^)\r\n]*\)[ \t]*$/gmu;

function snapshotTargetSet(snapshots: ReadonlyArray<ExtractedVisualSnapshot>): Set<string> {
  const targets = new Set<string>();
  for (const snapshot of snapshots) {
    if (snapshot.kind === "attachment") {
      targets.add(`attachment:${snapshot.attachmentId}`.toLowerCase());
    } else if (snapshot.kind === "workspace-file") {
      targets.add(snapshot.path);
    } else {
      targets.add(snapshot.rawPath);
    }
  }
  return targets;
}

function stripSnapshotMarkers(
  text: string,
  snapshots: ReadonlyArray<ExtractedVisualSnapshot>,
): string {
  const withoutMarkers = text.replace(SNAPSHOT_MARKER_STRIP_REGEX, "");
  if (snapshots.length === 0) return withoutMarkers.trim();
  const targets = snapshotTargetSet(snapshots);
  return withoutMarkers
    .replace(STANDALONE_MARKDOWN_IMAGE_LINE_REGEX, (line, angled?: string, plain?: string) => {
      const raw = (angled ?? plain ?? "").trim();
      if (raw.length === 0) return line;
      return targets.has(raw) || targets.has(raw.toLowerCase()) ? "" : line;
    })
    .trim();
}

function ScratchpadEntryCard({
  environmentId,
  threadId,
  entry,
  timestampFormat,
  onExpandSnapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly entry: ParsedScratchpadDisplayEntry;
  readonly timestampFormat: TimestampFormat;
  readonly onExpandSnapshot: (resolved: {
    readonly src: string;
    readonly title: string;
    readonly resource: AssetResource;
  }) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const displayBody = stripSnapshotMarkers(entry.body || entry.text, entry.snapshots);
  const formattedTime = entry.timestamp
    ? formatDayAwareTimestamp(entry.timestamp, timestampFormat)
    : "";
  const epistemicBadge = entry.epistemicBadge ?? deriveScratchpadEpistemicBadge(entry.metadata);
  const isStale = entry.isStale || epistemicBadge?.stale === true;
  const staleReason = entry.staleReason ?? epistemicBadge?.staleReason ?? null;
  const scope = entry.scope ?? entry.metadata?.scope ?? null;
  const root = entry.root ?? entry.metadata?.root ?? null;
  const tags = entry.metadata?.tags ?? [];
  const hasHeaderMeta = Boolean(
    entry.author ||
    entry.heading ||
    formattedTime ||
    epistemicBadge ||
    isStale ||
    scope ||
    root ||
    tags.length > 0,
  );
  const firstBodyLine = displayBody.split(/\r?\n/u)[0]?.trim().slice(0, 72);
  const previewTitle =
    entry.heading ??
    (firstBodyLine ||
      entry.snapshots[0]?.title ||
      gt("Note #{index}", { index: String(entry.index + 1) }));

  const scopeLabel = (value: ScratchpadScope): string => {
    switch (value) {
      case "task":
        return gt("Task");
      case "team":
        return gt("Team");
      case "project":
        return gt("Project");
      case "workspace":
        return gt("Workspace");
    }
  };

  return (
    <article
      data-slot="scratchpad-entry-card"
      data-epistemic-kind={epistemicBadge?.kind ?? undefined}
      data-stale={isStale ? "true" : undefined}
      className="min-w-0 max-w-full rounded-md border border-border/60 bg-muted/20 p-2"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full min-w-0 cursor-pointer items-start justify-between gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          {hasHeaderMeta ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1 text-2xs">
              {entry.author ? (
                <Badge size="sm" variant="secondary">
                  {entry.author}
                </Badge>
              ) : null}
              {epistemicBadge !== null ? (
                <Badge
                  size="sm"
                  variant={epistemicBadgeVariant(epistemicBadge.tone)}
                  data-slot="scratchpad-epistemic-badge"
                  data-epistemic-kind={epistemicBadge.kind}
                >
                  {epistemicBadge.label}
                </Badge>
              ) : null}
              {isStale ? (
                <Tooltip>
                  <TooltipTrigger
                    render={<Badge size="sm" variant="warning" data-stale-badge="true" />}
                  >
                    <AlertTriangleIcon aria-hidden="true" />
                    <span>{gt("Stale")}</span>
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    {staleReason ?? gt("This note may be outdated.")}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              {scope !== null ? (
                <Badge size="sm" variant="outline" data-scope-badge={scope}>
                  {scopeLabel(scope)}
                </Badge>
              ) : null}
              {formattedTime ? (
                <span className="tabular-nums text-muted-foreground">{formattedTime}</span>
              ) : null}
              {entry.snapshots.length > 0 ? (
                <Badge size="sm" variant="outline">
                  <ImageIcon aria-hidden="true" />
                  <span>{String(entry.snapshots.length)}</span>
                </Badge>
              ) : null}
            </div>
          ) : null}
          {entry.heading || !expanded ? (
            <div className="min-w-0 truncate text-xs font-medium text-foreground">
              {previewTitle}
            </div>
          ) : null}
        </div>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            !expanded && "-rotate-90",
          )}
        />
      </button>

      {expanded ? (
        <div className="mt-1.5 min-w-0 max-w-full space-y-2">
          {root !== null || tags.length > 0 ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
              {root !== null ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span
                        data-root-tag="true"
                        className="inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
                      />
                    }
                  >
                    <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
                    <MiddleTruncate value={root} showTitle={false} className="min-w-0" />
                  </TooltipTrigger>
                  <TooltipPopup side="top">{root}</TooltipPopup>
                </Tooltip>
              ) : null}
              {tags.map((tag) => (
                <Badge key={tag} size="sm" variant="outline">
                  #{tag}
                </Badge>
              ))}
            </div>
          ) : null}

          {isStale && staleReason ? (
            <p
              data-slot="scratchpad-stale-reason"
              className="min-w-0 break-words [overflow-wrap:anywhere] rounded bg-warning/8 px-1.5 py-0.5 text-2xs text-warning-foreground"
            >
              <span className="font-medium">{gt("Stale:")} </span>
              {staleReason}
            </p>
          ) : null}

          {displayBody.length > 0 ? (
            <ChatMarkdown
              text={displayBody}
              cwd={root ?? undefined}
              threadRef={scopeThreadRef(environmentId, threadId)}
              className="max-w-full text-xs leading-relaxed text-muted-foreground"
            />
          ) : null}

          {entry.snapshots.length > 0 ? (
            <div className="min-w-0 max-w-full space-y-1.5">
              {entry.snapshots.map((snapshot, snapshotIndex) => {
                const key =
                  snapshot.kind === "attachment"
                    ? `attachment:${snapshot.attachmentId}:${snapshotIndex}`
                    : snapshot.kind === "workspace-file"
                      ? `workspace-file:${snapshot.path}:${snapshotIndex}`
                      : `unsupported:${snapshot.rawPath}:${snapshotIndex}`;
                return (
                  <ScratchpadSnapshotCard
                    key={key}
                    environmentId={environmentId}
                    threadId={threadId}
                    snapshot={snapshot}
                    onExpand={onExpandSnapshot}
                  />
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function ScratchpadMemoryLink({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const groups = useSettingsProjectGroups();
  const scope = resolveMemoryProjectScope(groups, environmentId, projectId);
  if (scope === null) return null;

  return (
    <Button
      size="micro"
      variant="ghost-muted"
      render={<Link to="/settings/memory" search={validateMemoryLedgerSearch({ ...scope })} />}
    >
      {gt("Open Memory")}
    </Button>
  );
}

export function MissionControlVisualScratchpad({
  environmentId,
  threadId,
  notesPage,
  cursor,
  isOlderPending,
  olderError,
  timestampFormat = "locale",
  defaultExpanded = false,
  onLoadOlder,
  onShowLatest,
}: MissionControlVisualScratchpadProps) {
  const gt = useGT();
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const [notesExpanded, setNotesExpanded] = useState(defaultExpanded);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedAuthor, setSelectedAuthor] = useState<string | null>(null);
  const [epistemicFilter, setEpistemicFilter] = useState<EpistemicFilterChip>("all");
  const [expandedPreview, setExpandedPreview] = useState<ExpandedImagePreview | null>(null);

  const rawNotes = notesPage?.notes.trim() ?? "";
  const entries = notesPage ? normalizeScratchpadEntries(notesPage) : [];
  const nextCursor = notesPage?.nextCursor ?? null;
  const totalBytes = notesPage?.totalBytes;
  const hasMoreNotes = notesPage?.truncated === true || nextCursor !== null;

  if (rawNotes.length === 0 && entries.length === 0 && !hasMoreNotes && cursor === null) {
    return null;
  }

  const epistemicSummary = summarizeScratchpadEpistemics(entries);
  const issuesCount = entries.filter(
    (entry) =>
      entry.metadata?.kind === "failed_approach" || entry.metadata?.kind === "unresolved_problem",
  ).length;
  const hasEpistemicMetadata = entries.some(
    (entry) => entry.metadata !== null || entry.epistemicBadge !== null || entry.isStale,
  );

  const authors: Array<string> = [];
  const seenAuthorKeys = new Set<string>();
  for (const entry of entries) {
    if (!entry.author) continue;
    const key = entry.author.toLowerCase();
    if (!seenAuthorKeys.has(key)) {
      seenAuthorKeys.add(key);
      authors.push(entry.author);
    }
  }

  const selectedAuthorKey = selectedAuthor?.toLowerCase() ?? null;
  const activeAuthor =
    selectedAuthorKey === null
      ? null
      : (authors.find((author) => author.toLowerCase() === selectedAuthorKey) ?? null);
  const activeEpistemicFilter: EpistemicFilterChip =
    epistemicFilter === "stale" && epistemicSummary.staleCount === 0 ? "all" : epistemicFilter;
  const hasActiveFilter =
    activeAuthor !== null || activeEpistemicFilter !== "all" || searchQuery.trim().length > 0;
  const filteredEntries = filterScratchpadEntries(entries, {
    author: activeAuthor,
    query: searchQuery,
    ...buildEpistemicFilterPatch(activeEpistemicFilter),
  });

  const resetFilters = () => {
    setSelectedAuthor(null);
    setEpistemicFilter("all");
    setSearchQuery("");
  };

  const epistemicChips: ReadonlyArray<{
    readonly id: EpistemicFilterChip;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "all", label: gt("All"), count: epistemicSummary.total },
    { id: "verified", label: gt("Verified"), count: epistemicSummary.verifiedCount },
    { id: "hypotheses", label: gt("Hypotheses"), count: epistemicSummary.hypothesisCount },
    { id: "decisions", label: gt("Decisions"), count: epistemicSummary.decisionCount },
    { id: "issues", label: gt("Issues"), count: issuesCount },
    ...(epistemicSummary.staleCount > 0
      ? [{ id: "stale" as const, label: gt("Stale"), count: epistemicSummary.staleCount }]
      : []),
  ];

  const handleExpandSnapshot = (resolved: {
    readonly src: string;
    readonly title: string;
    readonly resource: AssetResource;
  }) => {
    setExpandedPreview({
      index: 0,
      images: [
        {
          src: resolved.src,
          name: resolved.title,
          actionsSource: {
            kind: "image",
            name: resolved.title,
            src: resolved.src,
            asset: { environmentId, resource: resolved.resource },
          },
        },
      ],
    });
  };

  return (
    <div data-slot="mission-control-visual-scratchpad" className="min-w-0 max-w-full space-y-1.5">
      <button
        type="button"
        onClick={() => setNotesExpanded(!notesExpanded)}
        className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-1 text-left text-xs font-medium text-foreground/90 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-expanded={notesExpanded}
      >
        <span className="flex min-w-0 items-center gap-1">
          <NotebookTextIcon
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="truncate">{gt("Scratchpad")}</span>
        </span>
        <span className="shrink-0 text-2xs text-muted-foreground">
          {notesExpanded ? gt("Hide") : gt("Show")}
        </span>
      </button>

      {notesExpanded ? (
        <div className="min-w-0 max-w-full space-y-1.5">
          {thread?.projectId === undefined ? null : (
            <ScratchpadMemoryLink environmentId={environmentId} projectId={thread.projectId} />
          )}
          {entries.length > 0 ? (
            <div className="min-w-0 max-w-full space-y-1.5">
              <div className="flex min-w-0 max-w-full items-center gap-1">
                <div className="relative min-w-0 flex-1">
                  <Input
                    size="compact"
                    type="search"
                    value={searchQuery}
                    onValueChange={setSearchQuery}
                    placeholder={gt("Search notes...")}
                    aria-label={gt("Search scratchpad notes")}
                  />
                </div>
                {searchQuery.length > 0 ? (
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label={gt("Clear search")}
                    onClick={() => setSearchQuery("")}
                  >
                    <XIcon aria-hidden="true" />
                  </Button>
                ) : (
                  <SearchIcon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
              </div>

              {hasEpistemicMetadata ? (
                <div
                  data-slot="scratchpad-epistemic-filters"
                  className="flex min-w-0 max-w-full flex-wrap items-center gap-1"
                  role="group"
                  aria-label={gt("Filter notes by epistemic type")}
                >
                  {epistemicChips.map((chip) => (
                    <Button
                      key={chip.id}
                      variant={activeEpistemicFilter === chip.id ? "secondary" : "ghost-muted"}
                      size="micro"
                      aria-pressed={activeEpistemicFilter === chip.id}
                      onClick={() =>
                        setEpistemicFilter(
                          activeEpistemicFilter === chip.id && chip.id !== "all" ? "all" : chip.id,
                        )
                      }
                    >
                      <span>{chip.label}</span>
                      {chip.count > 0 ? (
                        <span className="tabular-nums text-muted-foreground">{chip.count}</span>
                      ) : null}
                    </Button>
                  ))}
                </div>
              ) : null}

              {authors.length > 0 || hasActiveFilter ? (
                <div
                  className="flex min-w-0 max-w-full flex-wrap items-center gap-1"
                  role="group"
                  aria-label={gt("Filter notes by author")}
                >
                  {authors.length > 0 ? (
                    <>
                      <Button
                        variant={activeAuthor === null ? "secondary" : "ghost-muted"}
                        size="micro"
                        aria-pressed={activeAuthor === null}
                        onClick={() => setSelectedAuthor(null)}
                      >
                        {gt("All")}
                      </Button>
                      {authors.map((author) => (
                        <Button
                          key={author}
                          variant={activeAuthor === author ? "secondary" : "ghost-muted"}
                          size="micro"
                          aria-pressed={activeAuthor === author}
                          onClick={() => setSelectedAuthor(activeAuthor === author ? null : author)}
                        >
                          {author}
                        </Button>
                      ))}
                    </>
                  ) : null}

                  {hasActiveFilter ? (
                    <Button variant="ghost-muted" size="micro" onClick={resetFilters}>
                      <RotateCcwIcon aria-hidden="true" />
                      <span>{gt("Reset filters")}</span>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {cursor !== null && isOlderPending ? (
            <p className="text-xs text-muted-foreground" role="status">
              {gt("Loading notes...")}
            </p>
          ) : cursor !== null && olderError ? (
            <p className="text-xs text-destructive break-words" role="alert">
              {olderError}
            </p>
          ) : (
            <div
              key={cursor ?? "latest"}
              data-thread-scratchpad-notes
              className="min-w-0 max-w-full space-y-1.5"
            >
              {filteredEntries.length > 0 ? (
                filteredEntries.map((entry) => (
                  <ScratchpadEntryCard
                    key={`${cursor ?? "latest"}:${entry.index}:${entry.timestamp ?? ""}:${entry.author ?? ""}`}
                    environmentId={environmentId}
                    threadId={threadId}
                    entry={entry}
                    timestampFormat={timestampFormat}
                    onExpandSnapshot={handleExpandSnapshot}
                  />
                ))
              ) : hasActiveFilter ? (
                <div className="min-w-0 max-w-full space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2 text-2xs text-muted-foreground">
                  <p className="break-words">{gt("No notes match the active filters.")}</p>
                  <Button variant="outline" size="micro" onClick={resetFilters}>
                    <RotateCcwIcon aria-hidden="true" />
                    <span>{gt("Reset filters")}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          )}

          {hasMoreNotes ? (
            <p className="text-xs text-muted-foreground break-words">
              {totalBytes === undefined
                ? gt("Older notes are available.")
                : gt("Older notes are available. {bytes} bytes total.", {
                    bytes: String(totalBytes),
                  })}
            </p>
          ) : null}

          {nextCursor !== null || cursor !== null ? (
            <div className="flex min-w-0 flex-wrap gap-1">
              {nextCursor !== null ? (
                <Button variant="ghost-muted" size="xs" onClick={() => onLoadOlder(nextCursor)}>
                  {gt("Load older notes")}
                </Button>
              ) : null}
              {cursor !== null ? (
                <Button variant="ghost-muted" size="xs" onClick={onShowLatest}>
                  {gt("Show latest notes")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {expandedPreview !== null ? (
        <ExpandedImageDialog preview={expandedPreview} onClose={() => setExpandedPreview(null)} />
      ) : null}
    </div>
  );
}
