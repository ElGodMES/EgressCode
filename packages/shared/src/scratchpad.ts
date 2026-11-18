export const SCRATCHPAD_FILE_NAME = "scratchpad.md";

export type ChecklistItemStatus = "pending" | "in_progress" | "completed";

export interface ChecklistItem {
  readonly id: string;
  readonly text: string;
  readonly status: ChecklistItemStatus;
  readonly owner?: string | undefined;
}

export interface ChecklistItemInput {
  readonly id?: string | undefined;
  readonly text: string;
  readonly status?: ChecklistItemStatus | undefined;
  readonly owner?: string | undefined;
}

export interface ParsedScratchpad {
  readonly checklist: ReadonlyArray<ChecklistItem>;
  readonly notes: string;
}

const CHECKBOX_LINE_REGEX =
  /^\s*[-*]\s+\[(?<marker>[ xX/~-])\]\s+(?:\[(?<owner>[^\]\r\n]{1,48})\]\s+)?(?<text>.+?)\s*$/u;

const HEADING_LINE_REGEX = /^#{1,3}\s+(?<title>.+?)\s*$/u;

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
 * Ensures sequential 1-based string IDs ("1", "2", ...) and enforces that at most
 * one item is `in_progress` at a time (keeping the last `in_progress` item active).
 */
