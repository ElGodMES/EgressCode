import type {
  CompletionReceiptSummary,
  OrchestrationV2FileReservation,
  OrchestrationV2ThreadScratchpad,
  OrchestrationV2ThreadScratchpadItem,
  ReviewDiagnosticItem,
} from "@egresscode/contracts";
import { isWorkspaceImagePreviewPath } from "@egresscode/shared/mediaPreview";
import { isHostPath } from "@egresscode/shared/path";
import { parseScratchpad, type ScratchpadNoteEntry } from "@egresscode/shared/scratchpad";

export type ChecklistDagReadiness = "completed" | "in_progress" | "ready" | "blocked";

export interface DerivedChecklistDagItem {
  readonly item: OrchestrationV2ThreadScratchpadItem;
  readonly readiness: ChecklistDagReadiness;
  readonly blockingIds: ReadonlyArray<string>;
  readonly satisfiedIds: ReadonlyArray<string>;
  readonly receipt: CompletionReceiptSummary | null;
}

/**
 * Resolves each checklist item's dependency DAG state. A dependency whose id is no
 * longer present in the checklist (e.g. removed by a completed-only clear) counts as
 * satisfied, matching the server's `validateChecklistDependencies` semantics.
 */
export function deriveChecklistDagState(
  items: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>,
  receipts: ReadonlyArray<CompletionReceiptSummary> = [],
): ReadonlyArray<DerivedChecklistDagItem> {
  const itemsById = new Map<string, OrchestrationV2ThreadScratchpadItem>();
  for (const item of items) {
    itemsById.set(item.id, item);
  }
  const receiptsByItemId = new Map<string, CompletionReceiptSummary>();
  for (const receipt of receipts) {
    if (receipt.checklistItemId !== undefined && !receiptsByItemId.has(receipt.checklistItemId)) {
      receiptsByItemId.set(receipt.checklistItemId, receipt);
    }
  }
  return items.map((item) => {
    const blockingIds: Array<string> = [];
    const satisfiedIds: Array<string> = [];
    for (const dependencyId of item.dependsOn ?? []) {
      const dependency = itemsById.get(dependencyId);
      if (dependency === undefined) continue;
      if (dependency.status === "completed") satisfiedIds.push(dependencyId);
      else blockingIds.push(dependencyId);
    }
    const readiness: ChecklistDagReadiness =
      item.status === "completed"
        ? "completed"
        : item.status === "in_progress"
          ? "in_progress"
          : blockingIds.length === 0
            ? "ready"
            : "blocked";
    return {
      item,
      readiness,
      blockingIds,
      satisfiedIds,
      receipt: receiptsByItemId.get(item.id) ?? null,
    };
  });
}

export interface ReservationConflictSummary {
  readonly reservation: OrchestrationV2FileReservation;
  readonly overlappingReservationIds: ReadonlyArray<string>;
  readonly overlappingPaths: ReadonlyArray<string>;
}

/**
 * Pairs still-held reservations (never `releasedAt`) owned by different threads that
 * claim at least one identical file path, grouped per reservation.
 */
export function summarizeReservationConflicts(
  reservations: ReadonlyArray<OrchestrationV2FileReservation>,
): ReadonlyArray<ReservationConflictSummary> {
  const held = reservations.filter((reservation) => reservation.releasedAt === null);
  const overlaps = new Map<string, { ids: Array<string>; paths: Array<string> }>();
  const recordOverlap = (reservationId: string, otherId: string, paths: ReadonlyArray<string>) => {
    let entry = overlaps.get(reservationId);
    if (entry === undefined) {
      entry = { ids: [], paths: [] };
      overlaps.set(reservationId, entry);
    }
    if (!entry.ids.includes(otherId)) entry.ids.push(otherId);
    for (const path of paths) {
      if (!entry.paths.includes(path)) entry.paths.push(path);
    }
  };
  for (let first = 0; first < held.length; first += 1) {
    for (let second = first + 1; second < held.length; second += 1) {
      const a = held[first]!;
      const b = held[second]!;
      if (a.id === b.id || a.ownerThreadId === b.ownerThreadId) continue;
      const shared = a.files.filter((file) => b.files.includes(file));
      if (shared.length === 0) continue;
      recordOverlap(a.id, b.id, shared);
      recordOverlap(b.id, a.id, shared);
    }
  }
  return held
    .filter((reservation) => overlaps.has(reservation.id))
    .map((reservation) => {
      const entry = overlaps.get(reservation.id)!;
      return {
        reservation,
        overlappingReservationIds: entry.ids,
        overlappingPaths: entry.paths,
      };
    });
}

