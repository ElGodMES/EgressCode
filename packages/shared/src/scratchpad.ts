export const SCRATCHPAD_FILE_NAME = "scratchpad.md";

export const DEFAULT_SCRATCHPAD_READ_LIMIT = 20;
export const MAX_SCRATCHPAD_READ_LIMIT = 100;
export const DEFAULT_SCRATCHPAD_READ_MAX_BYTES = 32_768;
export const MAX_SCRATCHPAD_READ_MAX_BYTES = 32_768;

export const MAX_TEAM_SCRATCHPAD_FILE_BYTES = 1_048_576;
export const DEFAULT_THREAD_SCRATCHPAD_WS_MAX_BYTES = 32_768;
export const MAX_THREAD_SCRATCHPAD_WS_MAX_BYTES = 131_072;
export const DEFAULT_THREAD_SCRATCHPAD_WS_LIMIT = 50;
export const MAX_THREAD_SCRATCHPAD_WS_LIMIT = 200;

export type ChecklistItemStatus = "pending" | "in_progress" | "completed";

export interface ChecklistItemMetadata {
  readonly root?: string | undefined;
  readonly files?: ReadonlyArray<string> | undefined;
  readonly dependsOn?: ReadonlyArray<string> | undefined;
  readonly verifyCmd?: string | undefined;
  readonly acceptanceCriteria?: string | undefined;
  readonly baseSha?: string | undefined;
}

export interface ChecklistItem extends ChecklistItemMetadata {
  readonly id: string;
  readonly text: string;
  readonly status: ChecklistItemStatus;
  readonly owner?: string | undefined;
  readonly claim?: string | undefined;
}

export interface ChecklistItemInput extends ChecklistItemMetadata {
  readonly id?: string | undefined;
  readonly text: string;
  readonly status?: ChecklistItemStatus | undefined;
  readonly owner?: string | undefined;
  readonly claim?: string | undefined;
}

type ChecklistItemPatch = Omit<ChecklistItemInput, "text" | "claim"> & {
  readonly text?: string | undefined;
  readonly claim?: string | null | undefined;
};

export interface ScratchpadNoteEntry {
  readonly text: string;
  readonly timestamp?: string | undefined;
  readonly timestampMs?: number | undefined;
  readonly author?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly structured: boolean;
}

export interface ParsedScratchpad {
  readonly checklist: ReadonlyArray<ChecklistItem>;
  readonly notes: string;
  readonly entries: ReadonlyArray<ScratchpadNoteEntry>;
  readonly rawNotes: string;
}

export interface ReadScratchpadNotesOptions {
  readonly limit?: number | undefined;
  readonly since?: string | undefined;
  readonly author?: string | undefined;
  readonly maxBytes?: number | undefined;
}

export interface ReadScratchpadNotesResult {
  readonly notes: string;
  readonly entries: ReadonlyArray<ScratchpadNoteEntry>;
  readonly truncated: boolean;
}