export function normalizeChecklistItems(
  items: ReadonlyArray<ChecklistItemInput>,
  preferredInProgressIndex?: number,
): ReadonlyArray<ChecklistItem> {
  const cleaned = items
    .map((item) => {
      const text = item.text.trim();
      const owner = item.owner?.trim();
      return {
        text,
        status: item.status ?? ("pending" as const),
        ...(owner ? { owner } : {}),
      };
    })
    .filter((item) => item.text.length > 0);

  let activeIndex = -1;
  if (
    preferredInProgressIndex !== undefined &&
    preferredInProgressIndex >= 0 &&
    preferredInProgressIndex < cleaned.length &&
    cleaned[preferredInProgressIndex]?.status === "in_progress"
  ) {
    activeIndex = preferredInProgressIndex;
  } else {
    for (let i = cleaned.length - 1; i >= 0; i -= 1) {
      if (cleaned[i]?.status === "in_progress") {
        activeIndex = i;
        break;
      }
    }
  }

  return cleaned.map((item, index) => ({
    id: String(index + 1),
    text: item.text,
    status: item.status === "in_progress" && index !== activeIndex ? "pending" : item.status,
    ...(item.owner ? { owner: item.owner } : {}),
  }));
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

/**
 * Parses `scratchpad.md` into structured checklist items and freeform markdown notes.
 * Preserves existing markdown notes written either via MCP or directly on disk.
 */
export function parseScratchpad(markdown: string): ParsedScratchpad {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (normalized.trim().length === 0) {
    return { checklist: [], notes: "" };
  }

  const lines = normalized.split("\n");
  const checklistRaw: Array<ChecklistItemInput> = [];
  const noteLines: Array<string> = [];

  const hasExplicitChecklistSection = lines.some((line) => {
    const match = /^##\s+(?<title>.+?)\s*$/u.exec(line);
    return match?.groups?.title !== undefined && isChecklistHeading(match.groups.title);
  });

  let section: "root" | "checklist" | "notes" = "root";
  for (const line of lines) {
    if (section === "root" && isTopScratchpadHeading(line)) {
      continue;
    }
    const h2Match = /^##\s+(?<title>.+?)\s*$/u.exec(line);
    if (h2Match?.groups?.title !== undefined) {
      const title = h2Match.groups.title;
      if (isChecklistHeading(title)) {
        section = "checklist";
        continue;
      }
      if (isNotesHeading(title)) {
        section = "notes";
        continue;
      }
      section = "notes";
      noteLines.push(line);
      continue;
    }

    if (section === "checklist" || (!hasExplicitChecklistSection && section === "root")) {
      const checkbox = CHECKBOX_LINE_REGEX.exec(line);
      if (checkbox?.groups?.marker !== undefined && checkbox.groups.text !== undefined) {
        const owner = checkbox.groups.owner?.trim();
        checklistRaw.push({
          text: checkbox.groups.text.trim(),
          status: markerToStatus(checkbox.groups.marker),
          ...(owner ? { owner } : {}),
        });
        continue;
      }
      if (section === "checklist" && line.trim().length === 0) {
        continue;
      }
      const heading = HEADING_LINE_REGEX.exec(line);
      if (section === "checklist" && heading !== null) {
        section = "notes";
      }
    }

    if (section !== "checklist") {
      noteLines.push(line);
    }
  }

  return {
    checklist: normalizeChecklistItems(checklistRaw),
    notes: noteLines.join("\n").trim(),
  };
}

export function serializeScratchpad(input: {
  readonly checklist: ReadonlyArray<ChecklistItemInput>;
  readonly notes: string;
}): string {
  const checklist = normalizeChecklistItems(input.checklist);
  const notes = input.notes.replace(/\r\n/g, "\n").trim();
  if (checklist.length === 0 && notes.length === 0) {
    return "";
  }

  const sections: Array<string> = ["# Scratchpad"];
  if (checklist.length > 0) {
    const itemLines = checklist.map((item) => {
      const marker = statusToMarker(item.status);
      const ownerPrefix = item.owner ? `[${item.owner}] ` : "";
      return `- [${marker}] ${ownerPrefix}${item.text}`;
    });
    sections.push(`## Checklist\n\n${itemLines.join("\n")}`);
  }
  if (notes.length > 0) {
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
  },
): ParsedScratchpad & { readonly content: string } {
  const parsed = parseScratchpad(existingMarkdown);
  const trimmedNote = input.note.replace(/\r\n/g, "\n").trim();
  if (trimmedNote.length === 0) {
    const content = serializeScratchpad(parsed);
    return { ...parsed, content };
  }

  const author = input.author?.trim();
  const heading = input.heading?.trim();
  const headerPrefix =
    author && heading
      ? `### [${author}] ${heading}`
      : author
        ? `### [${author}]`
        : heading
          ? `### ${heading}`
          : null;
  const formattedEntry = headerPrefix ? `${headerPrefix}\n${trimmedNote}` : trimmedNote;
  const nextNotes =
    parsed.notes.length > 0 ? `${parsed.notes}\n\n${formattedEntry}` : formattedEntry;
  const nextChecklist = parsed.checklist;
  const content = serializeScratchpad({ checklist: nextChecklist, notes: nextNotes });
  return {
    checklist: nextChecklist,
    notes: nextNotes,
    content,
  };
}

export function updateChecklistItem(
  existingItems: ReadonlyArray<ChecklistItem>,
  input: {
    readonly id?: string | undefined;
    readonly text?: string | undefined;
    readonly status?: ChecklistItemStatus | undefined;
    readonly owner?: string | undefined;
  },
): { readonly items: ReadonlyArray<ChecklistItem>; readonly matched: boolean } {
  const targetKey = input.id?.trim() ?? input.text?.trim() ?? "";
  if (targetKey.length === 0) {
    return { items: existingItems, matched: false };
  }
  const lowerTarget = targetKey.toLowerCase();
  let matchedIndex = existingItems.findIndex((item) => item.id === targetKey);
  if (matchedIndex === -1) {
    matchedIndex = existingItems.findIndex((item) => item.text.toLowerCase() === lowerTarget);
  }
  if (matchedIndex === -1) {
    matchedIndex = existingItems.findIndex((item) => item.text.toLowerCase().includes(lowerTarget));
  }
  if (matchedIndex === -1) {
    return { items: existingItems, matched: false };
  }

  const updated = existingItems.map((item, index) => {
    if (index !== matchedIndex) return item;
    const nextText =
      input.text !== undefined && input.id !== undefined ? input.text.trim() : item.text;
    const nextOwner = input.owner !== undefined ? input.owner.trim() : item.owner;
    return {
      ...item,
      text: nextText.length > 0 ? nextText : item.text,
      status: input.status ?? item.status,
      ...(nextOwner ? { owner: nextOwner } : {}),
    };
  });

  return {
    items: normalizeChecklistItems(updated, matchedIndex),
    matched: true,
  };
}