export type ExtractedVisualSnapshot =
  | {
      readonly kind: "attachment";
      readonly attachmentId: string;
      readonly sourceKind: "workbench" | "html_preview" | "preview_snapshot" | "attachment";
      readonly title: string;
      readonly width?: number;
      readonly height?: number;
    }
  | {
      readonly kind: "workspace-file";
      readonly path: string;
      readonly title: string;
    }
  | {
      readonly kind: "unsupported-local-path";
      readonly rawPath: string;
      readonly title: string;
    };

const SNAPSHOT_MARKER_REGEX = /<!--\s*ec-snapshot:v1(?<attrs>[^>]*)-->/gu;
const SNAPSHOT_ATTR_REGEX = /(?<key>[a-zA-Z][a-zA-Z0-9-]*)\s*=\s*"(?<value>(?:[^"\\]|\\.)*)"/gu;
const MARKDOWN_IMAGE_REGEX =
  /!\[(?<alt>[^\]\r\n]*)\]\(\s*(?:<(?<angled>[^>\r\n]+)>|(?<plain>[^)\r\n\s]+))[^)\r\n]*\)/gu;
const ATTACHMENT_URI_PREFIX = "attachment:";
const FILE_URI_PREFIX_REGEX = /^file:(?:\/\/)?/iu;
const SNAPSHOT_MARKER_SOURCE_KINDS = new Set(["workbench", "html_preview", "preview_snapshot"]);

function snapshotTitle(value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? "Snapshot" : trimmed;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function unescapeMarkerAttr(value: string): string {
  return value.replace(/\\(["\\])/gu, "$1");
}

function parseSnapshotMarkerAttributes(attrs: string): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const match of attrs.matchAll(SNAPSHOT_ATTR_REGEX)) {
    const key = match.groups?.key;
    const value = match.groups?.value;
    if (key === undefined || value === undefined) continue;
    parsed.set(key.toLowerCase(), unescapeMarkerAttr(value));
  }
  return parsed;
}

function classifyImageTarget(target: string, title: string): ExtractedVisualSnapshot | null {
  const trimmed = target.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.toLowerCase().startsWith(ATTACHMENT_URI_PREFIX)) {
    const attachmentId = trimmed.slice(ATTACHMENT_URI_PREFIX.length).trim();
    if (attachmentId.length === 0) return null;
    return { kind: "attachment", attachmentId, sourceKind: "attachment", title };
  }
  if (FILE_URI_PREFIX_REGEX.test(trimmed) || isHostPath(trimmed)) {
    return { kind: "unsupported-local-path", rawPath: trimmed, title };
  }
  if (isWorkspaceImagePreviewPath(trimmed)) {
    return { kind: "workspace-file", path: trimmed, title };
  }
  return null;
}

/**
 * Extracts renderable snapshot references from scratchpad note text: structured
 * `ec-snapshot:v1` markers, `attachment:` image targets, and workspace-relative image
 * links. Raw local disk paths (`C:\...`, `/Users/...`, `/home/...`, `file://...`)
 * yield `unsupported-local-path` entries so they never reach an `<img src>`.
 */
export function extractVisualSnapshots(noteText: string): ReadonlyArray<ExtractedVisualSnapshot> {
  const snapshots: Array<ExtractedVisualSnapshot> = [];
  const seen = new Set<string>();
  const pushUnique = (key: string, snapshot: ExtractedVisualSnapshot) => {
    if (seen.has(key)) return;
    seen.add(key);
    snapshots.push(snapshot);
  };

  for (const match of noteText.matchAll(SNAPSHOT_MARKER_REGEX)) {
    const attrs = parseSnapshotMarkerAttributes(match.groups?.attrs ?? "");
    const attachmentId = attrs.get("attachmentid")?.trim();
    if (attachmentId === undefined || attachmentId.length === 0) continue;
    const kindAttr = attrs.get("kind");
    const sourceKind =
      kindAttr !== undefined && SNAPSHOT_MARKER_SOURCE_KINDS.has(kindAttr)
        ? (kindAttr as "workbench" | "html_preview" | "preview_snapshot")
        : "attachment";
    const width = parsePositiveInt(attrs.get("width"));
    const height = parsePositiveInt(attrs.get("height"));
    const snapshot: ExtractedVisualSnapshot = {
      kind: "attachment",
      attachmentId,
      sourceKind,
      title: snapshotTitle(attrs.get("title")),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    };
    pushUnique(`attachment:${attachmentId}`, snapshot);
  }

  for (const match of noteText.matchAll(MARKDOWN_IMAGE_REGEX)) {
    const target = match.groups?.angled ?? match.groups?.plain;
    if (target === undefined) continue;
    const snapshot = classifyImageTarget(target, snapshotTitle(match.groups?.alt));
    if (snapshot === null) continue;
    const key =
      snapshot.kind === "attachment"
        ? `attachment:${snapshot.attachmentId}`
        : snapshot.kind === "workspace-file"
          ? `workspace-file:${snapshot.path}`
          : `unsupported-local-path:${snapshot.rawPath}`;
    pushUnique(key, snapshot);
  }

  return snapshots;
}

export interface ParsedScratchpadDisplayEntry {
  readonly index: number;
  readonly author: string | null;
  readonly heading: string | null;
  readonly timestamp: string | null;
  readonly body: string;
  readonly text: string;
  readonly snapshots: ReadonlyArray<ExtractedVisualSnapshot>;
}

const LEADING_HEADING_REGEX = /^#{1,4}\s+(?<heading>.+?)\s*$/u;
const LEADING_AUTHOR_BRACKET_REGEX = /^\[[^\]\r\n]{1,64}\]\s*(?<rest>[\s\S]*)$/u;