const CHECKLIST_ITEM_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const CHECKBOX_LINE_REGEX =
  /^\s*[-*]\s+\[(?<marker>[ xX/~-])\]\s+(?:<!--\s*ec-item:v1\s+id=(?<id>[A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s+owner=(?<ownerFlag>0))?(?:\s+claim=(?<claim>"(?:[^"\\]|\\.)*"))?(?:\s+meta=(?<meta>[^\r\n]+?))?\s*-->\s+)?(?<rest>.+?)\s*$/u;

const OWNER_PREFIX_REGEX = /^\[(?<owner>[^\]\r\n]{1,48})\]\s+(?<text>.+)$/u;

const HEADING_LINE_REGEX = /^#{1,3}\s+(?<title>.+?)\s*$/u;
const H2_HEADING_REGEX = /^##\s+(?<title>.+?)\s*$/u;
const LEGACY_ENTRY_HEADING_REGEX = /^###\s+(?:\[(?<author>[^\]\r\n]{1,64})\](?:\s+.*)?|.+)$/u;
const CODE_FENCE_REGEX = /^\s*(?<fence>`{3,}|~{3,})/u;

const NOTE_MARKER_LINE_REGEX =
  /^<!--\s*ec-note:v1\s+ts=(?<ts>[^\s>]+)(?:\s+author=(?<author>"(?:[^"\\]|\\.)*"))?(?:\s+key=(?<key>"(?:[^"\\]|\\.)*"))?\s+len=(?<len>\d+)\s*-->$/u;

const UTC_ISO_INSTANT_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

const textEncoder = new TextEncoder();
const textDecoderFatal = new TextDecoder("utf-8", { fatal: true });

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function utf8TailSlice(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return "";
  const encoded = textEncoder.encode(value);
  if (encoded.byteLength <= maxBytes) return value;
  let start = encoded.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to start on a character boundary.
  while (start < encoded.byteLength && (encoded[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return textDecoderFatal.decode(encoded.subarray(start));
}

export function parseUtcIsoTimestamp(value: string): number | null {
  const trimmed = value.trim();
  if (!UTC_ISO_INSTANT_REGEX.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isValidChecklistItemId(id: string): boolean {
  return CHECKLIST_ITEM_ID_REGEX.test(id);
}

export function validateChecklistItemText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "Checklist item text must not be empty.";
  if (trimmed.length > 500) return "Checklist item text must be at most 500 characters.";
  if (/[\r\n]/u.test(trimmed)) return "Checklist item text must be a single line.";
  return null;
}

export function validateChecklistItemOwner(owner: string): string | null {
  const trimmed = owner.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 48) return "Checklist item owner must be at most 48 characters.";
  if (/[\r\n[\]]/u.test(trimmed)) {
    return "Checklist item owner must be a single line without '[' or ']'.";
  }
  return null;
}

function trimMetadataString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function trimMetadataList(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const entries = new Set<string>();
  for (const entry of value) {
    const trimmed = trimMetadataString(entry);
    if (trimmed !== undefined) entries.add(trimmed);
  }
  return entries.size > 0 ? [...entries] : undefined;
}

export function normalizeChecklistMetadata(
  input: { readonly [Key in keyof ChecklistItemMetadata]?: unknown },
  previous: ChecklistItemMetadata = {},
): ChecklistItemMetadata {
  const root = trimMetadataString(input.root ?? previous.root);
  const files = trimMetadataList(input.files ?? previous.files);
  const dependsOn = trimMetadataList(input.dependsOn ?? previous.dependsOn);
  const verifyCmd = trimMetadataString(input.verifyCmd ?? previous.verifyCmd);
  const acceptanceCriteria = trimMetadataString(
    input.acceptanceCriteria ?? previous.acceptanceCriteria,
  );
  const baseSha = trimMetadataString(input.baseSha ?? previous.baseSha);
  return {
    ...(root !== undefined ? { root } : {}),
    ...(files !== undefined ? { files } : {}),
    ...(dependsOn !== undefined ? { dependsOn } : {}),
    ...(verifyCmd !== undefined ? { verifyCmd } : {}),
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
  };
}

function validateChecklistMetadata({
  root,
  files,
  dependsOn,
  verifyCmd,
  acceptanceCriteria,
  baseSha,
}: ChecklistItemMetadata): string | null {
  for (const [field, value, maxLength] of [
    ["root", root, 1_000],
    ["verifyCmd", verifyCmd, 1_000],
    ["acceptanceCriteria", acceptanceCriteria, 1_000],
    ["baseSha", baseSha, 128],
  ] as const) {
    if (value !== undefined && value.length > maxLength) {
      return "Checklist item '" + field + "' must be at most " + maxLength + " characters.";
    }
  }
  if (verifyCmd !== undefined && /[\r\n\u2028\u2029]/u.test(verifyCmd)) {
    return "Checklist item 'verifyCmd' must be a single line.";
  }
  if (files !== undefined && (files.length > 100 || files.some((file) => file.length > 1_000))) {
    return "Checklist item 'files' must contain at most 100 paths of at most 1000 characters each.";
  }
  if (
    dependsOn !== undefined &&
    (dependsOn.length > 100 || dependsOn.some((id) => !isValidChecklistItemId(id)))
  ) {
    return "Checklist item 'dependsOn' must contain at most 100 valid checklist item IDs.";
  }
  return null;
}

function validateChecklistDependencies(items: ReadonlyArray<ChecklistItem>): string | null {
  if (!items.some((item) => item.dependsOn?.length)) return null;
  const remaining = new Map(items.map(({ id }) => [id, 0]));
  const dependents = new Map<string, Array<string>>();
  for (const { id, dependsOn } of items) {
    let count = 0;
    for (const dependency of trimMetadataList(dependsOn) ?? []) {
      if (dependency === id) return "Checklist item '" + id + "' cannot depend on itself.";
      // A dependency may have been cleared or may be added in a later write.
      if (!remaining.has(dependency)) continue;
      count += 1;
      const matches = dependents.get(dependency);
      if (matches === undefined) dependents.set(dependency, [id]);
      else matches.push(id);
    }
    remaining.set(id, count);
  }
  const ready: Array<string> = [];
  for (const [id, count] of remaining) {
    if (count === 0) ready.push(id);
  }
  for (let index = 0; index < ready.length; index += 1) {
    for (const id of dependents.get(ready[index]!) ?? []) {
      const count = remaining.get(id)! - 1;
      remaining.set(id, count);
      if (count === 0) ready.push(id);
    }
  }
  return ready.length === remaining.size ? null : "Checklist dependencies contain a cycle.";
}

export function generateChecklistItemId(existingIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const bytes = new Uint8Array(6);
    globalThis.crypto.getRandomValues(bytes);
    let hex = "";
    for (const byte of bytes) {
      hex += byte.toString(16).padStart(2, "0");
    }
    const candidate = `chk_${hex}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  let counter = existingIds.size + 1;
  while (existingIds.has(`chk_${counter}`)) {
    counter += 1;
  }
  return `chk_${counter}`;
}

export function validateChecklistItems(items: ReadonlyArray<ChecklistItem>): string | null {
  const seenIds = new Set<string>();
  for (const item of items) {
    if (!isValidChecklistItemId(item.id)) {
      return `Invalid checklist item id '${item.id}'.`;
    }
    if (seenIds.has(item.id)) {
      return `Duplicate checklist item id '${item.id}'.`;
    }
    seenIds.add(item.id);
    const textError = validateChecklistItemText(item.text);
    if (textError !== null) return textError;
    if (item.owner !== undefined) {
      const ownerError = validateChecklistItemOwner(item.owner);
      if (ownerError !== null) return ownerError;
    }
    const metadataError = validateChecklistMetadata(normalizeChecklistMetadata(item));
    if (metadataError !== null) return metadataError;
  }
  return validateChecklistDependencies(items);
}

export function verifyChecklistRoundTrip(
  serializedMarkdown: string,
  expectedItems: ReadonlyArray<ChecklistItem>,
): boolean {
  const parsed = parseScratchpad(serializedMarkdown).checklist;
  if (parsed.length !== expectedItems.length) return false;
  for (let i = 0; i < expectedItems.length; i += 1) {
    const expected = expectedItems[i]!;
    const actual = parsed[i]!;
    if (
      actual.id !== expected.id ||
      actual.text !== expected.text ||
      actual.status !== expected.status ||
      actual.owner !== expected.owner ||
      actual.claim !== expected.claim ||
      JSON.stringify(normalizeChecklistMetadata(actual)) !==
        JSON.stringify(normalizeChecklistMetadata(expected))
    ) {
      return false;
    }
  }
  return true;
}

function markerToStatus(marker: string): ChecklistItemStatus {
  if (marker === "x" || marker === "X") return "completed";
  if (marker === "/" || marker === "~" || marker === "-") return "in_progress";
  return "pending";
}

function statusToMarker(status: ChecklistItemStatus): string {
  switch (status) {
    case "completed":
      return "x";
    case "in_progress":
      return "/";
    case "pending":
      return " ";
  }
}

/**
 * Preserves explicit stable IDs and all `in_progress` statuses. Legacy items
 * without explicit IDs receive unique positional string IDs ("1", "2", ...).
 */
export function normalizeChecklistItems(
  items: ReadonlyArray<ChecklistItemInput>,
): ReadonlyArray<ChecklistItem> {
  const cleaned = items
    .map((item) => {
      const id = item.id?.trim();
      const text = item.text.trim();
      const owner = item.owner?.trim();
      const claim = item.claim?.trim();
      return {
        ...(id && isValidChecklistItemId(id) ? { id } : {}),
        text,
        status: item.status ?? ("pending" as const),
        ...(owner ? { owner } : {}),
        ...(claim ? { claim } : {}),
        ...normalizeChecklistMetadata(item),
      };
    })
    .filter((item) => item.text.length > 0);

  const reservedExplicit = new Set<string>();
  for (const item of cleaned) {
    if (item.id !== undefined) reservedExplicit.add(item.id);
  }

  const assigned = new Set<string>();
  let fallbackCounter = 1;
  return cleaned.map((item, index) => {
    let id: string;
    if (item.id !== undefined && !assigned.has(item.id)) {
      id = item.id;
    } else {
      const positional = String(index + 1);
      if (!reservedExplicit.has(positional) && !assigned.has(positional)) {
        id = positional;
      } else {
        while (
          reservedExplicit.has(String(fallbackCounter)) ||
          assigned.has(String(fallbackCounter))
        ) {
          fallbackCounter += 1;
        }
        id = String(fallbackCounter);
        fallbackCounter += 1;
      }
    }
    assigned.add(id);
    const { id: _explicitId, ...fields } = item;
    return { id, ...fields };
  });
}

function isChecklistHeading(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  return normalized === "checklist" || normalized === "todo" || normalized === "tasks";
}

function isNotesHeading(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  return normalized === "notes" || normalized === "scratchpad notes";
}

function isTopScratchpadHeading(line: string): boolean {
  return /^#\s+scratchpad\s*$/iu.test(line.trim());
}

function encodeMarkerString(value: string): string {
  // Escape '-' so marker strings can never close an HTML comment (`-->`).
  return JSON.stringify(value).replace(/-/g, "\\u002d");
}

function decodeMarkerString(encoded: string | undefined): string | undefined | null {
  if (encoded === undefined) return undefined;
  try {
    const decoded: unknown = JSON.parse(encoded);
    if (typeof decoded !== "string") return null;
    const trimmed = decoded.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return null;
  }
}

function parseNoteMarkerLine(line: string): {
  readonly timestamp: string;
  readonly timestampMs: number;
  readonly author?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly length: number;
} | null {
  const match = NOTE_MARKER_LINE_REGEX.exec(line);
  if (!match?.groups?.ts || !match.groups.len) return null;
  const timestamp = match.groups.ts;
  const timestampMs = parseUtcIsoTimestamp(timestamp);
  if (timestampMs === null) return null;
  const length = Number.parseInt(match.groups.len, 10);
  if (!Number.isSafeInteger(length) || length < 0) return null;
  const author = decodeMarkerString(match.groups.author);
  if (author === null) return null;
  const idempotencyKey = decodeMarkerString(match.groups.key);
  if (idempotencyKey === null) return null;
  return {
    timestamp,
    timestampMs,
    ...(author !== undefined ? { author } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    length,
  };
}

function parseLegacyNotesBlock(block: string): ReadonlyArray<ScratchpadNoteEntry> {
  const trimmed = block.trim();
  if (trimmed.length === 0) return [];
  const lines = trimmed.split("\n");
  const entries: Array<ScratchpadNoteEntry> = [];
  let currentLines: Array<string> = [];
  let currentAuthor: string | undefined;
  let activeFence: { readonly char: string; readonly len: number } | null = null;

  const flush = () => {
    const text = currentLines.join("\n").trim();
    if (text.length > 0) {
      entries.push({
        text,
        ...(currentAuthor !== undefined ? { author: currentAuthor } : {}),
        structured: false,
      });
    }
    currentLines = [];
    currentAuthor = undefined;
  };

  for (const line of lines) {
    const fenceMatch = CODE_FENCE_REGEX.exec(line);
    if (fenceMatch?.groups?.fence) {
      const fence = fenceMatch.groups.fence;
      const char = fence[0]!;
      if (activeFence === null) {
        activeFence = { char, len: fence.length };
      } else if (activeFence.char === char && fence.length >= activeFence.len) {
        activeFence = null;
      }
      currentLines.push(line);
      continue;
    }

    if (activeFence === null) {
      const headingMatch = LEGACY_ENTRY_HEADING_REGEX.exec(line);
      if (headingMatch !== null) {
        flush();
        const author = headingMatch.groups?.author?.trim();
        currentAuthor = author && author.length > 0 ? author : undefined;
        currentLines.push(line);
        continue;
      }
    }

    currentLines.push(line);
  }
  flush();
  return entries;
}

function parseChecklistMetadata(raw: string | undefined): ChecklistItemMetadata {
  if (raw === undefined) return {};
  try {
    const decoded: unknown = JSON.parse(raw);
    if (decoded === null || typeof decoded !== "object") return {};
    const metadata = normalizeChecklistMetadata(decoded);
    return validateChecklistMetadata(metadata) === null ? metadata : {};
  } catch {
    return {};
  }
}

function parseCheckboxLine(line: string): ChecklistItemInput | null {
  const checkbox = CHECKBOX_LINE_REGEX.exec(line);
  if (checkbox?.groups?.marker === undefined || checkbox.groups.rest === undefined) {
    return null;
  }
  const explicitId = checkbox.groups.id;
  const ownerSuppressed = checkbox.groups.ownerFlag === "0";
  const claim = decodeMarkerString(checkbox.groups.claim) ?? undefined;
  const rest = checkbox.groups.rest.trim();
  let owner: string | undefined;
  let text = rest;
  if (!ownerSuppressed) {
    const ownerMatch = OWNER_PREFIX_REGEX.exec(rest);
    if (ownerMatch?.groups?.owner !== undefined && ownerMatch.groups.text !== undefined) {
      const trimmedOwner = ownerMatch.groups.owner.trim();
      const trimmedText = ownerMatch.groups.text.trim();
      if (trimmedOwner.length > 0 && trimmedText.length > 0) {
        owner = trimmedOwner;
        text = trimmedText;
      }
    }
  }
  return {
    ...(explicitId !== undefined ? { id: explicitId } : {}),
    text,
    status: markerToStatus(checkbox.groups.marker),
    ...(owner !== undefined ? { owner } : {}),
    ...(claim !== undefined ? { claim } : {}),
    ...parseChecklistMetadata(checkbox.groups.meta),
  };
}

/**
 * Parses `scratchpad.md` or `checklist.md` into structured checklist items,
 * clean visible notes, and parsed note entries (both versioned length-delimited
 * entries and legacy un-delimited Markdown notes).
 */
export function parseScratchpad(markdown: string): ParsedScratchpad {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (normalized.trim().length === 0) {
    return { checklist: [], notes: "", entries: [], rawNotes: "" };
  }

  // First pass detects whether an explicit `## Checklist` heading exists outside structured bodies.
  const hasExplicitChecklistSection = (() => {
    let pos = 0;
    while (pos <= normalized.length) {
      const nl = normalized.indexOf("\n", pos);
      const lineEnd = nl === -1 ? normalized.length : nl;
      const line = normalized.slice(pos, lineEnd);
      const marker = parseNoteMarkerLine(line);
      if (marker !== null && nl !== -1) {
        const bodyStart = nl + 1;
        const bodyEnd = bodyStart + marker.length;
        if (
          bodyEnd <= normalized.length &&
          (bodyEnd === normalized.length || normalized[bodyEnd] === "\n")
        ) {
          pos = bodyEnd === normalized.length ? normalized.length + 1 : bodyEnd + 1;
          continue;
        }
      }
      const h2Match = H2_HEADING_REGEX.exec(line);
      if (h2Match?.groups?.title !== undefined && isChecklistHeading(h2Match.groups.title)) {
        return true;
      }
      if (nl === -1) break;
      pos = nl + 1;
    }
    return false;
  })();

  const checklistRaw: Array<ChecklistItemInput> = [];
  const entries: Array<ScratchpadNoteEntry> = [];
  const rawNoteChunks: Array<string> = [];
  let legacyNoteLines: Array<string> = [];

  const flushLegacyNotes = () => {
    if (legacyNoteLines.length === 0) return;
    const rawBlock = legacyNoteLines.join("\n");
    legacyNoteLines = [];
    if (rawBlock.trim().length === 0) return;
    rawNoteChunks.push(rawBlock.trim());
    entries.push(...parseLegacyNotesBlock(rawBlock));
  };

  let section: "root" | "checklist" | "notes" = "root";
  let pos = 0;
  while (pos <= normalized.length) {
    const nl = normalized.indexOf("\n", pos);
    const lineEnd = nl === -1 ? normalized.length : nl;
    const line = normalized.slice(pos, lineEnd);
    const nextPos = nl === -1 ? normalized.length + 1 : nl + 1;

    if (section === "root" && isTopScratchpadHeading(line)) {
      pos = nextPos;
      continue;
    }

    // Consume length-delimited structured note entries before heading checks so
    // pasted `## Checklist`, `### [Author]`, or marker-like text never splits them.
    if (section !== "checklist") {
      const marker = parseNoteMarkerLine(line);
      if (marker !== null && nl !== -1) {
        const bodyStart = nl + 1;
        const bodyEnd = bodyStart + marker.length;
        if (
          bodyEnd <= normalized.length &&
          (bodyEnd === normalized.length || normalized[bodyEnd] === "\n")
        ) {
          flushLegacyNotes();
          section = "notes";
          const body = normalized.slice(bodyStart, bodyEnd);
          rawNoteChunks.push(`${line}\n${body}`);
          entries.push({
            text: body,
            timestamp: marker.timestamp,
            timestampMs: marker.timestampMs,
            ...(marker.author !== undefined ? { author: marker.author } : {}),
            ...(marker.idempotencyKey !== undefined
              ? { idempotencyKey: marker.idempotencyKey }
              : {}),
            structured: true,
          });
          pos = bodyEnd === normalized.length ? normalized.length + 1 : bodyEnd + 1;
          continue;
        }
      }
    }

    const h2Match = H2_HEADING_REGEX.exec(line);
    if (h2Match?.groups?.title !== undefined) {
      const title = h2Match.groups.title;
      if (isChecklistHeading(title)) {
        flushLegacyNotes();
        section = "checklist";
        pos = nextPos;
        continue;
      }
      if (isNotesHeading(title)) {
        section = "notes";
        pos = nextPos;
        continue;
      }
      section = "notes";
      legacyNoteLines.push(line);
      pos = nextPos;
      continue;
    }

    if (section === "checklist" || (!hasExplicitChecklistSection && section === "root")) {
      const checkbox = parseCheckboxLine(line);
      if (checkbox !== null) {
        checklistRaw.push(checkbox);
        pos = nextPos;
        continue;
      }
      if (section === "checklist" && line.trim().length === 0) {
        pos = nextPos;
        continue;
      }
      const heading = HEADING_LINE_REGEX.exec(line);
      if (section === "checklist" && heading !== null) {
        section = "notes";
      }
    }

    if (section !== "checklist") {
      legacyNoteLines.push(line);
    }
    pos = nextPos;
  }

  flushLegacyNotes();

  const notes = entries.map((entry) => entry.text).join("\n\n");
  const rawNotes = rawNoteChunks.join("\n\n");

  return {
    checklist: normalizeChecklistItems(checklistRaw),
    notes,
    entries,
    rawNotes,
  };
}

function serializeChecklistLine(item: ChecklistItem): string {
  const marker = statusToMarker(item.status);
  const needsOwnerSuppression = item.owner === undefined && OWNER_PREFIX_REGEX.test(item.text);
  const metadata = JSON.stringify(normalizeChecklistMetadata(item))
    .replaceAll("-", "\\u002d")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  const ownerFlag = needsOwnerSuppression ? " owner=0" : "";
  const claimAttribute = item.claim ? ` claim=${encodeMarkerString(item.claim)}` : "";
  const metaAttribute = metadata === "{}" ? "" : " meta=" + metadata;
  const idComment =
    "<!-- ec-item:v1 id=" + item.id + ownerFlag + claimAttribute + metaAttribute + " -->";
  const ownerPrefix = item.owner ? `[${item.owner}] ` : "";
  return `- [${marker}] ${idComment} ${ownerPrefix}${item.text}`;
}

export function serializeScratchpad(input: {
  readonly checklist: ReadonlyArray<ChecklistItemInput>;
  readonly notes: string;
}): string {
  const checklist = normalizeChecklistItems(input.checklist);
  const normalizedNotes = input.notes.replace(/\r\n/g, "\n");
  const notes = normalizedNotes.includes("<!-- ec-note:v1 ")
    ? normalizedNotes.replace(/^\s+/, "")
    : normalizedNotes.trim();
  if (checklist.length === 0 && notes.trim().length === 0) {
    return "";
  }

  const sections: Array<string> = ["# Scratchpad"];
  if (checklist.length > 0) {
    const itemLines = checklist.map(serializeChecklistLine);
    sections.push(`## Checklist\n\n${itemLines.join("\n")}`);
  }
  if (notes.trim().length > 0) {
    sections.push(`## Notes\n\n${notes}`);
  }
  return `${sections.join("\n\n")}\n`;
}

export function appendScratchpadNote(
  existingMarkdown: string,
  input: {
    readonly note: string;
    readonly author?: string | undefined;
    readonly heading?: string | undefined;
    readonly timestamp?: string | undefined;
    readonly idempotencyKey?: string | undefined;
    readonly preserveVerbatim?: boolean | undefined;
  },
): ParsedScratchpad & { readonly content: string } {
  const parsed = parseScratchpad(existingMarkdown);
  const normalizedNote = input.note.replace(/\r\n/g, "\n");
  const bodyNote = input.preserveVerbatim ? normalizedNote : normalizedNote.trim();
  if (normalizedNote.trim().length === 0) {
    const content = serializeScratchpad({
      checklist: parsed.checklist,
      notes: parsed.rawNotes,
    });
    return { ...parsed, content };
  }

  const author = input.author?.trim();
  const heading = input.heading?.trim();
  const idempotencyKey = input.idempotencyKey?.trim();
  const headerPrefix =
    author && heading
      ? `### [${author}] ${heading}`
      : author
        ? `### [${author}]`
        : heading
          ? `### ${heading}`
          : null;
  const formattedEntry = headerPrefix ? `${headerPrefix}\n${bodyNote}` : bodyNote;

  const timestamp = input.timestamp?.trim();
  const timestampMs = timestamp !== undefined ? parseUtcIsoTimestamp(timestamp) : null;
  const serializedEntry =
    timestamp !== undefined && timestampMs !== null
      ? `<!-- ec-note:v1 ts=${timestamp}${author ? ` author=${encodeMarkerString(author)}` : ""}${idempotencyKey ? ` key=${encodeMarkerString(idempotencyKey)}` : ""} len=${formattedEntry.length} -->\n${formattedEntry}`
      : formattedEntry;

  const nextRawNotes =
    parsed.rawNotes.length > 0 ? `${parsed.rawNotes}\n\n${serializedEntry}` : serializedEntry;
  const content = serializeScratchpad({
    checklist: parsed.checklist,
    notes: nextRawNotes,
  });
  const reparsed = parseScratchpad(content);
  return {
    ...reparsed,
    content,
  };
}

export function readScratchpadNotes(
  markdown: string,
  options: ReadScratchpadNotesOptions = {},
): ReadScratchpadNotesResult {
  const parsed = parseScratchpad(markdown);
  const limit = options.limit ?? DEFAULT_SCRATCHPAD_READ_LIMIT;
  const maxBytes = options.maxBytes ?? DEFAULT_SCRATCHPAD_READ_MAX_BYTES;
  const authorFilter = options.author?.trim().toLowerCase();
  const sinceMs = options.since !== undefined ? parseUtcIsoTimestamp(options.since) : null;

  const matched = parsed.entries.filter((entry) => {
    if (authorFilter !== undefined && authorFilter.length > 0) {
      if (entry.author === undefined || entry.author.trim().toLowerCase() !== authorFilter) {
        return false;
      }
    }
    if (sinceMs !== null) {
      if (entry.timestampMs === undefined || entry.timestampMs <= sinceMs) {
        return false;
      }
    }
    return true;
  });

  const limitTruncated = matched.length > limit;
  const tailEntries = limitTruncated ? matched.slice(-limit) : matched;

  const selectedReversed: Array<ScratchpadNoteEntry> = [];
  let usedBytes = 0;
  let byteTruncated = false;

  for (let i = tailEntries.length - 1; i >= 0; i -= 1) {
    const entry = tailEntries[i]!;
    const entryBytes = utf8ByteLength(entry.text);
    if (selectedReversed.length === 0) {
      if (entryBytes <= maxBytes) {
        selectedReversed.push(entry);
        usedBytes = entryBytes;
      } else {
        selectedReversed.push({
          ...entry,
          text: utf8TailSlice(entry.text, maxBytes),
        });
        byteTruncated = true;
        break;
      }
    } else if (usedBytes + 2 + entryBytes <= maxBytes) {
      selectedReversed.push(entry);
      usedBytes += 2 + entryBytes;
    } else {
      byteTruncated = true;
      break;
    }
  }

  const selected = selectedReversed.reverse();
  return {
    notes: selected.map((entry) => entry.text).join("\n\n"),
    entries: selected,
    truncated: limitTruncated || byteTruncated,
  };
}

export function addChecklistItem(
  existingItems: ReadonlyArray<ChecklistItem>,
  input: ChecklistItemInput,
):
  | {
      readonly ok: true;
      readonly items: ReadonlyArray<ChecklistItem>;
      readonly item: ChecklistItem;
    }
  | { readonly ok: false; readonly error: string } {
  const textError = validateChecklistItemText(input.text);
  if (textError !== null) return { ok: false, error: textError };
  if (input.owner !== undefined) {
    const ownerError = validateChecklistItemOwner(input.owner);
    if (ownerError !== null) return { ok: false, error: ownerError };
  }
  const existingIds = new Set(existingItems.map((item) => item.id));
  let id: string;
  if (input.id !== undefined) {
    const trimmedId = input.id.trim();
    if (!isValidChecklistItemId(trimmedId)) {
      return { ok: false, error: `Invalid checklist item id '${input.id}'.` };
    }
    if (existingIds.has(trimmedId)) {
      return { ok: false, error: `Checklist item id '${trimmedId}' already exists.` };
    }
    id = trimmedId;
  } else {
    id = generateChecklistItemId(existingIds);
  }
  const trimmedOwner = input.owner?.trim();
  const trimmedClaim = input.claim?.trim();
  const item: ChecklistItem = {
    id,
    text: input.text.trim(),
    status: input.status ?? "pending",
    ...(trimmedOwner ? { owner: trimmedOwner } : {}),
    ...(trimmedClaim ? { claim: trimmedClaim } : {}),
    ...normalizeChecklistMetadata(input),
  };
  const items = [...existingItems, item];
  const validationError = validateChecklistMetadata(item) ?? validateChecklistDependencies(items);
  if (validationError !== null) return { ok: false, error: validationError };
  return {
    ok: true,
    items,
    item,
  };
}

export function patchChecklistItem(
  existingItems: ReadonlyArray<ChecklistItem>,
  input: ChecklistItemPatch & { readonly id: string },
):
  | {
      readonly ok: true;
      readonly items: ReadonlyArray<ChecklistItem>;
      readonly item: ChecklistItem;
    }
  | { readonly ok: false; readonly reason: "not_found" | "invalid"; readonly error: string } {
  const targetId = input.id.trim();
  if (targetId.length === 0) {
    return {
      ok: false,
      reason: "invalid",
      error: "Pass a non-empty exact 'id' when calling ec_checklist with action 'update_item'.",
    };
  }
  const matchedIndex = existingItems.findIndex((item) => item.id === targetId);
  if (matchedIndex === -1) {
    return {
      ok: false,
      reason: "not_found",
      error: `No checklist item matched id '${targetId}'. Call ec_checklist with action 'read' to inspect item ids.`,
    };
  }
  if (input.text !== undefined) {
    const textError = validateChecklistItemText(input.text);
    if (textError !== null) return { ok: false, reason: "invalid", error: textError };
  }
  if (input.owner !== undefined) {
    const ownerError = validateChecklistItemOwner(input.owner);
    if (ownerError !== null) return { ok: false, reason: "invalid", error: ownerError };
  }

  const previous = existingItems[matchedIndex]!;
  const owner = input.owner?.trim() ?? previous.owner;
  const nextStatus = input.status ?? previous.status;
  const claim =
    input.claim === null
      ? undefined
      : input.claim !== undefined
        ? input.claim.trim() || undefined
        : nextStatus === "in_progress"
          ? previous.claim
          : undefined;
  const item: ChecklistItem = {
    id: previous.id,
    text: input.text?.trim() ?? previous.text,
    status: nextStatus,
    ...(owner ? { owner } : {}),
    ...(claim ? { claim } : {}),
    ...normalizeChecklistMetadata(input, previous),
  };
  const items = [...existingItems];
  items[matchedIndex] = item;
  const validationError = validateChecklistMetadata(item) ?? validateChecklistDependencies(items);
  if (validationError !== null) return { ok: false, reason: "invalid", error: validationError };

  return {
    ok: true,
    items,
    item,
  };
}

export function removeChecklistItem(
  existingItems: ReadonlyArray<ChecklistItem>,
  id: string,
):
  | { readonly ok: true; readonly items: ReadonlyArray<ChecklistItem> }
  | { readonly ok: false; readonly reason: "not_found" | "invalid"; readonly error: string } {
  const targetId = id.trim();
  if (targetId.length === 0) {
    return {
      ok: false,
      reason: "invalid",
      error: "Pass a non-empty exact 'id' when calling ec_checklist with action 'remove_item'.",
    };
  }
  const matchedIndex = existingItems.findIndex((item) => item.id === targetId);
  if (matchedIndex === -1) {
    return {
      ok: false,
      reason: "not_found",
      error: `No checklist item matched id '${targetId}'. Call ec_checklist with action 'read' to inspect item ids.`,
    };
  }
  return {
    ok: true,
    items: [...existingItems.slice(0, matchedIndex), ...existingItems.slice(matchedIndex + 1)],
  };
}

export type UpdateChecklistItemResult = {
  readonly items: ReadonlyArray<ChecklistItem>;
  readonly matched: boolean;
  readonly reason?: "missing_selector" | "not_found" | "ambiguous" | "invalid" | undefined;
  readonly error?: string | undefined;
  readonly matchingIds?: ReadonlyArray<string> | undefined;
};

export function updateChecklistItem(
  existingItems: ReadonlyArray<ChecklistItem>,
  input: ChecklistItemPatch,
): UpdateChecklistItemResult {
  const hasExplicitId = input.id !== undefined && input.id.trim().length > 0;
  const targetKey = (hasExplicitId ? input.id : input.text)?.trim() ?? "";
  if (targetKey.length === 0) {
    return {
      items: existingItems,
      matched: false,
      reason: "missing_selector",
      error: "Pass 'id' or 'text' when calling ec_checklist with action 'update'.",
    };
  }

  let matchedIndex = existingItems.findIndex((item) => item.id === targetKey);
  if (matchedIndex === -1) {
    const lowerTarget = targetKey.toLowerCase();
    const exactMatches = existingItems
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.text.toLowerCase() === lowerTarget);
    if (exactMatches.length === 1) {
      matchedIndex = exactMatches[0]!.index;
    } else if (exactMatches.length > 1) {
      const matchingIds = exactMatches.map(({ item }) => item.id);
      return {
        items: existingItems,
        matched: false,
        reason: "ambiguous",
        matchingIds,
        error: `Ambiguous checklist selector '${targetKey}' matched multiple items (${matchingIds.join(", ")}). Pass an exact 'id' instead.`,
      };
    } else {
      const substringMatches = existingItems
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item.text.toLowerCase().includes(lowerTarget));
      if (substringMatches.length === 1) {
        matchedIndex = substringMatches[0]!.index;
      } else if (substringMatches.length > 1) {
        const matchingIds = substringMatches.map(({ item }) => item.id);
        return {
          items: existingItems,
          matched: false,
          reason: "ambiguous",
          matchingIds,
          error: `Ambiguous checklist selector '${targetKey}' matched multiple items (${matchingIds.join(", ")}). Pass an exact 'id' instead.`,
        };
      }
    }
  }

  if (matchedIndex === -1) {
    return {
      items: existingItems,
      matched: false,
      reason: "not_found",
      error: `No checklist item matched '${targetKey}'. Call ec_checklist with action 'read' to inspect item ids.`,
    };
  }

  const patched = patchChecklistItem(existingItems, {
    ...input,
    id: existingItems[matchedIndex]!.id,
    text: hasExplicitId ? input.text : undefined,
  });
  return patched.ok
    ? { items: patched.items, matched: true }
    : { items: existingItems, matched: false, reason: patched.reason, error: patched.error };
}