function extractEntryHeading(text: string): { heading: string | null; body: string } {
  const trimmed = text.trim();
  const lineBreak = trimmed.indexOf("\n");
  const firstLine = (lineBreak === -1 ? trimmed : trimmed.slice(0, lineBreak)).trim();
  const headingMatch = LEADING_HEADING_REGEX.exec(firstLine);
  const rawHeading = headingMatch?.groups?.heading;
  if (rawHeading === undefined) return { heading: null, body: trimmed };
  let heading = rawHeading.trim();
  const bracketMatch = LEADING_AUTHOR_BRACKET_REGEX.exec(heading);
  if (bracketMatch?.groups?.rest !== undefined) {
    const rest = bracketMatch.groups.rest.trim();
    if (rest.length > 0) heading = rest;
  }
  const body = (lineBreak === -1 ? "" : trimmed.slice(lineBreak + 1)).trim();
  return { heading: heading.length === 0 ? null : heading, body };
}

function toDisplayEntry(
  index: number,
  entry: {
    readonly text: string;
    readonly timestamp?: string | undefined;
    readonly author?: string | undefined;
    readonly heading?: string | undefined;
  },
): ParsedScratchpadDisplayEntry {
  const text = entry.text.trim();
  const derived = extractEntryHeading(text);
  return {
    index,
    author: entry.author ?? null,
    heading: entry.heading ?? derived.heading,
    timestamp: entry.timestamp ?? null,
    body: derived.body,
    text,
    snapshots: extractVisualSnapshots(text),
  };
}

/**
 * Turns a scratchpad payload into display-ready entries. Server-parsed `entries`
 * win when present; otherwise the joined `notes` markdown is parsed client-side,
 * including legacy un-marked blocks.
 */
export function normalizeScratchpadEntries(
  scratchpad: Pick<OrchestrationV2ThreadScratchpad, "notes" | "entries">,
): ReadonlyArray<ParsedScratchpadDisplayEntry> {
  if (scratchpad.entries !== undefined) {
    return scratchpad.entries.map((entry, index) => toDisplayEntry(index, entry));
  }
  return parseScratchpad(scratchpad.notes).entries.map((entry: ScratchpadNoteEntry, index) =>
    toDisplayEntry(index, entry),
  );
}

/**
 * Filters by author (case-insensitive) and a case-insensitive substring across entry
 * text, heading, and author. Empty filters return the input unchanged.
 */
export function filterScratchpadEntries(
  entries: ReadonlyArray<ParsedScratchpadDisplayEntry>,
  filter: {
    readonly author?: string | null | undefined;
    readonly query?: string | undefined;
  },
): ReadonlyArray<ParsedScratchpadDisplayEntry> {
  const author = filter.author?.toLowerCase() ?? null;
  const query = filter.query?.trim().toLowerCase() ?? "";
  if (author === null && query.length === 0) return entries;
  return entries.filter((entry) => {
    if (author !== null && entry.author?.toLowerCase() !== author) return false;
    if (query.length === 0) return true;
    const haystack = `${entry.text}\n${entry.heading ?? ""}\n${entry.author ?? ""}`.toLowerCase();
    return haystack.includes(query);
  });
}

/** Renders a diagnostic's workspace-relative location as `file[:line[:column]]`. */
export function formatDiagnosticLocation(
  diagnostic: Pick<ReviewDiagnosticItem, "file" | "line" | "column">,
): string {
  if (diagnostic.line === undefined) return diagnostic.file;
  if (diagnostic.column === undefined) return `${diagnostic.file}:${diagnostic.line}`;
  return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}`;
}
