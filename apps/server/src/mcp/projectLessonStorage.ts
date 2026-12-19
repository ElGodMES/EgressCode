import {
  LessonRole,
  LessonSeverity,
  normalizeSimMemoryPath,
  normalizeSimMemoryRoles,
  type ProjectId,
  type ProviderInstanceId,
  SIM_MEMORY_MAX_PATH_LENGTH,
  SIM_MEMORY_MAX_PATHS,
  SimInjectionPolicy,
  SimMemoryStatus,
} from "@egresscode/contracts";
import {
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@egresscode/shared/path";
import { diffArrays } from "diff";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

export const LESSON_SEED_PATH = ".agents/lessons.md";
export const MAX_LESSON_PATHS = SIM_MEMORY_MAX_PATHS;
export const MAX_LESSON_PATH_LENGTH = SIM_MEMORY_MAX_PATH_LENGTH;

export type { LessonRole, LessonSeverity };

export interface LessonTags {
  readonly roles?: ReadonlyArray<LessonRole>;
  readonly paths?: ReadonlyArray<string>;
  readonly severity?: LessonSeverity;
}

export type LessonMetadataRecord = Readonly<Record<string, unknown>>;

export interface LessonSimMetadata {
  readonly rootCause?: string;
  readonly rationale?: string;
  readonly predicted?: string;
  readonly observed?: string;
  readonly model?: string;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly domain?: string;
  readonly problemGroup?: string;
  readonly status?: SimMemoryStatus;
  readonly revision?: number;
  readonly supersedesId?: string;
  readonly simId?: string;
  readonly suppressed?: boolean;
  readonly injectionPolicy?: SimInjectionPolicy;
}

export const isLessonRole = Schema.is(LessonRole);
const isLessonSeverity = Schema.is(LessonSeverity);
const isSimMemoryStatus = Schema.is(SimMemoryStatus);
const decodeSimInjectionPolicy = Schema.decodeUnknownOption(SimInjectionPolicy);

const CORE_LESSON_METADATA_KEYS = new Set([
  "updatedAt",
  "occurrences",
  "roles",
  "paths",
  "severity",
]);
const FORBIDDEN_METADATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const LESSON_DATE_HEADING = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/;
const ATX_HEADING_CONTENT = /^#{1,6}(?:[ \t]|$)/;

const TOP_BULLET = /^[-*]\s+(.+)$/;
const EXPLICIT_ID_BULLET = /^(?:\[([^\]\s]+)\]|([0-9a-f]{8}))\s+(.+)$/i;
const STORED_EXPLICIT_ID_BULLET = /^[-*]\s+(?:\[([^\]\s]+)\]|([0-9a-f]{8}))\s+(.+)$/i;
const STORED_V1_ENCODED_BULLET = /^[-*]\s+\[([^\]\s]+)[ \t]+ec:v1\]\s+(.+)$/i;
const PROJECT_LESSON_HEX_ID = /^[0-9a-f]{8}$/i;
const FENCE_OPEN_MARKER = /^(`{3,}|~{3,})(.*)$/;
const THEMATIC_BREAK_CONTENT = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST_ITEM_MARKER = /^([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const HTML_BLOCK_TYPE_1_START = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const HTML_BLOCK_TYPE_1_END = /<\/(?:pre|script|style|textarea)>/i;
const HTML_BLOCK_TYPE_4_START = /^<![A-Za-z]/;
const HTML_BLOCK_TYPE_6_START =
  /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|$|\/?>)/i;
const HTML_BLOCK_TYPE_7_OPEN =
  /^<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>[ \t]*$/;
const HTML_BLOCK_TYPE_7_CLOSE = /^<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>[ \t]*$/;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const utf8Encoder = new TextEncoder();

export const normalizeProjectLessonId = (id: string): string =>
  PROJECT_LESSON_HEX_ID.test(id) ? id.toLowerCase() : id;

export const normalizeLessonText = (text: string): string => text.trim().replace(/\s+/g, " ");

export const sha256HexBytes = (bytes: Uint8Array): string => {
  const bitLen = bytes.length * 8;
  const paddedLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
};

export const sha256Hex = (value: string): string => sha256HexBytes(utf8Encoder.encode(value));

export const foldCaseInsensitivePathSegment = (segment: string): string => {
  // Fold ASCII A-Z only; physical non-ASCII aliases resolve through filesystem directory entries.
  let out = "";
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : segment[i]!;
  }
  return out;
};

export const lessonIdForText = (normalized: string): string => sha256Hex(normalized).slice(0, 8);

export function normalizeLessonRoles(roles: ReadonlyArray<LessonRole>) {
  return normalizeSimMemoryRoles(roles);
}

export function normalizeLessonPath(path: string): string | undefined {
  return normalizeSimMemoryPath(path);
}

export function parseLessonTags(record: Record<string, unknown>): LessonTags {
  const roles = Array.isArray(record.roles)
    ? normalizeLessonRoles(record.roles.filter(isLessonRole))
    : [];
  const paths = Array.isArray(record.paths)
    ? [
        ...new Set(
          record.paths.flatMap((value: unknown) => {
            const normalized = typeof value === "string" ? normalizeLessonPath(value) : undefined;
            return normalized === undefined ? [] : [normalized];
          }),
        ),
      ].slice(0, MAX_LESSON_PATHS)
    : [];
  return {
    ...(roles.length > 0 ? { roles } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(isLessonSeverity(record.severity) ? { severity: record.severity } : {}),
  };
}

function sanitizeMetadataRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (FORBIDDEN_METADATA_KEYS.has(key) || value === undefined) continue;
    out[key] = value;
  }
  return out;
}

export function parseLessonMetadata(line: string): Record<string, unknown> | undefined {
  const match = /^\s*<!--\s*ec_lesson:\s*(\{.*\})\s*-->\s*$/.exec(line);
  if (match === null) return undefined;
  const rawJson = match[1]!;
  if (rawJson.includes("-->")) return undefined;
  try {
    const record: unknown = JSON.parse(rawJson);
    return typeof record === "object" && record !== null && !Array.isArray(record)
      ? sanitizeMetadataRecord(record as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractExtraLessonMetadata(
  record: LessonMetadataRecord | undefined,
): LessonMetadataRecord | undefined {
  if (record === undefined) return undefined;
  const extra: Record<string, unknown> = {};
  let hasKeys = false;
  for (const [key, value] of Object.entries(record)) {
    if (CORE_LESSON_METADATA_KEYS.has(key) || FORBIDDEN_METADATA_KEYS.has(key)) continue;
    if (value === undefined) continue;
    extra[key] = value;
    hasKeys = true;
  }
  return hasKeys ? extra : undefined;
}

export function mergeLessonExtraMetadata(
  existing?: LessonMetadataRecord,
  patch?: LessonMetadataRecord,
): LessonMetadataRecord | undefined {
  const merged: Record<string, unknown> = {};
  if (existing !== undefined) {
    for (const [key, value] of Object.entries(existing)) {
      if (CORE_LESSON_METADATA_KEYS.has(key) || FORBIDDEN_METADATA_KEYS.has(key)) continue;
      if (value === undefined) continue;
      merged[key] = value;
    }
  }
  if (patch !== undefined) {
    for (const [key, value] of Object.entries(patch)) {
      if (CORE_LESSON_METADATA_KEYS.has(key) || FORBIDDEN_METADATA_KEYS.has(key)) continue;
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

const optionalNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export function parseLessonSimMetadata(
  record: LessonMetadataRecord | undefined,
): LessonSimMetadata {
  if (record === undefined) return {};
  const rootCause = optionalNonEmptyString(record.rootCause);
  const rationale = optionalNonEmptyString(record.rationale);
  const predicted = optionalNonEmptyString(record.predicted);
  const observed = optionalNonEmptyString(record.observed);
  const model = optionalNonEmptyString(record.model);
  const providerInstanceId = optionalNonEmptyString(record.providerInstanceId) as
    | ProviderInstanceId
    | undefined;
  const domain = optionalNonEmptyString(record.domain);
  const problemGroup = optionalNonEmptyString(record.problemGroup);
  const status = isSimMemoryStatus(record.status) ? record.status : undefined;
  const revision =
    typeof record.revision === "number" &&
    Number.isSafeInteger(record.revision) &&
    record.revision >= 1
      ? record.revision
      : undefined;
  const supersedesId = optionalNonEmptyString(record.supersedesId);
  const simId = optionalNonEmptyString(record.simId);
  const suppressed = typeof record.suppressed === "boolean" ? record.suppressed : undefined;
  const decodedPolicy =
    record.injectionPolicy === undefined
      ? Option.none()
      : decodeSimInjectionPolicy(record.injectionPolicy);
  const injectionPolicy: SimInjectionPolicy | undefined = Option.isSome(decodedPolicy)
    ? {
        status: decodedPolicy.value.status,
        ...(decodedPolicy.value.providers !== undefined
          ? { providers: decodedPolicy.value.providers }
          : {}),
        ...(decodedPolicy.value.evidence !== undefined
          ? { evidence: decodedPolicy.value.evidence }
          : {}),
        ...(decodedPolicy.value.lastVerified !== undefined
          ? { lastVerified: decodedPolicy.value.lastVerified }
          : {}),
        ...(decodedPolicy.value.verifiedRevision !== undefined
          ? { verifiedRevision: decodedPolicy.value.verifiedRevision }
          : {}),
      }
    : undefined;
  return {
    ...(rootCause !== undefined ? { rootCause } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
    ...(predicted !== undefined ? { predicted } : {}),
    ...(observed !== undefined ? { observed } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(problemGroup !== undefined ? { problemGroup } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(supersedesId !== undefined ? { supersedesId } : {}),
    ...(simId !== undefined ? { simId } : {}),
    ...(suppressed !== undefined ? { suppressed } : {}),
    ...(injectionPolicy !== undefined ? { injectionPolicy } : {}),
  };
}

export function lessonMatchesRole(lesson: LessonTags, role: LessonRole | undefined) {
  return role === undefined || !lesson.roles?.length || lesson.roles.includes(role);
}

export function lessonSeverityRank(severity: LessonSeverity | undefined) {
  return severity === "high" ? 3 : severity === "low" ? 1 : 2;
}

function matchesPathSegment(pattern: string, value: string) {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === value;
  const start = parts[0]!;
  const end = parts.at(-1)!;
  if (!value.startsWith(start) || !value.endsWith(end)) return false;
  let offset = start.length;
  const endOffset = value.length - end.length;
  for (const part of parts.slice(1, -1)) {
    const found = value.indexOf(part, offset);
    if (found === -1) return false;
    offset = found + part.length;
  }
  return offset <= endOffset;
}

function matchesPathPrefix(pattern: ReadonlyArray<string>, path: ReadonlyArray<string>) {
  const firstWildcard = pattern.findIndex((segment) => segment.includes("*"));
  if (firstWildcard === -1) {
    const length = Math.min(pattern.length, path.length);
    return pattern.slice(0, length).every((segment, index) => segment === path[index]);
  }
  // A directory above the glob is relevant, but consuming the path with ** cannot bypass its suffix.
  if (path.length <= firstWildcard && path.every((segment, index) => segment === pattern[index])) {
    return true;
  }
  let positions = new Set([0]);
  for (const segment of pattern) {
    if (segment === "**") {
      const first = positions.values().next().value!;
      positions = new Set(
        Array.from({ length: path.length - first + 1 }, (_, index) => first + index),
      );
    } else {
      positions = new Set(
        [...positions].flatMap((index) =>
          index < path.length && matchesPathSegment(segment, path[index]!) ? [index + 1] : [],
        ),
      );
    }
    if (positions.size === 0) return false;
  }
  return true;
}

export function lessonMatchesPaths(lesson: LessonTags, paths: Iterable<string>) {
  if (!lesson.paths?.length) return false;
  const candidates = [...paths].map((path) => path.toLowerCase().split("/"));
  return lesson.paths.some((path) => {
    const pattern = path.toLowerCase().split("/");
    return candidates.some(
      (candidate) =>
        matchesPathPrefix(pattern, candidate) ||
        (candidate.some((segment) => segment.includes("*")) &&
          matchesPathPrefix(candidate, pattern)),
    );
  });
}

function mergeParsedMetadataRecords(
  records: ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  if (records.length === 0) return undefined;
  const merged: Record<string, unknown> = {};
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      if (FORBIDDEN_METADATA_KEYS.has(key) || value === undefined) continue;
      merged[key] = value;
    }
  }
  return merged;
}

interface LineCursor {
  readonly line: string;
  readonly offset: number;
  readonly col: number;
  readonly pendingSpaces: number;
}

type ContainerMarker =
  | {
      readonly kind: "list_item";
      readonly relativeContentIndent: number;
      hasContent: boolean;
      readonly startLine: number;
    }
  | {
      readonly kind: "blockquote";
      readonly startLine: number;
    };

type ContainerFrame = ContainerMarker & { readonly blockquoteDepth: number };

function openContainer(containers: ContainerFrame[], marker: ContainerMarker): void {
  markListItemContent(containers);
  const parentDepth = containers.at(-1)?.blockquoteDepth ?? 0;
  const blockquoteDepth = marker.kind === "blockquote" ? parentDepth + 1 : parentDepth;
  containers.push({ ...marker, blockquoteDepth });
}

function markListItemContent(containers: ReadonlyArray<ContainerFrame>): void {
  // Opening a child gives its parent content, so only the innermost frame can still be empty.
  const parent = containers.at(-1);
  if (parent?.kind === "list_item") parent.hasContent = true;
}

interface ActiveFence {
  readonly char: "`" | "~";
  readonly len: number;
  readonly containerDepth: number;
  readonly startLine: number;
}

type HtmlBlockType = 1 | 3 | 4 | 5 | 6 | 7;

interface ActiveHtmlBlock {
  readonly htmlType: HtmlBlockType;
  readonly containerDepth: number;
  readonly startLine: number;
}

interface CommentCloseTarget {
  readonly lineIndex: number;
  readonly closeOffset: number;
}

interface ActiveComment {
  readonly mode: "block" | "inline";
  readonly containerDepth: number;
  readonly startLine: number;
  readonly targetClose: CommentCloseTarget | null;
}

type LineBlockKind =
  | "blank"
  | "fence_open"
  | "fence_body"
  | "fence_close"
  | "indented_code"
  | "html_block"
  | "html_comment_block"
  | "comment_continuation"
  | "heading"
  | "thematic_break"
  | "container_only"
  | "paragraph";

interface InlineCommentSpan {
  readonly start: number;
  readonly end: number;
}

interface LineLexicalInfo {
  closedInlineComments?: InlineCommentSpan[];
  kind: LineBlockKind;
  opaque: boolean;
  containerDepth: number;
  topListItemStartLine: number | null;
  insideBlockquote: boolean;
  commentOpenOffset: number | null;
  commentCloseOffset: number | null;
  commentBoundedToContainer: boolean;
  requiresBlankLineAfter: boolean;
}

export interface UnclosedCommentOpener {
  readonly lineIndex: number;
  readonly offset: number;
  readonly boundedToContainer: boolean;
  readonly commentContinuationEndLine: number | null;
}

interface DocumentLexicalState {
  readonly lines: ReadonlyArray<LineLexicalInfo>;
  readonly unclosedStartIndex: number;
}

function createLineCursor(line: string): LineCursor {
  return { line, offset: 0, col: 0, pendingSpaces: 0 };
}

function peekLeadingSpaces(cursor: LineCursor): {
  readonly width: number;
  readonly nextOffset: number;
  readonly nextCol: number;
} {
  let width = cursor.pendingSpaces;
  let col = cursor.col + cursor.pendingSpaces;
  let offset = cursor.offset;
  while (offset < cursor.line.length) {
    const ch = cursor.line.charAt(offset);
    if (ch === " ") {
      width += 1;
      col += 1;
      offset += 1;
    } else if (ch === "\t") {
      const tabWidth = 4 - (col % 4);
      width += tabWidth;
      col += tabWidth;
      offset += 1;
    } else {
      break;
    }
  }
  return { width, nextOffset: offset, nextCol: col };
}

function isCursorBlank(cursor: LineCursor): boolean {
  return peekLeadingSpaces(cursor).nextOffset >= cursor.line.length;
}

function consumeColumns(cursor: LineCursor, count: number): LineCursor {
  let remaining = count;
  let offset = cursor.offset;
  let col = cursor.col;
  let pendingSpaces = cursor.pendingSpaces;
  if (pendingSpaces > 0) {
    const take = Math.min(remaining, pendingSpaces);
    pendingSpaces -= take;
    col += take;
    remaining -= take;
  }
  while (remaining > 0 && offset < cursor.line.length) {
    const ch = cursor.line.charAt(offset);
    if (ch === " ") {
      offset += 1;
      col += 1;
      remaining -= 1;
    } else if (ch === "\t") {
      const tabWidth = 4 - (col % 4);
      offset += 1;
      if (tabWidth <= remaining) {
        col += tabWidth;
        remaining -= tabWidth;
      } else {
        col += remaining;
        pendingSpaces = tabWidth - remaining;
        remaining = 0;
      }
    } else {
      break;
    }
  }
  return { line: cursor.line, offset, col, pendingSpaces };
}

function skipLeadingSpaces(cursor: LineCursor): {
  readonly width: number;
  readonly cursor: LineCursor;
} {
  const { width, nextOffset, nextCol } = peekLeadingSpaces(cursor);
  return {
    width,
    cursor: { line: cursor.line, offset: nextOffset, col: nextCol, pendingSpaces: 0 },
  };
}

function tryConsumeBlockquoteMarker(cursor: LineCursor): LineCursor | null {
  const { width, cursor: afterIndent } = skipLeadingSpaces(cursor);
  if (width > 3 || afterIndent.offset >= afterIndent.line.length) return null;
  if (afterIndent.line[afterIndent.offset] !== ">") return null;
  const afterGt: LineCursor = {
    line: afterIndent.line,
    offset: afterIndent.offset + 1,
    col: afterIndent.col + 1,
    pendingSpaces: 0,
  };
  if (afterGt.offset < afterGt.line.length) {
    const nextCh = afterGt.line[afterGt.offset]!;
    if (nextCh === " " || nextCh === "\t") {
      return consumeColumns(afterGt, 1);
    }
  }
  return afterGt;
}

function thematicBreakSuffixStart(line: string): number {
  // Only the trailing run of one marker can end in a thematic break.
  let index = line.length - 1;
  while (line[index] === " " || line[index] === "\t") index--;
  const marker = line[index];
  if (marker !== "-" && marker !== "*" && marker !== "_") return line.length;
  while (line[index] === marker || line[index] === " " || line[index] === "\t") index--;
  return index + 1;
}

function tryConsumeListItemMarker(
  cursor: LineCursor,
  canInterruptParagraph: boolean,
  breakSuffixStart: number,
): {
  readonly cursor: LineCursor;
  readonly relativeContentIndent: number;
  readonly hasContent: boolean;
  readonly startsIndentedCode: boolean;
} | null {
  const { width: leading, cursor: atMarker } = skipLeadingSpaces(cursor);
  if (leading > 3 || atMarker.offset >= atMarker.line.length) return null;
  const rest = atMarker.line.slice(atMarker.offset);
  if (atMarker.offset >= breakSuffixStart && THEMATIC_BREAK_CONTENT.test(rest)) return null;
  const match = LIST_ITEM_MARKER.exec(rest);
  if (match === null) return null;
  const marker = match[1]!;
  const afterMarker: LineCursor = {
    line: atMarker.line,
    offset: atMarker.offset + marker.length,
    col: atMarker.col + marker.length,
    pendingSpaces: 0,
  };
  const { width: spacesWidth, nextOffset: contentOffset } = peekLeadingSpaces(afterMarker);
  const isBlankRemainder = contentOffset >= atMarker.line.length;
  if (canInterruptParagraph) {
    if (isBlankRemainder) return null;
    if (/^\d/.test(marker) && marker !== "1." && marker !== "1)") return null;
  }
  const startsIndentedCode = !isBlankRemainder && spacesWidth >= 5;
  const consumedAfterMarker =
    isBlankRemainder || startsIndentedCode ? (spacesWidth > 0 ? 1 : 0) : spacesWidth;
  const relativeContentIndent =
    leading + marker.length + (isBlankRemainder || startsIndentedCode ? 1 : spacesWidth);
  return {
    cursor: consumeColumns(afterMarker, consumedAfterMarker),
    relativeContentIndent,
    hasContent: !isBlankRemainder,
    startsIndentedCode,
  };
}

function parseFenceOpenFromCursor(
  cursor: LineCursor,
): { readonly char: "`" | "~"; readonly len: number } | null {
  const { width, cursor: atFence } = skipLeadingSpaces(cursor);
  if (width > 3 || atFence.offset >= atFence.line.length) return null;
  const match = FENCE_OPEN_MARKER.exec(atFence.line.slice(atFence.offset));
  if (match === null) return null;
  const marker = match[1]!;
  const info = match[2] ?? "";
  const char = marker[0] as "`" | "~";
  if (char === "`" && info.includes("`")) return null;
  return { char, len: marker.length };
}

function isFenceCloseFromCursor(cursor: LineCursor, fence: ActiveFence): boolean {
  const { width, cursor: atFence } = skipLeadingSpaces(cursor);
  if (width > 3 || atFence.offset >= atFence.line.length) return false;
  const line = atFence.line;
  let pos = atFence.offset;
  while (pos < line.length && line[pos] === fence.char) {
    pos += 1;
  }
  if (pos - atFence.offset < fence.len) return false;
  while (pos < line.length) {
    const ch = line[pos]!;
    if (ch !== " " && ch !== "\t") return false;
    pos += 1;
  }
  return true;
}

function matchContainers(
  cursor: LineCursor,
  containers: ReadonlyArray<ContainerFrame>,
  count: number,
): { readonly matchedCount: number; readonly cursor: LineCursor } {
  let cur = cursor;
  let indent: ReturnType<typeof peekLeadingSpaces> | undefined;
  for (let k = 0; k < count; k += 1) {
    const frame = containers[k]!;
    if (frame.kind === "blockquote") {
      const next = tryConsumeBlockquoteMarker(cur);
      if (next === null) return { matchedCount: k, cursor: cur };
      cur = next;
      indent = undefined;
      continue;
    }
    // Consecutive list frames share the run endpoint, even when a frame consumes part of a tab.
    indent ??= peekLeadingSpaces(cur);
    if (indent.nextOffset === cur.line.length) {
      const last = containers[count - 1]!;
      // Equal quote depths leave only list items, and opening a child filled each parent.
      if (last.blockquoteDepth === frame.blockquoteDepth && last.kind === "list_item") {
        return { matchedCount: last.hasContent ? count : count - 1, cursor: cur };
      }
      if (!frame.hasContent) return { matchedCount: k, cursor: cur };
      continue;
    }
    if (indent.nextCol - cur.col < frame.relativeContentIndent) {
      return { matchedCount: k, cursor: cur };
    }
    cur = consumeColumns(cur, frame.relativeContentIndent);
  }
  return { matchedCount: count, cursor: cur };
}

function findMatchingBackticksOnLine(line: string, startPos: number, tickCount: number): number {
  let pos = startPos;
  while (pos < line.length) {
    if (line[pos] === "`") {
      let run = 1;
      while (pos + run < line.length && line[pos + run] === "`") {
        run += 1;
      }
      if (run === tickCount) {
        return pos + run;
      }
      pos += run;
    } else {
      pos += 1;
    }
  }
  return -1;
}

function needsLessonBulletTextEncoding(text: string): boolean {
  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (pos + ticks < text.length && text[pos + ticks] === "`") {
        ticks += 1;
      }
      const closeEnd = findMatchingBackticksOnLine(text, pos + ticks, ticks);
      if (closeEnd !== -1) {
        pos = closeEnd;
        continue;
      }
      pos += ticks;
      continue;
    }
    if (text.startsWith("<!--", pos)) {
      return true;
    }
    pos += 1;
  }
  return false;
}

// Escape/unescape literal `<!--` outside balanced code spans via `<` + `\`^(k+1) + `!--`
// only when the explicit `[<id> ec:v1]` bullet-header discriminator selects v1 decoding.
function transformLessonBulletCommentOpeners(text: string, mode: "escape" | "unescape"): string {
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === "\\") {
      out += text.slice(pos, pos + 2);
      pos += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (pos + ticks < text.length && text[pos + ticks] === "`") {
        ticks += 1;
      }
      const closeEnd = findMatchingBackticksOnLine(text, pos + ticks, ticks);
      if (closeEnd !== -1) {
        out += text.slice(pos, closeEnd);
        pos = closeEnd;
        continue;
      }
      out += text.slice(pos, pos + ticks);
      pos += ticks;
      continue;
    }
    if (ch === "<") {
      let slashEnd = pos + 1;
      while (slashEnd < text.length && text[slashEnd] === "\\") {
        slashEnd += 1;
      }
      const slashCount = slashEnd - (pos + 1);
      if (text.startsWith("!--", slashEnd)) {
        if (mode === "escape") {
          out += `<${"\\".repeat(slashCount + 1)}!--`;
          pos = slashEnd + 3;
          continue;
        }
        if (slashCount >= 1) {
          out += `<${"\\".repeat(slashCount - 1)}!--`;
          pos = slashEnd + 3;
          continue;
        }
      }
    }
    out += ch;
    pos += 1;
  }
  return out;
}

function detectHtmlBlockStart(rest: string, inParagraph: boolean): HtmlBlockType | null {
  if (!rest.startsWith("<")) return null;
  if (HTML_BLOCK_TYPE_1_START.test(rest)) return 1;
  if (rest.startsWith("<?")) return 3;
  if (rest.startsWith("<![CDATA[")) return 5;
  if (HTML_BLOCK_TYPE_4_START.test(rest)) return 4;
  if (HTML_BLOCK_TYPE_6_START.test(rest)) return 6;
  if (!inParagraph && (HTML_BLOCK_TYPE_7_OPEN.test(rest) || HTML_BLOCK_TYPE_7_CLOSE.test(rest))) {
    return 7;
  }
  return null;
}

function htmlBlockClosesOnLine(htmlType: HtmlBlockType, content: string): boolean {
  switch (htmlType) {
    case 1:
      return HTML_BLOCK_TYPE_1_END.test(content);
    case 3:
      return content.includes("?>");
    case 4:
      return content.includes(">");
    case 5:
      return content.includes("]]>");
    case 6:
    case 7:
      return false;
  }
}

const isUnclosableByBlankHtmlBlock = (htmlType: HtmlBlockType): boolean =>
  htmlType === 1 || htmlType === 3 || htmlType === 4 || htmlType === 5;

interface ParagraphLineEntry {
  readonly lineIndex: number;
  readonly contentStartOffset: number;
  readonly containersAfterLine: ReadonlyArray<ContainerFrame>;
}

function findMatchingBackticksInParagraph(
  lines: ReadonlyArray<string>,
  entries: ReadonlyArray<ParagraphLineEntry>,
  startEntryIdx: number,
  startPos: number,
  tickCount: number,
): { readonly entryIdx: number; readonly endPos: number } | null {
  for (let entryIdx = startEntryIdx; entryIdx < entries.length; entryIdx += 1) {
    const entry = entries[entryIdx]!;
    const line = lines[entry.lineIndex]!;
    let pos = entryIdx === startEntryIdx ? startPos : entry.contentStartOffset;
    while (pos < line.length) {
      if (line[pos] === "`") {
        let run = 1;
        while (pos + run < line.length && line[pos + run] === "`") {
          run += 1;
        }
        if (run === tickCount) {
          return { entryIdx, endPos: pos + run };
        }
        pos += run;
      } else {
        pos += 1;
      }
    }
  }
  return null;
}

function scanInlineCommentParagraph(
  lines: ReadonlyArray<string>,
  entries: ReadonlyArray<ParagraphLineEntry>,
  recordClosedComment?: (lineIndex: number, span: InlineCommentSpan) => void,
  recordCodeSpan?: (start: number, end: number, startLine: number, endLine: number) => void,
): {
  readonly endEntryIdx: number;
  readonly endLine: number;
  readonly inCommentAfter: boolean;
  readonly opensCommentAt: number | null;
} {
  let entryIdx = 0;
  let pos = entries[0]!.contentStartOffset;
  while (entryIdx < entries.length) {
    const entry = entries[entryIdx]!;
    const line = lines[entry.lineIndex]!;
    while (pos < line.length) {
      const ch = line[pos]!;
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === "`") {
        let ticks = 1;
        while (pos + ticks < line.length && line[pos + ticks] === "`") {
          ticks += 1;
        }
        const match = findMatchingBackticksInParagraph(
          lines,
          entries,
          entryIdx,
          pos + ticks,
          ticks,
        );
        if (match !== null) {
          recordCodeSpan?.(pos, match.endPos, entry.lineIndex, entries[match.entryIdx]!.lineIndex);
          if (match.entryIdx !== entryIdx) {
            entryIdx = match.entryIdx;
            pos = match.endPos;
            break;
          }
          pos = match.endPos;
          continue;
        }
        pos += ticks;
        continue;
      }
      if (line.startsWith("<!--", pos)) {
        const openAt = pos;
        pos += 4;
        if (line[pos] === ">" || line.startsWith("->", pos)) {
          pos += line[pos] === ">" ? 1 : 2;
          continue;
        }
        const closeAt = line.indexOf("-->", pos);
        if (closeAt === -1) {
          return {
            endEntryIdx: entryIdx,
            endLine: entry.lineIndex,
            inCommentAfter: true,
            opensCommentAt: openAt,
          };
        }
        pos = closeAt + 3;
        // The legacy inline marker is literal lesson content.
        if (line.slice(openAt, pos) !== "<!-- ec_text:v1 -->") {
          recordClosedComment?.(entry.lineIndex, { start: openAt, end: pos });
        }
        continue;
      }
      pos += 1;
    }
    if (pos < lines[entries[entryIdx]!.lineIndex]!.length) {
      continue;
    }
    entryIdx += 1;
    if (entryIdx < entries.length) {
      pos = entries[entryIdx]!.contentStartOffset;
    }
  }
  const last = entries[entries.length - 1]!;
  return {
    endEntryIdx: entries.length - 1,
    endLine: last.lineIndex,
    inCommentAfter: false,
    opensCommentAt: null,
  };
}

function findMatchingInlineCommentCloser(
  lines: ReadonlyArray<string>,
  fromLineIndex: number,
  initialContainers: ReadonlyArray<ContainerFrame>,
  options?: {
    readonly boundContainerDepth?: number | undefined;
    readonly fallbackToLastCloser?: boolean | undefined;
    readonly suffixCapacity?: Map<number, number>;
  },
): CommentCloseTarget | null {
  const boundContainerDepth = options?.boundContainerDepth;
  const lookaheadContainers: Array<ContainerFrame> = initialContainers.map((frame) =>
    frame.kind === "list_item" ? { ...frame } : frame,
  );
  let openDepth = 1;
  let fence: ActiveFence | null = null;
  let inParagraph = false;
  let lastUnfencedClose: CommentCloseTarget | null = null;
  const checkpoints: Array<{ line: number; depth: number; minimum: number }> = [];
  let suffixMinimum = Infinity;

  for (let lineIdx = fromLineIndex; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!;

    if (fence !== null) {
      const match = matchContainers(
        createLineCursor(line),
        lookaheadContainers,
        fence.containerDepth,
      );
      if (match.matchedCount < fence.containerDepth) {
        lookaheadContainers.length = match.matchedCount;
        fence = null;
        inParagraph = false;
        if (boundContainerDepth !== undefined && lookaheadContainers.length < boundContainerDepth) {
          return options?.fallbackToLastCloser ? lastUnfencedClose : null;
        }
      } else {
        if (!isCursorBlank(match.cursor) && isFenceCloseFromCursor(match.cursor, fence)) {
          fence = null;
          inParagraph = false;
        }
        continue;
      }
    }

    const lineStartCursor = createLineCursor(line);
    if (isCursorBlank(lineStartCursor)) {
      const blankMatch = matchContainers(
        lineStartCursor,
        lookaheadContainers,
        lookaheadContainers.length,
      );
      lookaheadContainers.length = blankMatch.matchedCount;
      inParagraph = false;
      if (boundContainerDepth !== undefined && lookaheadContainers.length < boundContainerDepth) {
        return options?.fallbackToLastCloser ? lastUnfencedClose : null;
      }
      continue;
    }

    const match = matchContainers(lineStartCursor, lookaheadContainers, lookaheadContainers.length);
    if (match.matchedCount < lookaheadContainers.length) {
      lookaheadContainers.length = match.matchedCount;
      inParagraph = false;
      if (boundContainerDepth !== undefined && lookaheadContainers.length < boundContainerDepth) {
        return options?.fallbackToLastCloser ? lastUnfencedClose : null;
      }
    }
    // At a fresh top-level block the suffix tokens are independent of the opening list.
    // A suffix can close as many outstanding openers as its maximum net excess of closers.
    if (options?.suffixCapacity && lookaheadContainers.length === 0 && !inParagraph) {
      const capacity = options.suffixCapacity.get(lineIdx);
      if (capacity !== undefined && openDepth > capacity) {
        suffixMinimum = openDepth - capacity;
        break;
      }
      checkpoints.push({ line: lineIdx, depth: openDepth, minimum: openDepth });
    }
    let cursor = match.cursor;

    if (isCursorBlank(cursor)) {
      while (
        lookaheadContainers.length > 0 &&
        lookaheadContainers[lookaheadContainers.length - 1]!.kind === "list_item" &&
        !(lookaheadContainers[lookaheadContainers.length - 1]! as { hasContent: boolean })
          .hasContent
      ) {
        lookaheadContainers.pop();
      }
      inParagraph = false;
      if (boundContainerDepth !== undefined && lookaheadContainers.length < boundContainerDepth) {
        return options?.fallbackToLastCloser ? lastUnfencedClose : null;
      }
      continue;
    }

    const breakSuffixStart = thematicBreakSuffixStart(line);
    let openedContainer = false;
    while (!isCursorBlank(cursor)) {
      const bq = tryConsumeBlockquoteMarker(cursor);
      if (bq !== null) {
        openContainer(lookaheadContainers, { kind: "blockquote", startLine: lineIdx });
        inParagraph = false;
        cursor = bq;
        openedContainer = true;
        continue;
      }
      const listStart = tryConsumeListItemMarker(cursor, inParagraph, breakSuffixStart);
      if (listStart !== null) {
        openContainer(lookaheadContainers, {
          kind: "list_item",
          relativeContentIndent: listStart.relativeContentIndent,
          hasContent: listStart.hasContent,
          startLine: lineIdx,
        });
        inParagraph = false;
        cursor = listStart.cursor;
        openedContainer = true;
        if (listStart.startsIndentedCode) {
          break;
        }
        continue;
      }
      break;
    }
    if (!openedContainer) {
      markListItemContent(lookaheadContainers);
    }
    if (isCursorBlank(cursor)) {
      inParagraph = false;
      continue;
    }

    const openedFence = parseFenceOpenFromCursor(cursor);
    if (openedFence !== null) {
      fence = {
        ...openedFence,
        containerDepth: lookaheadContainers.length,
        startLine: lineIdx,
      };
      inParagraph = false;
      continue;
    }

    const { width: leading, cursor: atLeaf } = skipLeadingSpaces(cursor);
    const rest = atLeaf.line.slice(atLeaf.offset);
    if (
      (leading >= 4 && !inParagraph) ||
      (leading <= 3 && (ATX_HEADING_CONTENT.test(rest) || THEMATIC_BREAK_CONTENT.test(rest)))
    ) {
      inParagraph = false;
    } else {
      inParagraph = true;
    }

    let pos = cursor.offset;
    while (pos < line.length) {
      const ch = line[pos]!;
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === "`") {
        let ticks = 1;
        while (pos + ticks < line.length && line[pos + ticks] === "`") {
          ticks += 1;
        }
        const closeEnd = findMatchingBackticksOnLine(line, pos + ticks, ticks);
        if (closeEnd !== -1) {
          pos = closeEnd;
          continue;
        }
        pos += ticks;
        continue;
      }
      if (line.startsWith("<!--", pos)) {
        pos += 4;
        if (line[pos] === ">") {
          pos += 1;
          continue;
        }
        if (line.startsWith("->", pos)) {
          pos += 2;
          continue;
        }
        openDepth += 1;
        continue;
      }
      if (line.startsWith("-->", pos)) {
        lastUnfencedClose = { lineIndex: lineIdx, closeOffset: pos };
        openDepth -= 1;
        const checkpoint = checkpoints.at(-1);
        if (checkpoint) checkpoint.minimum = Math.min(checkpoint.minimum, openDepth);
        if (openDepth === 0) {
          return { lineIndex: lineIdx, closeOffset: pos };
        }
        pos += 3;
        continue;
      }
      pos += 1;
    }
  }
  for (const point of checkpoints.reverse()) {
    suffixMinimum = Math.min(suffixMinimum, point.minimum);
    options?.suffixCapacity?.set(point.line, point.depth - suffixMinimum);
  }
  return options?.fallbackToLastCloser ? lastUnfencedClose : null;
}

function scanDocumentLexicalState(
  lines: ReadonlyArray<string>,
  recordCodeSpan?: Parameters<typeof scanInlineCommentParagraph>[3],
): DocumentLexicalState {
  const lineInfo: Array<LineLexicalInfo> = Array.from({ length: lines.length }, () => ({
    kind: "blank" as LineBlockKind,
    opaque: false,
    containerDepth: 0,
    topListItemStartLine: null,
    insideBlockquote: false,
    commentOpenOffset: null,
    commentCloseOffset: null,
    commentBoundedToContainer: false,
    requiresBlankLineAfter: false,
  }));
  const containers: Array<ContainerFrame> = [];
  let activeFence: ActiveFence | null = null;
  let activeHtmlBlock: ActiveHtmlBlock | null = null;
  let activeComment: ActiveComment | null = null;
  let prevLeafKind:
    | "paragraph"
    | "indented_code"
    | "html_block"
    | "html_comment"
    | "heading"
    | "thematic_break"
    | null = null;
  let openParagraph: Array<ParagraphLineEntry> | null = null;

  const snapshotContainers = (): ReadonlyArray<ContainerFrame> =>
    containers.map((frame) => (frame.kind === "list_item" ? { ...frame } : frame));

  const suffixCapacity = new Map<number, number>();
  const resolveInlineComment = (
    activeContainers: ReadonlyArray<ContainerFrame>,
    openerLine: number,
  ): {
    readonly containerDepth: number;
    readonly targetClose: CommentCloseTarget | null;
  } => {
    if (activeContainers.length === 0) {
      return {
        containerDepth: 0,
        targetClose: findMatchingInlineCommentCloser(lines, openerLine + 1, activeContainers),
      };
    }
    if ((activeContainers.at(-1)?.blockquoteDepth ?? 0) > 0 || activeContainers.length > 1) {
      return {
        containerDepth: activeContainers.length,
        targetClose: findMatchingInlineCommentCloser(lines, openerLine + 1, activeContainers, {
          boundContainerDepth: activeContainers.length,
        }),
      };
    }
    const targetClose = findMatchingInlineCommentCloser(lines, openerLine + 1, activeContainers, {
      suffixCapacity,
    });
    return targetClose !== null
      ? { containerDepth: 0, targetClose }
      : { containerDepth: activeContainers.length, targetClose: null };
  };

  const recordLine = (
    idx: number,
    kind: LineBlockKind,
    opaque: boolean,
    activeContainers: ReadonlyArray<ContainerFrame>,
    commentOpenOffset: number | null,
    options?: {
      readonly commentCloseOffset?: number | null | undefined;
      readonly commentBoundedToContainer?: boolean | undefined;
      readonly requiresBlankLineAfter?: boolean | undefined;
    },
  ) => {
    const first = activeContainers[0];
    lineInfo[idx] = {
      kind,
      opaque,
      containerDepth: activeContainers.length,
      topListItemStartLine: first?.kind === "list_item" ? first.startLine : null,
      insideBlockquote: (activeContainers.at(-1)?.blockquoteDepth ?? 0) > 0,
      commentOpenOffset,
      commentCloseOffset: options?.commentCloseOffset ?? null,
      commentBoundedToContainer: options?.commentBoundedToContainer === true,
      requiresBlankLineAfter: options?.requiresBlankLineAfter === true,
    };
  };

  let i = 0;
  const flushOpenParagraph = (): boolean => {
    if (openParagraph === null) return false;
    const buffered = openParagraph;
    openParagraph = null;
    const res = scanInlineCommentParagraph(
      lines,
      buffered,
      (index, span) => {
        (lineInfo[index]!.closedInlineComments ??= []).push(span);
      },
      recordCodeSpan,
    );
    if (!res.inCommentAfter) return false;
    const openerEntry = buffered[res.endEntryIdx]!;
    lineInfo[res.endLine]!.commentOpenOffset = res.opensCommentAt;
    containers.length = 0;
    for (const frame of openerEntry.containersAfterLine) {
      containers.push(frame.kind === "list_item" ? { ...frame } : frame);
    }
    const resolved = resolveInlineComment(containers, res.endLine);
    lineInfo[res.endLine]!.commentBoundedToContainer = resolved.containerDepth > 0;
    activeComment = {
      mode: "inline",
      containerDepth: resolved.containerDepth,
      startLine: res.endLine,
      targetClose: resolved.targetClose,
    };
    prevLeafKind = null;
    i = res.endLine;
    return true;
  };

  for (i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (activeFence !== null) {
      const match = matchContainers(createLineCursor(line), containers, activeFence.containerDepth);
      if (match.matchedCount < activeFence.containerDepth) {
        containers.length = match.matchedCount;
        activeFence = null;
        prevLeafKind = null;
      } else {
        if (!isCursorBlank(match.cursor) && isFenceCloseFromCursor(match.cursor, activeFence)) {
          recordLine(i, "fence_close", true, containers, null);
          activeFence = null;
          prevLeafKind = null;
        } else {
          recordLine(i, "fence_body", true, containers, null);
        }
        continue;
      }
    }

    if (activeHtmlBlock !== null) {
      const match = matchContainers(
        createLineCursor(line),
        containers,
        activeHtmlBlock.containerDepth,
      );
      if (match.matchedCount < activeHtmlBlock.containerDepth) {
        containers.length = match.matchedCount;
        activeHtmlBlock = null;
        prevLeafKind = null;
      } else if (
        !isUnclosableByBlankHtmlBlock(activeHtmlBlock.htmlType) &&
        isCursorBlank(match.cursor)
      ) {
        activeHtmlBlock = null;
        prevLeafKind = null;
      } else {
        const content = match.cursor.line.slice(match.cursor.offset);
        if (htmlBlockClosesOnLine(activeHtmlBlock.htmlType, content)) {
          activeHtmlBlock = null;
          prevLeafKind = null;
        }
        recordLine(i, "html_block", true, containers, null, {
          requiresBlankLineAfter:
            activeHtmlBlock !== null &&
            activeHtmlBlock.containerDepth === 0 &&
            !isUnclosableByBlankHtmlBlock(activeHtmlBlock.htmlType),
        });
        continue;
      }
    }

    if (activeComment !== null) {
      const match =
        activeComment.containerDepth > 0
          ? matchContainers(createLineCursor(line), containers, activeComment.containerDepth)
          : { matchedCount: 0, cursor: createLineCursor(line) };
      if (match.matchedCount < activeComment.containerDepth) {
        containers.length = match.matchedCount;
        activeComment = null;
        prevLeafKind = null;
      } else {
        const closeAt =
          activeComment.targetClose !== null && i === activeComment.targetClose.lineIndex
            ? activeComment.targetClose.closeOffset
            : -1;
        recordLine(i, "comment_continuation", true, containers, null, {
          commentCloseOffset: closeAt !== -1 ? closeAt : null,
        });
        if (closeAt === -1) {
          continue;
        }
        const closedMode = activeComment.mode;
        activeComment = null;
        prevLeafKind = null;
        if (closedMode === "inline") {
          const prefixMatch = matchContainers(
            createLineCursor(line.slice(0, closeAt + 3)),
            containers,
            containers.length,
          );
          containers.length = prefixMatch.matchedCount;
          if (line.slice(closeAt + 3).trim() !== "") {
            openParagraph = [
              {
                lineIndex: i,
                contentStartOffset: closeAt + 3,
                containersAfterLine: snapshotContainers(),
              },
            ];
            prevLeafKind = "paragraph";
            if (i === lines.length - 1) {
              flushOpenParagraph();
            }
          }
        }
        continue;
      }
    }

    const lineStartCursor = createLineCursor(line);
    if (isCursorBlank(lineStartCursor)) {
      if (openParagraph !== null && flushOpenParagraph()) {
        continue;
      }
      const blankMatch = matchContainers(lineStartCursor, containers, containers.length);
      containers.length = blankMatch.matchedCount;
      prevLeafKind = null;
      recordLine(i, "blank", false, containers, null);
      continue;
    }

    const match = matchContainers(lineStartCursor, containers, containers.length);
    if (match.matchedCount < containers.length) {
      if (openParagraph !== null && flushOpenParagraph()) {
        continue;
      }
      containers.length = match.matchedCount;
      prevLeafKind = null;
    }
    let cursor = match.cursor;

    if (isCursorBlank(cursor)) {
      if (openParagraph !== null && flushOpenParagraph()) {
        continue;
      }
      while (
        containers.length > 0 &&
        containers[containers.length - 1]!.kind === "list_item" &&
        !(containers[containers.length - 1]! as { hasContent: boolean }).hasContent
      ) {
        containers.pop();
      }
      prevLeafKind = null;
      recordLine(i, "blank", false, containers, null);
      continue;
    }

    // Open any nested containers (blockquotes and list items) before classifying the leaf block.
    const breakSuffixStart = thematicBreakSuffixStart(line);
    let openedContainer = false;
    while (!isCursorBlank(cursor)) {
      const canInterrupt = openParagraph !== null;
      const bq = tryConsumeBlockquoteMarker(cursor);
      if (bq !== null) {
        if (openParagraph !== null && flushOpenParagraph()) {
          openedContainer = true;
          break;
        }
        openContainer(containers, { kind: "blockquote", startLine: i });
        prevLeafKind = null;
        cursor = bq;
        openedContainer = true;
        continue;
      }
      const listStart = tryConsumeListItemMarker(cursor, canInterrupt, breakSuffixStart);
      if (listStart !== null) {
        if (openParagraph !== null && flushOpenParagraph()) {
          openedContainer = true;
          break;
        }
        openContainer(containers, {
          kind: "list_item",
          relativeContentIndent: listStart.relativeContentIndent,
          hasContent: listStart.hasContent,
          startLine: i,
        });
        prevLeafKind = null;
        cursor = listStart.cursor;
        openedContainer = true;
        if (listStart.startsIndentedCode) {
          break;
        }
        continue;
      }
      break;
    }
    if (activeComment !== null) {
      continue;
    }
    if (!openedContainer) {
      markListItemContent(containers);
    }

    if (isCursorBlank(cursor)) {
      recordLine(i, "container_only", false, containers, null);
      prevLeafKind = null;
      continue;
    }

    const { width: leading, cursor: atLeaf } = skipLeadingSpaces(cursor);
    const rest = atLeaf.line.slice(atLeaf.offset);

    if (leading >= 4 && prevLeafKind !== "paragraph") {
      recordLine(i, "indented_code", true, containers, null);
      prevLeafKind = "indented_code";
      continue;
    }

    if (leading <= 3) {
      const fence = parseFenceOpenFromCursor(cursor);
      if (fence !== null) {
        if (openParagraph !== null && flushOpenParagraph()) {
          continue;
        }
        activeFence = {
          char: fence.char,
          len: fence.len,
          containerDepth: containers.length,
          startLine: i,
        };
        recordLine(i, "fence_open", true, containers, null);
        prevLeafKind = null;
        continue;
      }

      if (ATX_HEADING_CONTENT.test(rest)) {
        if (openParagraph !== null && flushOpenParagraph()) {
          continue;
        }
        const res = scanInlineCommentParagraph(lines, [
          {
            lineIndex: i,
            contentStartOffset: atLeaf.offset,
            containersAfterLine: snapshotContainers(),
          },
        ]);
        const resolved = res.inCommentAfter ? resolveInlineComment(containers, i) : null;
        recordLine(i, "heading", containers.length > 0, containers, res.opensCommentAt, {
          commentBoundedToContainer: resolved !== null && resolved.containerDepth > 0,
        });
        if (resolved !== null) {
          activeComment = {
            mode: "inline",
            containerDepth: resolved.containerDepth,
            startLine: i,
            targetClose: resolved.targetClose,
          };
        }
        prevLeafKind = "heading";
        continue;
      }

      if (THEMATIC_BREAK_CONTENT.test(rest)) {
        if (openParagraph !== null && flushOpenParagraph()) {
          continue;
        }
        recordLine(i, "thematic_break", false, containers, null);
        prevLeafKind = "thematic_break";
        continue;
      }

      if (rest.startsWith("<!--")) {
        if (openParagraph !== null && flushOpenParagraph()) {
          continue;
        }
        const res = scanInlineCommentParagraph(lines, [
          {
            lineIndex: i,
            contentStartOffset: atLeaf.offset,
            containersAfterLine: snapshotContainers(),
          },
        ]);
        const targetClose = res.inCommentAfter
          ? findMatchingInlineCommentCloser(lines, i + 1, containers, {
              boundContainerDepth: containers.length > 0 ? containers.length : undefined,
              fallbackToLastCloser: true,
            })
          : null;
        recordLine(i, "html_comment_block", true, containers, res.opensCommentAt, {
          commentBoundedToContainer: res.inCommentAfter && containers.length > 0,
        });
        if (res.inCommentAfter) {
          activeComment = {
            mode: "block",
            containerDepth: containers.length,
            startLine: i,
            targetClose,
          };
        }
        prevLeafKind = "html_comment";
        continue;
      }

      const htmlType = detectHtmlBlockStart(rest, openParagraph !== null);
      if (htmlType !== null) {
        if (openParagraph !== null && flushOpenParagraph()) {
          continue;
        }
        if (!htmlBlockClosesOnLine(htmlType, rest)) {
          activeHtmlBlock = {
            htmlType,
            containerDepth: containers.length,
            startLine: i,
          };
        }
        recordLine(i, "html_block", true, containers, null, {
          requiresBlankLineAfter:
            activeHtmlBlock !== null &&
            activeHtmlBlock.containerDepth === 0 &&
            !isUnclosableByBlankHtmlBlock(activeHtmlBlock.htmlType),
        });
        prevLeafKind = "html_block";
        continue;
      }
    }

    recordLine(i, "paragraph", false, containers, null);
    if (openParagraph === null) {
      openParagraph = [];
    }
    openParagraph.push({
      lineIndex: i,
      contentStartOffset: atLeaf.offset,
      containersAfterLine: snapshotContainers(),
    });
    prevLeafKind = "paragraph";

    if (i === lines.length - 1) {
      flushOpenParagraph();
    }
  }

  const unclosedStartIndex =
    activeComment !== null && activeComment.containerDepth === 0
      ? activeComment.startLine
      : activeFence !== null && activeFence.containerDepth === 0
        ? activeFence.startLine
        : activeHtmlBlock !== null &&
            activeHtmlBlock.containerDepth === 0 &&
            isUnclosableByBlankHtmlBlock(activeHtmlBlock.htmlType)
          ? activeHtmlBlock.startLine
          : -1;
  return { lines: lineInfo, unclosedStartIndex };
}

function projectInlineCommentText(
  text: string,
  start: number,
  end: number,
  comments: ReadonlyArray<InlineCommentSpan> = [],
) {
  const notes: Array<{ offset: number; text: string; space: boolean; spans: InlineCommentSpan[] }> =
    [];
  if (comments.length === 0) return { text: text.slice(start, end), notes };
  let visible = "";
  let cursor = start;
  for (let index = 0; index < comments.length; index++) {
    const first = index;
    const comment = comments[index]!;
    if (comment.start < start || comment.end > end) continue;
    let left = comment.start;
    let right = comment.end;
    while (left > cursor && /\s/.test(text[left - 1]!)) left--;
    let space = left < comment.start;
    while (right < end) {
      if (/\s/.test(text[right]!)) {
        space = true;
        right++;
      } else if (right === comments[index + 1]?.start && comments[index + 1]!.end <= end) {
        right = comments[++index]!.end;
      } else {
        break;
      }
    }
    visible += text.slice(cursor, left);
    notes.push({
      offset: visible.length,
      text: text.slice(left, right),
      space,
      spans: comments.slice(first, index + 1).map(({ start, end }) => ({
        start: start - left,
        end: end - left,
      })),
    });
    if (space) visible += " ";
    cursor = right;
  }
  return { text: visible + text.slice(cursor, end), notes };
}

function scanBulletBody(
  lines: ReadonlyArray<string>,
  start: number,
  lexicalState: DocumentLexicalState,
) {
  const continuationParts: Array<string> = [];
  const continuationLineIndices: Array<number> = [];
  const metadataRecords: Array<Record<string, unknown>> = [];
  const metadataLineIndices: Array<number> = [];
  let allowProseContinuation = true;
  const startInfo = lexicalState.lines[start];
  const startCommentOffset = startInfo?.commentOpenOffset ?? null;
  let unclosedCommentOpener: {
    lineIndex: number;
    offset: number;
    boundedToContainer: boolean;
    commentContinuationEndLine: number | null;
  } | null =
    startCommentOffset !== null
      ? {
          lineIndex: start,
          offset: startCommentOffset,
          boundedToContainer: startInfo?.commentBoundedToContainer === true,
          commentContinuationEndLine: null,
        }
      : null;
  let inInlineComment = startCommentOffset !== null;
  let inBlockComment = false;
  let metadataInsertAfterLineIndex = start;
  let scanIndex = start;
  let end = start;
  while (scanIndex + 1 < lines.length) {
    const lineIndex = scanIndex + 1;
    const line = lines[lineIndex]!;
    const info = lexicalState.lines[lineIndex]!;
    if (inInlineComment) {
      allowProseContinuation = false;
      if (info.kind === "comment_continuation") {
        if (unclosedCommentOpener !== null && !inBlockComment && line.trim() !== "") {
          unclosedCommentOpener.commentContinuationEndLine = lineIndex;
          metadataInsertAfterLineIndex = lineIndex;
        }
        if (info.commentCloseOffset !== null) {
          inInlineComment = info.commentOpenOffset !== null;
          if (!inInlineComment && inBlockComment) {
            metadataInsertAfterLineIndex = lineIndex;
            inBlockComment = false;
          }
        }
        scanIndex = lineIndex;
        end = lineIndex;
        continue;
      }
      inInlineComment = false;
      inBlockComment = false;
    }
    if (info.kind === "blank") {
      if (info.topListItemStartLine !== start) {
        break;
      }
      allowProseContinuation = false;
      scanIndex = lineIndex;
      continue;
    }
    const record = info.kind === "html_comment_block" ? parseLessonMetadata(line) : undefined;
    const adjacentMetadata =
      lineIndex === end + 1 &&
      info.containerDepth === 0 &&
      !info.insideBlockquote &&
      record !== undefined;
    if (info.topListItemStartLine !== start && !adjacentMetadata) break;
    scanIndex = lineIndex;
    if (info.containerDepth > 1 || info.insideBlockquote) {
      allowProseContinuation = false;
      inInlineComment = info.commentOpenOffset !== null;
      end = lineIndex;
      continue;
    }
    if (info.kind === "html_comment_block") {
      allowProseContinuation = false;
      if (record !== undefined) {
        metadataRecords.push(record);
        metadataLineIndices.push(lineIndex);
        metadataInsertAfterLineIndex = lineIndex;
      } else if (info.commentOpenOffset !== null) {
        inInlineComment = true;
        inBlockComment = true;
      } else {
        metadataInsertAfterLineIndex = lineIndex;
      }
      end = lineIndex;
      continue;
    }
    if (
      info.opaque ||
      info.kind === "indented_code" ||
      info.kind === "html_block" ||
      info.kind === "fence_open" ||
      info.kind === "fence_body" ||
      info.kind === "fence_close" ||
      info.kind === "heading" ||
      info.kind === "thematic_break" ||
      info.kind === "container_only"
    ) {
      allowProseContinuation = false;
      end = lineIndex;
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      allowProseContinuation = false;
      inInlineComment = info.commentOpenOffset !== null;
      end = lineIndex;
      continue;
    }
    const lineCommentOffset = info.commentOpenOffset;
    if (allowProseContinuation) {
      const visibleContinuation = projectInlineCommentText(
        line,
        0,
        lineCommentOffset ?? line.length,
        info.closedInlineComments,
      ).text;
      if (visibleContinuation.trim().length > 0) {
        continuationParts.push(visibleContinuation);
      }
      continuationLineIndices.push(lineIndex);
      metadataInsertAfterLineIndex = lineIndex;
      if (lineCommentOffset !== null) {
        unclosedCommentOpener = {
          lineIndex,
          offset: lineCommentOffset,
          boundedToContainer: info.commentBoundedToContainer,
          commentContinuationEndLine: null,
        };
      }
    }
    inInlineComment = lineCommentOffset !== null;
    end = lineIndex;
  }
  return {
    continuationParts,
    continuationLineIndices,
    metadata: mergeParsedMetadataRecords(metadataRecords),
    metadataLineIndices,
    metadataInsertAfterLineIndex,
    unclosedCommentOpener,
    end,
  };
}

function parseProjectLessonBullet(
  lines: ReadonlyArray<string>,
  start: number,
  seed: boolean,
  lexicalState: DocumentLexicalState,
) {
  const startCommentOffset = lexicalState.lines[start]?.commentOpenOffset ?? null;
  const rawLine = lines[start]!;
  const trimmedBeforeComment =
    startCommentOffset !== null ? rawLine.slice(0, startCommentOffset).trimEnd() : rawLine;
  let id: string | undefined;
  let initialText: string;
  let textStart: number;
  let textEncoding: "legacy" | "v1" = "legacy";
  if (seed) {
    const bullet = TOP_BULLET.exec(trimmedBeforeComment) ?? TOP_BULLET.exec(rawLine);
    if (bullet === null) return undefined;
    const body = bullet[1]!.trim();
    const explicit = EXPLICIT_ID_BULLET.exec(body);
    id = explicit?.[1] ?? explicit?.[2];
    initialText = explicit?.[3] ?? body;
    textStart = bullet[0].trimEnd().length - initialText.length;
  } else {
    const encoded =
      STORED_V1_ENCODED_BULLET.exec(trimmedBeforeComment) ?? STORED_V1_ENCODED_BULLET.exec(rawLine);
    if (encoded !== null) {
      id = encoded[1]!;
      initialText = encoded[2]!;
      textStart = encoded[0].length - initialText.length;
      textEncoding = "v1";
    } else {
      const bullet =
        STORED_EXPLICIT_ID_BULLET.exec(trimmedBeforeComment) ??
        STORED_EXPLICIT_ID_BULLET.exec(rawLine);
      if (bullet === null) return undefined;
      id = bullet[1] ?? bullet[2];
      initialText = bullet[3]!;
      textStart = bullet[0].length - initialText.length;
    }
  }

  const body = scanBulletBody(lines, start, lexicalState);
  const textEnd = Math.min(textStart + initialText.length, startCommentOffset ?? rawLine.length);
  const projected = projectInlineCommentText(
    rawLine,
    textStart,
    textEnd,
    lexicalState.lines[start]?.closedInlineComments,
  );
  const visibleText =
    projected.notes.length === 0 ? initialText : normalizeLessonText(projected.text);
  const parts = [visibleText, ...body.continuationParts];
  const rawText = seed
    ? normalizeLessonText(parts.join(" "))
    : body.continuationParts.length > 0
      ? normalizeLessonText(parts.join(" "))
      : visibleText;
  const text =
    textEncoding === "v1" ? transformLessonBulletCommentOpeners(rawText, "unescape") : rawText;
  return text.trim() === ""
    ? undefined
    : {
        id: id === undefined ? undefined : normalizeProjectLessonId(id),
        hasExplicitId: id !== undefined,
        bulletSource: {
          idStart: /^[-*]\s+/.exec(rawLine)![0].length,
          textStart,
          textEnd,
          rawId: id ?? "",
          encoded: textEncoding === "v1",
        },
        text,
        metadata: body.metadata,
        continuationLineIndices: body.continuationLineIndices,
        metadataLineIndices: body.metadataLineIndices,
        metadataInsertAfterLineIndex: body.metadataInsertAfterLineIndex,
        unclosedCommentOpener: body.unclosedCommentOpener,
        end: body.end,
      };
}

export interface LessonEntry extends LessonTags {
  readonly extraMetadata?: LessonMetadataRecord | undefined;
  readonly id: string;
  readonly date: string;
  readonly text: string;
  readonly updatedAt: string;
  readonly occurrences: number;
}

export type LessonWriteEntry = Omit<LessonEntry, "updatedAt" | "occurrences"> & {
  readonly updatedAt?: string | undefined;
  readonly occurrences?: number | undefined;
};

export interface DocumentLineSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly eol: "\r\n" | "\n" | "";
  readonly fullEnd: number;
}

export interface ParsedLesson {
  readonly entry: LessonEntry;
  readonly rawMetadata?: LessonMetadataRecord;
  readonly extraMetadata?: LessonMetadataRecord;
  readonly hasExplicitId: boolean;
  readonly hasExplicitUpdatedAt: boolean;
  readonly hasExplicitOccurrences: boolean;
  readonly bulletSource: {
    readonly rawId: string;
    readonly idStart: number;
    readonly textStart: number;
    readonly textEnd: number;
    readonly encoded: boolean;
  };
  readonly bulletLineIndex: number;
  readonly bulletEndLineIndex: number;
  readonly continuationLineIndices: ReadonlyArray<number>;
  readonly closedInlineComments?: ReadonlyMap<number, ReadonlyArray<InlineCommentSpan>>;
  readonly metadataLineIndex: number | null;
  readonly metadataLineIndices: ReadonlyArray<number>;
  readonly metadataInsertAfterLineIndex: number;
  readonly unclosedCommentOpener: UnclosedCommentOpener | null;
}

export interface ParsedLessonsDocument {
  readonly raw: string;
  readonly lines: Array<string>;
  readonly lineSpans: ReadonlyArray<DocumentLineSpan>;
  readonly hadFinalNewline: boolean;
  readonly hasBom: boolean;
  readonly lessons: Array<ParsedLesson>;
}

export type LessonDocumentSource = ParsedLessonsDocument | ReadonlyArray<string>;

const parsedLineSpanRegistry = new WeakMap<
  ReadonlyArray<string>,
  {
    readonly lineSpans: ReadonlyArray<DocumentLineSpan>;
    readonly hadFinalNewline: boolean;
    readonly hasBom: boolean;
  }
>();

const splitDocumentLineSpans = (
  raw: string,
): {
  readonly lines: Array<string>;
  readonly lineSpans: Array<DocumentLineSpan>;
  readonly hadFinalNewline: boolean;
  readonly hasBom: boolean;
} => {
  const hasBom = raw.startsWith("\uFEFF");
  const content = hasBom ? raw.slice(1) : raw;
  const bomOffset = hasBom ? 1 : 0;
  if (content.length === 0) {
    return { lines: [], lineSpans: [], hadFinalNewline: false, hasBom };
  }
  const lines: Array<string> = [];
  const lineSpans: Array<DocumentLineSpan> = [];
  let pos = 0;
  let hadFinalNewline = false;
  while (pos < content.length) {
    const lf = content.indexOf("\n", pos);
    if (lf === -1) {
      const text = content.slice(pos);
      lines.push(text);
      lineSpans.push({
        text,
        start: pos + bomOffset,
        end: content.length + bomOffset,
        eol: "",
        fullEnd: content.length + bomOffset,
      });
      hadFinalNewline = false;
      break;
    }
    const isCrlf = lf > pos && content[lf - 1] === "\r";
    const end = isCrlf ? lf - 1 : lf;
    const eol: "\r\n" | "\n" = isCrlf ? "\r\n" : "\n";
    const fullEnd = lf + 1;
    const text = content.slice(pos, end);
    lines.push(text);
    lineSpans.push({
      text,
      start: pos + bomOffset,
      end: end + bomOffset,
      eol,
      fullEnd: fullEnd + bomOffset,
    });
    pos = fullEnd;
    if (pos === content.length) {
      hadFinalNewline = true;
    }
  }
  return { lines, lineSpans, hadFinalNewline, hasBom };
};

interface MutableLineSpan {
  text: string;
  eol: "\r\n" | "\n" | "";
}

const resolveDocumentSpans = (
  source: LessonDocumentSource,
): {
  readonly spans: Array<MutableLineSpan>;
  readonly hadFinalNewline: boolean;
  readonly hasBom: boolean;
} => {
  if (!Array.isArray(source)) {
    const doc = source as ParsedLessonsDocument;
    return {
      spans: doc.lineSpans.map((span) => ({ text: span.text, eol: span.eol })),
      hadFinalNewline: doc.hadFinalNewline,
      hasBom: doc.hasBom,
    };
  }
  const lines = source as ReadonlyArray<string>;
  const cached = parsedLineSpanRegistry.get(lines);
  if (
    cached !== undefined &&
    cached.lineSpans.length === lines.length &&
    cached.lineSpans.every((span, idx) => span.text === lines[idx])
  ) {
    return {
      spans: cached.lineSpans.map((span) => ({ text: span.text, eol: span.eol })),
      hadFinalNewline: cached.hadFinalNewline,
      hasBom: cached.hasBom,
    };
  }
  return {
    spans: lines.map((text, idx) => ({ text, eol: idx < lines.length - 1 ? "\n" : "" })),
    hadFinalNewline: false,
    hasBom: false,
  };
};

const detectDocumentEol = (
  spans: ReadonlyArray<MutableLineSpan>,
  preferredIndex?: number,
): "\r\n" | "\n" => {
  if (preferredIndex !== undefined) {
    const clamped = Math.min(preferredIndex, spans.length - 1);
    for (let i = clamped; i >= 0; i -= 1) {
      const eol = spans[i]!.eol;
      if (eol !== "") return eol;
    }
  }
  for (const span of spans) {
    if (span.eol !== "") return span.eol;
  }
  return "\n";
};

const joinSpans = (spans: ReadonlyArray<MutableLineSpan>, hasBom = false): string =>
  `${hasBom ? "\uFEFF" : ""}${spans.map((span) => `${span.text}${span.eol}`).join("")}`;

const parseMetadata = (
  record: Record<string, unknown> | undefined,
  defaultUpdatedAt: string,
): {
  readonly tags: LessonTags;
  readonly updatedAt: string;
  readonly occurrences: number;
  readonly hasExplicitUpdatedAt: boolean;
  readonly hasExplicitOccurrences: boolean;
} => {
  if (record === undefined) {
    return {
      tags: {},
      updatedAt: defaultUpdatedAt,
      occurrences: 1,
      hasExplicitUpdatedAt: false,
      hasExplicitOccurrences: false,
    };
  }
  const hasExplicitUpdatedAt =
    typeof record.updatedAt === "string" && !Number.isNaN(Date.parse(record.updatedAt));
  const hasExplicitOccurrences =
    typeof record.occurrences === "number" &&
    Number.isSafeInteger(record.occurrences) &&
    record.occurrences >= 1;
  return {
    tags: parseLessonTags(record),
    updatedAt: hasExplicitUpdatedAt ? (record.updatedAt as string) : defaultUpdatedAt,
    occurrences: hasExplicitOccurrences ? (record.occurrences as number) : 1,
    hasExplicitUpdatedAt,
    hasExplicitOccurrences,
  };
};

export const parseLessonsDocument = (raw: string, seed = false): ParsedLessonsDocument => {
  const { lines, lineSpans, hadFinalNewline, hasBom } = splitDocumentLineSpans(raw);
  parsedLineSpanRegistry.set(lines, { lineSpans, hadFinalNewline, hasBom });
  const lexicalState = scanDocumentLexicalState(lines);
  const lessons: Array<ParsedLesson> = [];
  let currentDate: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const info = lexicalState.lines[i]!;
    const isOuterSeedBullet =
      seed &&
      info.topListItemStartLine === i &&
      info.kind !== "fence_open" &&
      info.kind !== "fence_body" &&
      info.kind !== "fence_close" &&
      info.kind !== "comment_continuation" &&
      info.kind !== "blank" &&
      info.kind !== "container_only" &&
      !(info.kind === "html_comment_block" && info.commentOpenOffset !== null);
    if (info.opaque && !isOuterSeedBullet) continue;
    const line = lines[i]!;
    if (info.containerDepth === 0 && info.kind === "heading") {
      currentDate = line.match(LESSON_DATE_HEADING)?.[1] ?? null;
      continue;
    }
    if (currentDate === null) continue;
    if (
      !isOuterSeedBullet &&
      (info.containerDepth !== 1 ||
        info.insideBlockquote ||
        info.topListItemStartLine !== i ||
        info.kind !== "paragraph")
    ) {
      continue;
    }
    const defaultUpdatedAt = `${currentDate}T00:00:00.000Z`;
    const bullet = parseProjectLessonBullet(lines, i, seed, lexicalState);
    if (bullet === undefined) continue;
    const {
      id,
      hasExplicitId,
      text,
      metadata,
      continuationLineIndices,
      metadataLineIndices,
      metadataInsertAfterLineIndex,
      unclosedCommentOpener,
      end,
    } = bullet;
    const parsedMeta = parseMetadata(metadata, defaultUpdatedAt);
    const extraMetadata = extractExtraLessonMetadata(metadata);
    const closedInlineComments = new Map<number, ReadonlyArray<InlineCommentSpan>>();
    for (const index of [i, ...continuationLineIndices]) {
      const comments = lexicalState.lines[index]?.closedInlineComments;
      if (comments !== undefined) closedInlineComments.set(index, comments);
    }
    lessons.push({
      entry: {
        id: id ?? lessonIdForText(text),
        date: currentDate,
        text,
        updatedAt: parsedMeta.updatedAt,
        occurrences: parsedMeta.occurrences,
        ...parsedMeta.tags,
        ...(extraMetadata !== undefined ? { extraMetadata } : {}),
      },
      ...(metadata !== undefined ? { rawMetadata: metadata } : {}),
      ...(extraMetadata !== undefined ? { extraMetadata } : {}),
      hasExplicitId,
      hasExplicitUpdatedAt: parsedMeta.hasExplicitUpdatedAt,
      hasExplicitOccurrences: parsedMeta.hasExplicitOccurrences,
      bulletSource: bullet.bulletSource,
      bulletLineIndex: i,
      bulletEndLineIndex: end,
      continuationLineIndices,
      ...(closedInlineComments.size > 0 ? { closedInlineComments } : {}),
      metadataLineIndex: metadataLineIndices[0] ?? null,
      metadataLineIndices,
      metadataInsertAfterLineIndex,
      unclosedCommentOpener,
    });
    i = end;
  }

  return { raw, lines, lineSpans, hadFinalNewline, hasBom, lessons };
};

export const formatLessonBulletLine = (id: string, text: string): string => {
  const normalizedId = normalizeProjectLessonId(id);
  const normalizedText = normalizeLessonText(text);
  if (needsLessonBulletTextEncoding(normalizedText)) {
    return `- [${normalizedId} ec:v1] ${transformLessonBulletCommentOpeners(normalizedText, "escape")}`;
  }
  const formattedId = PROJECT_LESSON_HEX_ID.test(normalizedId) ? normalizedId : `[${normalizedId}]`;
  return `- ${formattedId} ${normalizedText}`;
};

export interface FormatLessonMetadataOptions {
  readonly extraMetadata?: LessonMetadataRecord | undefined;
  readonly includeCore?: boolean | undefined;
  readonly includeUpdatedAt?: boolean | undefined;
  readonly includeOccurrences?: boolean | undefined;
}

const buildLessonMetadataPayload = (
  entry: LessonWriteEntry,
  options?: FormatLessonMetadataOptions,
): Record<string, unknown> => {
  const payload: Record<string, unknown> = {};
  const includeUpdatedAt =
    options?.includeUpdatedAt ?? (options?.includeCore !== false && entry.updatedAt !== undefined);
  const includeOccurrences =
    options?.includeOccurrences ??
    (options?.includeCore !== false && entry.occurrences !== undefined);
  if (includeUpdatedAt && entry.updatedAt !== undefined) {
    payload.updatedAt = entry.updatedAt;
  }
  if (includeOccurrences && entry.occurrences !== undefined) {
    payload.occurrences = entry.occurrences;
  }
  const roles = entry.roles !== undefined ? normalizeLessonRoles(entry.roles) : [];
  if (roles.length > 0) {
    payload.roles = roles;
  }
  const paths =
    entry.paths !== undefined
      ? [
          ...new Set(
            entry.paths.flatMap((value) => {
              const normalized = normalizeLessonPath(value);
              return normalized === undefined ? [] : [normalized];
            }),
          ),
        ].slice(0, MAX_LESSON_PATHS)
      : [];
  if (paths.length > 0) {
    payload.paths = paths;
  }
  if (entry.severity !== undefined && isLessonSeverity(entry.severity)) {
    payload.severity = entry.severity;
  }
  if (options?.extraMetadata !== undefined) {
    for (const [key, value] of Object.entries(options.extraMetadata)) {
      if (CORE_LESSON_METADATA_KEYS.has(key) || FORBIDDEN_METADATA_KEYS.has(key)) continue;
      if (value === undefined) continue;
      payload[key] = value;
    }
  }
  return payload;
};

const formatMetadataJson = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("--", "\\u002d\\u002d")
    .replaceAll(">", "\\u003e")
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
const formatLessonMetadataPayload = (payload: Record<string, unknown>, indent = "  "): string =>
  `${indent}<!-- ec_lesson: ${formatMetadataJson(payload)} -->`;

export const formatLessonMetadataLine = (
  entry: LessonWriteEntry,
  options?: FormatLessonMetadataOptions,
): string => formatLessonMetadataPayload(buildLessonMetadataPayload(entry, options));

// Multiline lessons normalize whitespace when read. Reuse the authored separators
// around matching words on either side of the edit.
function reviseProseLine(source: string, replacement: string): string {
  const original = source.trimEnd().split(/(\s+)/);
  const revised = replacement.split(/( )/);
  const commonLength = Math.min(original.length, revised.length);
  let prefix = 0;
  while (prefix < commonLength && (prefix % 2 === 1 || original[prefix] === revised[prefix])) {
    revised[prefix] = original[prefix]!;
    prefix++;
  }
  for (let offset = 1; offset <= commonLength - prefix; offset++) {
    if (offset % 2 === 1 && original.at(-offset) !== revised.at(-offset)) break;
    revised[revised.length - offset] = original.at(-offset)!;
  }
  return revised.join("") + source.slice(source.trimEnd().length);
}

function alignProseWordBoundaries(source: string[], revised: string[]) {
  const boundaries = new Uint32Array(source.length + 1);
  const changes = diffArrays(source, revised, { maxEditLength: 128 });
  if (changes === undefined) {
    return (index: number) => Math.min(index, revised.length);
  }
  let before = 0;
  let after = 0;
  for (let index = 0; index < changes.length; index++) {
    const change = changes[index]!;
    if (change.removed) {
      const addition = changes[index + 1];
      const added = addition?.added ? addition.count : 0;
      for (let offset = 1; offset <= change.count; offset++) {
        boundaries[before + offset] =
          after + (offset === change.count ? added : Math.min(offset, added));
      }
      before += change.count;
      after += added;
      if (added > 0) index++;
    } else if (change.added) {
      after += change.count;
    } else {
      for (let offset = 1; offset <= change.count; offset++) {
        boundaries[before + offset] = after + offset;
      }
      before += change.count;
      after += change.count;
    }
  }
  return (index: number) => boundaries[index]!;
}

function restoreInlineComments(
  source: string,
  revised: string,
  notes: ReturnType<typeof projectInlineCommentText>["notes"],
) {
  const before = [...source.matchAll(/\S+/g)];
  const after = [...revised.matchAll(/\S+/g)];
  const align = alignProseWordBoundaries(
    before.map(([word]) => word),
    after.map(([word]) => word),
  );
  const code: InlineCommentSpan[] = [];
  if (revised.includes("`")) {
    scanInlineCommentParagraph(
      [revised],
      [{ lineIndex: 0, contentStartOffset: 0, containersAfterLine: [] }],
      undefined,
      (start, end) => code.push({ start, end }),
    );
  }
  const lastWordEnd = source.trimEnd().length;
  let output = "";
  const comments: InlineCommentSpan[] = [];
  let cursor = 0;
  let wordIndex = 0;
  let codeIndex = 0;
  for (const note of notes) {
    while (wordIndex < before.length && before[wordIndex]!.index < note.offset) wordIndex++;
    const oldWord = before[wordIndex - 1];
    const newWord = after[align(wordIndex) - 1];
    const trailing = note.offset >= lastWordEnd;
    const insideWord =
      oldWord !== undefined &&
      newWord !== undefined &&
      oldWord[0] === newWord[0] &&
      note.offset < oldWord.index + oldWord[0].length;
    const offset = trailing
      ? revised.trimEnd().length
      : newWord === undefined
        ? 0
        : newWord.index + (insideWord ? note.offset - oldWord.index : newWord[0].length);
    let at = Math.max(cursor, offset);
    while (codeIndex < code.length && code[codeIndex]!.end <= at) codeIndex++;
    const inlineCode = code[codeIndex];
    if (inlineCode !== undefined && at > inlineCode.start) {
      // Moving a note out of code must not introduce whitespace inside a visible word.
      at = inlineCode.end + (/^\S*/.exec(revised.slice(inlineCode.end))?.[0].length ?? 0);
    }
    const whitespace = /^\s*/.exec(revised.slice(at))![0];
    const left = revised.slice(cursor, at);
    const needsSpace = (left.match(/\\+$/)?.[0].length ?? 0) % 2 === 1 && !/^\s/.test(note.text);
    output += left + (needsSpace ? " " : "");
    for (const { start, end } of note.spans) {
      comments.push({ start: output.length + start, end: output.length + end });
    }
    output += note.text;
    cursor = note.space ? at + whitespace.length : at;
  }
  return { text: output + revised.slice(cursor), comments };
}

interface ProseAnchor {
  readonly index: number;
  readonly start: number;
  readonly end: number;
}

function preferMoreCompleteProseAnchors(
  prose: ReadonlyArray<{ words: string }>,
  padded: string,
  bulletPrefixEnd: number,
  greedy: ProseAnchor[],
): ProseAnchor[] {
  const last = prose.length - 1;
  if (greedy.length === last) return greedy;

  const lines = prose.flatMap(({ words }, index) => {
    if (index === 0 || !words) return [];
    const phrase = " " + words + " ";
    const minimumStart = Math.max(0, bulletPrefixEnd - words.length + 1);
    const suffixStart = padded.length - phrase.length;
    const firstStart =
      index === last
        ? suffixStart >= minimumStart && padded.startsWith(phrase, suffixStart)
          ? suffixStart
          : -1
        : padded.indexOf(phrase, minimumStart);
    if (firstStart < 0) return [];
    return [
      { index, phrase, firstStart, wordCount: words.split(" ").length, weight: words.length + 1 },
    ];
  });
  const greedyScore = greedy.reduce((score, { start, end }) => score + end - start + 1, 0);
  if (lines.reduce((score, { weight }) => score + weight, 0) <= greedyScore) return greedy;

  const boundaries = [0];
  for (let offset = 1; offset < padded.length; offset++) {
    if (padded[offset] === " ") boundaries.push(offset);
  }
  const matches = (line: (typeof lines)[number], word: number) => {
    const offset = boundaries[word]!;
    return (
      offset === line.firstStart ||
      (line.index !== last && offset > line.firstStart && padded.startsWith(line.phrase, offset))
    );
  };
  let scores = new Uint32Array(boundaries.length);
  let nextScores = new Uint32Array(boundaries.length);
  let crossings = new Uint32Array(boundaries.length);
  let nextCrossings = new Uint32Array(boundaries.length);
  const selected: ProseAnchor[] = [];
  const collect = (first: number, end: number, start: number, stop: number, minimum = 0) => {
    if (first === end || start === stop) return;
    if (end - first === 1) {
      const line = lines[first]!;
      if (line.weight <= minimum) return;
      for (let word = stop - line.wordCount; word >= start; word--) {
        if (!matches(line, word)) continue;
        selected.push({
          index: line.index,
          start: boundaries[word]!,
          end: boundaries[word + line.wordCount]! - 1,
        });
        break;
      }
      return;
    }

    // Carry the optimal path's midpoint across rolling rows so traceback needs no score matrix.
    // Ties prefer skipping a source line, then a replacement word, before taking a match.
    const middle = first + Math.floor((end - first) / 2);
    nextScores.fill(0, start, stop + 1);
    nextCrossings[stop] = stop;
    for (let index = end - 1; index >= first; index--) {
      const line = lines[index]!;
      scores[stop] = 0;
      crossings[stop] = stop;
      for (let word = stop - 1; word >= start; word--) {
        let score = nextScores[word]!;
        let crossing = nextCrossings[word]!;
        if (scores[word + 1]! > score) {
          score = scores[word + 1]!;
          crossing = crossings[word + 1]!;
        }
        const after = word + line.wordCount;
        if (after <= stop && matches(line, word) && nextScores[after]! + line.weight > score) {
          score = nextScores[after]! + line.weight;
          crossing = nextCrossings[after]!;
        }
        scores[word] = score;
        crossings[word] = index >= middle ? word : crossing;
      }
      [scores, nextScores] = [nextScores, scores];
      [crossings, nextCrossings] = [nextCrossings, crossings];
    }
    if (nextScores[start]! <= minimum) return;
    const split = nextCrossings[start]!;
    collect(first, middle, start, split);
    collect(middle, end, split, stop);
  };

  collect(0, lines.length, 0, boundaries.length - 1, greedyScore);
  return selected.length === 0 ? greedy : selected;
}

interface BulletRevision {
  readonly comments: Map<number, ReadonlyArray<InlineCommentSpan>>;
  readonly joinCodeLines: ReadonlyArray<{ first: number; last: number }>;
  readonly deferOpenerSplit: boolean;
  opener: UnclosedCommentOpener | null;
  textStart: number;
}

interface StandaloneLessonComment {
  readonly index: number;
  readonly span: MutableLineSpan;
  readonly metadataBefore?: {
    readonly existing: ReadonlySet<number>;
    readonly insertNew: boolean;
  };
}

function splitLessonComment(
  spans: MutableLineSpan[],
  target: ParsedLesson,
  opener: UnclosedCommentOpener,
): { offset: number; standalone: StandaloneLessonComment } {
  const index = opener.lineIndex;
  const span = spans[index]!;
  const offset = opener.boundedToContainer
    ? tryConsumeListItemMarker(
        createLineCursor(spans[target.bulletLineIndex]!.text),
        false,
        Infinity,
      )!.relativeContentIndent
    : 0;
  const standalone = { text: " ".repeat(offset) + span.text.slice(opener.offset), eol: span.eol };
  span.text = span.text.slice(0, opener.offset).trimEnd();
  span.eol ||= detectDocumentEol(spans, index);
  // A standalone, unbounded comment ends the item before any metadata after its closer.
  const metadataBefore = opener.boundedToContainer
    ? undefined
    : {
        existing: new Set(target.metadataLineIndices.filter((lineIndex) => lineIndex > index)),
        insertNew: target.metadataInsertAfterLineIndex >= index,
      };
  return {
    offset,
    standalone: {
      index,
      span: standalone,
      ...(metadataBefore === undefined ? {} : { metadataBefore }),
    },
  };
}

function reviseBullet(
  spans: MutableLineSpan[],
  target: ParsedLesson,
  updated: LessonWriteEntry,
  removed: Set<number>,
  insertions: Map<number, MutableLineSpan>,
  revision?: BulletRevision,
): StandaloneLessonComment | undefined {
  const line = spans[target.bulletLineIndex]!;
  const { idStart, textStart, textEnd, encoded } = target.bulletSource;
  const id = normalizeProjectLessonId(updated.id);
  const replaceText = updated.text !== target.entry.text;
  const authored = replaceText ? normalizeLessonText(updated.text) : "";
  const needsEncoding = encoded || (replaceText && needsLessonBulletTextEncoding(authored));
  let header = line.text.slice(0, textStart);
  const rawId = target.bulletSource.rawId;
  if (!target.hasExplicitId || id !== target.entry.id || encoded !== needsEncoding) {
    const bracketed = target.hasExplicitId && line.text[idStart] === "[";
    const nameStart = bracketed ? idStart + 1 : idStart;
    let replacement = target.hasExplicitId && id === target.entry.id ? rawId : id;
    if (needsEncoding && !encoded) replacement += " ec:v1";
    if (!bracketed && (needsEncoding || !PROJECT_LESSON_HEX_ID.test(id)))
      replacement = `[${replacement}]`;
    if (!target.hasExplicitId) replacement += " ";
    header = header.slice(0, nameStart) + replacement + header.slice(nameStart + rawId.length);
  }

  line.text = header + line.text.slice(textStart);
  if (!replaceText) return;
  if (revision !== undefined) revision.textStart = header.length;

  const replacementText = needsEncoding
    ? transformLessonBulletCommentOpeners(authored, "escape")
    : authored;
  const opener = target.unclosedCommentOpener;
  let comment = opener;
  const prose = [target.bulletLineIndex, ...target.continuationLineIndices].map((index) => {
    const span = spans[index]!;
    const bullet = index === target.bulletLineIndex;
    const beforeComment = span.text.slice(
      0,
      opener?.lineIndex === index ? opener.offset : undefined,
    );
    const start = bullet ? header.length : beforeComment.length - beforeComment.trimStart().length;
    const end = bullet ? header.length + textEnd - textStart : beforeComment.trimEnd().length;
    const comments = target.closedInlineComments?.get(index)?.map(({ start, end }) => ({
      start: start + (bullet ? header.length - textStart : 0),
      end: end + (bullet ? header.length - textStart : 0),
    }));
    const projected = projectInlineCommentText(span.text, start, end, comments);
    return {
      index,
      span,
      start,
      end,
      comments,
      ...projected,
      words: normalizeLessonText(projected.text),
    };
  });

  const padded = " " + replacementText + " ";
  const bulletWords = prose[0]!.words;
  const bulletPrefixEnd = padded.startsWith(" " + bulletWords + " ") ? bulletWords.length : -1;

  // Pin a matching suffix so repeated prose cannot pull a last line into an earlier gap.
  const suffix: ProseAnchor[] = [];
  let suffixStart = replacementText.length;
  let last = prose.length - 1;
  for (; last > 0; last--) {
    const { words } = prose[last]!;
    const start = suffixStart - words.length;
    if (
      !words ||
      start <= 0 ||
      suffixStart <= bulletPrefixEnd ||
      !padded.startsWith(" " + words + " ", start)
    ) {
      break;
    }
    suffix.push({ index: last, start, end: suffixStart });
    suffixStart = start - 1;
  }

  const anchors: typeof suffix = [];
  let searchFrom = 0;
  for (let index = 1; index <= last; index++) {
    const { words } = prose[index]!;
    if (!words) continue;
    const phrase = " " + words + " ";
    let start = padded.indexOf(phrase, searchFrom);
    // Words wholly inside the matching bullet prefix are not a continuation.
    if (start >= 0 && start + words.length <= bulletPrefixEnd) {
      start = padded.indexOf(phrase, bulletPrefixEnd + 1);
    }
    const end = start + words.length;
    if (start < 0 || end > suffixStart) continue;
    // Extra prose after the last source line belongs to that line's edit.
    if (index === prose.length - 1 && end !== suffixStart) continue;
    anchors.push({ index, start, end });
    searchFrom = end + 1;
  }
  anchors.push(...suffix.reverse());
  const openerPart =
    opener === null ? undefined : prose.find(({ index }) => index === opener.lineIndex);
  const commentSeparator = (text: string, suffix: string) =>
    opener !== null && suffix.startsWith("<!--") && (text.match(/\\+$/)?.[0].length ?? 0) % 2 === 1
      ? " "
      : "";
  const renderRange = (
    first: number,
    end: number,
    replacement: string,
    keepSpacing = true,
    promoted?: number,
  ) => {
    const changed = prose[first]!;
    const commentPart =
      openerPart !== undefined &&
      openerPart.index >= changed.index &&
      openerPart.index <= prose[end]!.index
        ? openerPart
        : undefined;
    const tail = commentPart ?? prose[promoted ?? first]!;
    const suffix = tail.span.text.slice(tail.end);
    const text =
      promoted === undefined &&
      ((keepSpacing && (first > 0 || end < prose.length - 1)) ||
        (first === end && changed.notes.length > 0))
        ? reviseProseLine(changed.text, replacement)
        : replacement;
    let revisedProse = text;
    let comments: InlineCommentSpan[] = [];
    if (target.closedInlineComments !== undefined) {
      let source = "";
      const notes: typeof changed.notes = [];
      for (let index = first; index <= end; index++) {
        const part = prose[index]!;
        if (source !== "") source += " ";
        for (const note of part.notes) notes.push({ ...note, offset: source.length + note.offset });
        source += part.text;
      }
      if (notes.length > 0) {
        const restored = restoreInlineComments(source, text, notes);
        revisedProse = restored.text;
        comments = restored.comments.map(({ start, end }) => ({
          start: changed.start + start,
          end: changed.start + end,
        }));
      }
    }
    const revised =
      changed.span.text.slice(0, changed.start) +
      revisedProse +
      commentSeparator(revisedProse, suffix);
    return {
      text: revised + suffix,
      comments,
      commentOffset: commentPart === undefined ? null : revised.length + suffix.indexOf("<!--"),
    };
  };

  const ranges: Array<{
    first: number;
    end: number;
    replacement?: string;
    promoted?: number;
    joinedCode?: boolean;
  }> = [];
  const allowsContinuation = (text: string) => {
    // Probe the exact physical line in an open list paragraph, independent of inline prose.
    const lines = [header + "prose", text];
    return (
      scanBulletBody(lines, 0, scanDocumentLexicalState(lines)).continuationLineIndices.length > 0
    );
  };
  const planGap = (first: number, end: number, replacement: string) => {
    if (
      first === 0 &&
      bulletWords &&
      (replacement === bulletWords || (end > 0 && replacement.startsWith(bulletWords + " ")))
    ) {
      ranges.push({ first: 0, end: 0 });
      first++;
      replacement = replacement.slice(bulletWords.length + 1);
    }
    const commented =
      target.closedInlineComments !== undefined &&
      prose.slice(first, end + 1).some(({ notes }) => notes.length > 0);
    if (first > 0 && replacement === "") {
      if (!commented) {
        for (let index = first; index <= end; index++) removed.add(prose[index]!.index);
        return;
      }
      const previous = ranges.pop()!;
      first = previous.first;
      replacement = previous.replacement ?? prose[first]!.words;
    } else if (commented && end > first) {
      const parts = prose.slice(first, end + 1).map(({ words }) => words.match(/\S+/g) ?? []);
      const revised = replacement.match(/\S+/g) ?? [];
      const align = alignProseWordBoundaries(parts.flat(), revised);
      let before = 0;
      let after = 0;
      const split = parts.map((words, offset) => {
        before += words.length;
        const boundary = first + offset === end ? revised.length : align(before);
        const text = revised.slice(after, boundary).join(" ");
        after = boundary;
        return text;
      });
      if (
        split.every(
          (text, offset) =>
            text !== "" &&
            (first + offset === 0 ||
              allowsContinuation(renderRange(first + offset, first + offset, text).text)),
        )
      ) {
        for (const [offset, text] of split.entries()) {
          const index = first + offset;
          ranges.push({
            first: index,
            end: index,
            ...(text === prose[index]!.words ? {} : { replacement: text }),
          });
        }
        return;
      }
    }
    if (first > end) {
      const next = prose[first]!;
      const previous = prose[end]!;
      const text = next.span.text.slice(0, next.start) + replacement;
      if (allowsContinuation(text)) {
        insertions.set(previous.index, { text, eol: previous.span.eol });
        return;
      }
      const merged = ranges.pop()!;
      first = merged.first;
      replacement = (merged.replacement ?? prose[first]!.words) + " " + replacement;
    }
    while (first > 0 && !allowsContinuation(renderRange(first, end, replacement).text)) {
      const previous = ranges.pop()!;
      first = previous.first;
      replacement = (previous.replacement ?? prose[first]!.words) + " " + replacement;
    }
    ranges.push({ first, end, replacement });
  };

  let first = 0;
  let start = 0;
  for (const anchor of preferMoreCompleteProseAnchors(prose, padded, bulletPrefixEnd, anchors)) {
    const gap = replacementText.slice(start, anchor.start).trim();
    const index = anchor.index;
    if (first === 0 && gap === "") {
      // The bullet needs visible text even when its whole original line is deleted.
      const source = prose[index]!;
      ranges.push({
        first,
        end: index,
        replacement: source.text,
        promoted: index,
      });
    } else {
      planGap(first, index - 1, gap);
      ranges.push({ first: index, end: index });
    }
    first = index + 1;
    start = anchor.end;
  }
  planGap(first, prose.length - 1, replacementText.slice(start).trimStart());

  for (const join of revision?.joinCodeLines ?? []) {
    const from = ranges.findIndex(({ first }) => prose[first]!.index === join.first);
    const through = ranges.findIndex(({ first }) => prose[first]!.index === join.last);
    if (from < 0 || through <= from) continue;
    const joined = ranges.slice(from, through + 1);
    ranges.splice(from, joined.length, {
      first: joined[0]!.first,
      end: joined.at(-1)!.end,
      replacement: normalizeLessonText(
        joined.map(({ first, replacement }) => replacement ?? prose[first]!.words).join(" "),
      ),
      joinedCode: true,
    });
  }

  const onlyBullet = ranges.length === 1;
  for (const range of ranges) {
    const { first, end, replacement, promoted, joinedCode } = range;
    const text = onlyBullet ? replacementText : replacement;
    const changed = prose[first]!;
    if (text === undefined) {
      if (changed.comments !== undefined) revision?.comments.set(changed.index, changed.comments);
      continue;
    }
    const revised = renderRange(first, end, text, !onlyBullet && !joinedCode, promoted);
    changed.span.text = revised.text;
    revision?.comments.set(changed.index, revised.comments);
    if (joinedCode || promoted !== undefined || end === prose.length - 1) {
      changed.span.eol = prose[end]!.span.eol;
    }
    for (let index = first + 1; index <= end; index++) removed.add(prose[index]!.index);
    if (opener !== null && revised.commentOffset !== null) {
      comment = { ...opener, lineIndex: changed.index, offset: revised.commentOffset };
    }
  }
  if (comment === null) return;
  if (openerPart !== undefined && removed.has(comment.lineIndex)) {
    const commentLineIndex = comment.lineIndex;
    const retained = prose.findLast(
      ({ index }) => index < commentLineIndex && !removed.has(index),
    )!;
    const suffix = openerPart.span.text.slice(openerPart.end);
    retained.span.text += commentSeparator(retained.span.text, suffix);
    comment = {
      ...comment,
      lineIndex: retained.index,
      offset: retained.span.text.length + suffix.indexOf("<!--"),
    };
    retained.span.text += suffix;
    retained.span.eol = openerPart.span.eol;
  }

  if (revision !== undefined) {
    revision.opener = comment;
    if (revision.deferOpenerSplit) return;
  }

  // The new prose can pair with a backtick past the old opener. Let the document scanner
  // find the real paragraph boundary before deciding whether the comment needs its own block.
  const lines: string[] = [];
  let commentIndex = -1;
  for (const [index, span] of spans.entries()) {
    if (!removed.has(index)) {
      if (index === comment.lineIndex) commentIndex = lines.length;
      lines.push(span.text);
    }
    const inserted = insertions.get(index);
    if (inserted !== undefined) lines.push(inserted.text);
  }
  const info = scanDocumentLexicalState(lines).lines[commentIndex];
  if (
    info?.commentOpenOffset === comment.offset &&
    info.commentBoundedToContainer === comment.boundedToContainer
  ) {
    return;
  }
  const { offset, standalone } = splitLessonComment(spans, target, comment);
  if (revision !== undefined) revision.opener = { ...comment, offset };
  return standalone;
}

function reviseBulletKeepingInlineComments(
  spans: MutableLineSpan[],
  target: ParsedLesson,
  updated: LessonWriteEntry,
  removed: Set<number>,
  insertions: Map<number, MutableLineSpan>,
) {
  if (
    target.closedInlineComments === undefined ||
    updated.text === target.entry.text ||
    !updated.text.includes("`")
  ) {
    return reviseBullet(spans, target, updated, removed, insertions);
  }

  const bulletLine = target.bulletLineIndex;
  const indices = [bulletLine, ...target.continuationLineIndices];
  const originalNotes = indices.flatMap((index) =>
    (target.closedInlineComments?.get(index) ?? []).map(({ start, end }) =>
      spans[index]!.text.slice(start, end),
    ),
  );
  const originalOpener = target.unclosedCommentOpener;
  const originalLexical =
    originalOpener === null ? undefined : scanDocumentLexicalState(spans.map(({ text }) => text));

  const render = ({
    joinCodeLines = [],
    deferOpenerSplit = false,
  }: Partial<Pick<BulletRevision, "joinCodeLines" | "deferOpenerSplit">> = {}) => {
    const draft = spans.slice();
    for (const index of indices) draft[index] = { ...spans[index]! };
    const edits = { removed: new Set<number>(), insertions: new Map<number, MutableLineSpan>() };
    const revision: BulletRevision = {
      comments: new Map(),
      joinCodeLines,
      deferOpenerSplit,
      opener: null,
      textStart: 0,
    };
    const standalone = reviseBullet(
      draft,
      target,
      updated,
      edits.removed,
      edits.insertions,
      revision,
    );
    return { draft, ...edits, revision, standalone };
  };

  const check = (candidate: ReturnType<typeof render>) => {
    const { draft, removed, insertions, revision, standalone } = candidate;
    const lines: string[] = [];
    const lineMap = new Map<number, number>();
    const sourceIndices: Array<number | undefined> = [];
    let standaloneIndex = -1;
    const pushSourceLine = (index: number) => {
      if (removed.has(index)) return;
      sourceIndices[lines.length] = index;
      lineMap.set(index, lines.length);
      lines.push(draft[index]!.text);
    };
    for (const [index] of draft.entries()) {
      if (!standalone?.metadataBefore?.existing.has(index)) pushSourceLine(index);
      const inserted = insertions.get(index);
      if (inserted !== undefined) lines.push(inserted.text);
      if (standalone?.index === index) {
        for (const metadataIndex of standalone.metadataBefore?.existing ?? []) {
          pushSourceLine(metadataIndex);
        }
        standaloneIndex = lines.length;
        lines.push(standalone.span.text);
      }
    }
    const code: Array<{ start: number; end: number; first: number; last: number }> = [];
    const lexical = scanDocumentLexicalState(lines, (start, end, first, last) => {
      code.push({ start, end, first, last });
    });
    const bulletStart = lineMap.get(bulletLine)!;
    const bulletInfo = lexical.lines[bulletStart];
    const bullet =
      bulletInfo?.kind === "paragraph" && bulletInfo.topListItemStartLine === bulletStart
        ? parseProjectLessonBullet(lines, bulletStart, false, lexical)
        : undefined;
    const bulletLines = [bulletStart, ...(bullet?.continuationLineIndices ?? [])];
    const active = bulletLines.flatMap((line) =>
      (lexical.lines[line]?.closedInlineComments ?? []).map(({ start, end }) => ({
        line,
        start,
        end,
      })),
    );
    const notes = indices.flatMap((index) =>
      (revision.comments.get(index) ?? []).map(({ start, end }) => ({
        index,
        line: lineMap.get(index)!,
        start,
        end,
      })),
    );
    const activeEnds = new Map(active.map(({ line, start, end }) => [`${line}:${start}`, end]));
    const inactive = notes.filter(
      ({ line, start, end }) => activeEnds.get(`${line}:${start}`) !== end,
    );
    const joins = code.flatMap(({ start, end, first, last }) => {
      if (
        first === last ||
        !inactive.some(
          ({ line, start: offset }) =>
            (line > first || (line === first && offset > start)) &&
            (line < last || (line === last && offset < end)),
        ) ||
        notes.some(
          ({ line, start, end: noteEnd }) => line === last && start < end && end <= noteEnd,
        )
      )
        return [];
      const from = sourceIndices[first];
      const through = sourceIndices[last];
      return from !== undefined && through !== undefined ? [{ first: from, last: through }] : [];
    });
    const opener = revision.opener;
    let openerMatches = originalOpener === null && opener === null;
    if (originalOpener !== null && opener !== null) {
      const line = standalone === undefined ? lineMap.get(opener.lineIndex)! : standaloneIndex;
      const info = lexical.lines[line];
      openerMatches =
        info?.commentOpenOffset === opener.offset &&
        info.commentBoundedToContainer === originalOpener.boundedToContainer &&
        lines[line]?.slice(opener.offset) ===
          spans[originalOpener.lineIndex]!.text.slice(originalOpener.offset);
      let nextLine = line + 1;
      for (
        let index = originalOpener.lineIndex + 1;
        openerMatches && index < spans.length;
        index++, nextLine++
      ) {
        const before = originalLexical!.lines[index]!;
        if (before.kind !== "comment_continuation") break;
        const after = lexical.lines[nextLine];
        openerMatches =
          lineMap.get(index) === nextLine &&
          after?.kind === "comment_continuation" &&
          after.commentCloseOffset === before.commentCloseOffset;
      }
      openerMatches &&= lexical.lines[nextLine]?.kind !== "comment_continuation";
    }
    const valid =
      bullet?.text === normalizeLessonText(updated.text) &&
      bullet.metadataLineIndices.length === target.metadataLineIndices.length &&
      target.metadataLineIndices.every(
        (index, order) => lineMap.get(index) === bullet.metadataLineIndices[order],
      ) &&
      openerMatches &&
      inactive.length === 0 &&
      active.length === originalNotes.length &&
      notes.length === active.length &&
      active.every(
        ({ line, start, end }, order) => lines[line]!.slice(start, end) === originalNotes[order],
      );
    return { valid, notes, inactive, joins, code, sourceIndices, openerMatches };
  };

  const accept = (candidate: ReturnType<typeof render>, checked = check(candidate)) =>
    checked.valid ? candidate : undefined;

  const moveNotes = (
    candidate: ReturnType<typeof render>,
    notes: ReturnType<typeof check>["notes"],
    destination: number,
    offset: number,
    separator: string,
  ) => {
    const { draft, revision, standalone } = candidate;
    let prefix = "";
    const leading: InlineCommentSpan[] = [];
    for (const { index, start, end } of notes) {
      const text = draft[index]!.text.slice(start, end);
      const at = offset + prefix.length;
      leading.push({ start: at, end: at + text.length });
      prefix += text + separator;
    }
    for (const { index, start, end } of notes.toReversed()) {
      const line = draft[index]!;
      const contentStart = index === bulletLine ? revision.textStart : 0;
      let from = start;
      if (end === line.text.length || /\s/.test(line.text[end]!)) {
        while (from > contentStart && /\s/.test(line.text[from - 1]!)) from--;
      }
      const shift = end - from;
      line.text = line.text.slice(0, from) + line.text.slice(end);
      revision.comments.set(
        index,
        revision.comments
          .get(index)!
          .flatMap((note) =>
            note.start < start
              ? [note]
              : note.start === start
                ? []
                : [{ start: note.start - shift, end: note.end - shift }],
          ),
      );
      if (standalone === undefined && revision.opener?.lineIndex === index) {
        revision.opener = { ...revision.opener, offset: revision.opener.offset - shift };
      }
    }
    const line = draft[destination]!;
    line.text = line.text.slice(0, offset) + prefix + line.text.slice(offset);
    const remaining = revision.comments.get(destination) ?? [];
    revision.comments.set(destination, [
      ...remaining.filter(({ start }) => start < offset),
      ...leading,
      ...remaining
        .filter(({ start }) => start >= offset)
        .map(({ start, end }) => ({ start: start + prefix.length, end: end + prefix.length })),
    ]);
    if (standalone === undefined && revision.opener?.lineIndex === destination) {
      revision.opener = { ...revision.opener, offset: revision.opener.offset + prefix.length };
    }
  };

  const acceptWithOpener = (candidate: ReturnType<typeof render>) => {
    const { draft, revision, standalone } = candidate;
    const prefixed = check(candidate);
    if (!prefixed.openerMatches && standalone === undefined && revision.opener !== null) {
      const split = splitLessonComment(draft, target, revision.opener);
      revision.opener = { ...revision.opener, offset: split.offset };
      return accept({ ...candidate, standalone: split.standalone });
    }
    return accept(candidate, prefixed);
  };

  const tryWithLeadingNotes = (
    candidate: ReturnType<typeof render>,
    notes: ReturnType<typeof check>["notes"],
  ) => {
    moveNotes(candidate, notes, bulletLine, candidate.revision.textStart, " ");
    return acceptWithOpener(candidate);
  };

  const tryWithLocalNotes = (
    candidate: ReturnType<typeof render>,
    checked: ReturnType<typeof check>,
  ) => {
    const moves = new Map<
      (typeof checked.code)[number],
      { index: number; notes: typeof checked.notes }
    >();
    for (const note of checked.inactive) {
      const span = checked.code.find(
        ({ first, last, start, end }) =>
          (first < note.line || (first === note.line && start < note.start)) &&
          (last > note.line || (last === note.line && note.start < end)),
      );
      if (span === undefined) return;
      const index = checked.sourceIndices[span.first];
      // A separate destination line must already be part of the prose edit.
      if (
        index === undefined ||
        (index !== note.index && candidate.draft[index]!.text === spans[index]!.text)
      ) {
        return;
      }
      const grouped = moves.get(span);
      if (grouped === undefined) moves.set(span, { index, notes: [note] });
      else grouped.notes.push(note);
    }
    if (moves.size === 0) return;
    const local = render({ deferOpenerSplit: true });
    // Moving right to left keeps the original offsets valid for the remaining code spans.
    for (const [{ start }, { index, notes }] of [...moves].reverse()) {
      const line = local.draft[index]!.text;
      const separator = /\s/.test(line[start - 1] ?? "") ? " " : "";
      moveNotes(local, notes, index, start, separator);
    }
    return acceptWithOpener(local);
  };

  const base = render();
  const initial = check(base);
  let candidate = accept(base, initial);
  if (candidate === undefined && initial.inactive.some(({ index }) => index !== bulletLine)) {
    candidate = tryWithLocalNotes(base, initial);
  }
  if (candidate === undefined) {
    // Carry earlier notes with the last swallowed one to retain comment order.
    const lastInactive = initial.inactive.at(-1);
    const prefixCount = lastInactive === undefined ? 0 : initial.notes.indexOf(lastInactive) + 1;
    if (prefixCount > 0) {
      candidate = tryWithLeadingNotes(base, initial.notes.slice(0, prefixCount));
    }
    // Moving only that prefix can expose a later note to the revised code span.
    if (
      candidate === undefined &&
      initial.notes.length > 0 &&
      (prefixCount < initial.notes.length || base.standalone !== undefined)
    ) {
      const inline = render({ deferOpenerSplit: true });
      candidate = tryWithLeadingNotes(inline, check(inline).notes);
    }
  }
  if (candidate === undefined && initial.joins.length > 0) {
    candidate = accept(render({ joinCodeLines: initial.joins }));
  }
  if (candidate === undefined)
    throw new Error("Could not revise lesson text without changing handwritten comments");

  for (const index of indices) spans[index] = candidate.draft[index]!;
  for (const index of candidate.removed) removed.add(index);
  for (const [index, span] of candidate.insertions) insertions.set(index, span);
  return candidate.standalone;
}

// Metadata has already passed JSON.parse. Split only at top-level commas so retained members
// keep their original spelling, including escapes, whitespace, and nested value formatting.
function metadataMemberSlices(jsonBody: string): string[] {
  if (!jsonBody.trim()) return [];
  const members: string[] = [];
  let depth = 0;
  let start = 0;
  for (const token of jsonBody.matchAll(/"(?:\\.|[^"\\])*"|[[\]{},]/g)) {
    switch (token[0]) {
      case "[":
      case "{":
        depth++;
        break;
      case "]":
      case "}":
        depth--;
        break;
      case ",":
        if (depth === 0) {
          members.push(jsonBody.slice(start, token.index));
          start = token.index + 1;
        }
    }
  }
  members.push(jsonBody.slice(start));
  return members;
}

function reviseExistingMetadata(
  spans: MutableLineSpan[],
  target: ParsedLesson,
  baseline: LessonMetadataRecord,
  desired: LessonMetadataRecord,
  removed: Set<number>,
): void {
  const changes = new Set(
    [...Object.keys(baseline), ...Object.keys(desired)].filter(
      (key) => JSON.stringify(baseline[key]) !== JSON.stringify(desired[key]),
    ),
  );
  if (changes.size === 0) return;
  // Later comments and duplicate keys win on read. Replace only the winning value, but
  // remove every occurrence of a deleted key so an earlier value cannot reappear.
  for (let index = target.metadataLineIndices.length - 1; index >= 0; index--) {
    const lineIndex = target.metadataLineIndices[index]!;
    const line = spans[lineIndex]!;
    const start = line.text.indexOf("{") + 1;
    const end = line.text.lastIndexOf("}");
    const body = line.text.slice(start, end);
    const members = metadataMemberSlices(body);
    const kept: string[] = [];
    for (let pos = members.length - 1; pos >= 0; pos--) {
      const member = members[pos]!;
      const match = /^\s*("(?:\\.|[^"\\])*")\s*:\s*/.exec(member)!;
      const key = JSON.parse(match[1]!) as string;
      if (!changes.has(key)) {
        kept.push(member);
      } else if (Object.hasOwn(desired, key)) {
        kept.push(
          member.slice(0, match[0].length) +
            formatMetadataJson(desired[key]) +
            member.slice(member.trimEnd().length),
        );
        changes.delete(key);
      }
    }
    kept.reverse();
    if (index === 0) {
      for (const key of changes) {
        if (Object.hasOwn(desired, key))
          kept.push(formatMetadataJson(key) + ":" + formatMetadataJson(desired[key]));
      }
    }
    if (kept.length === 0 && members.length > 0) {
      removed.add(lineIndex);
    } else if (kept.length > 0) {
      const originalPadding = members.length === 0 ? body : "";
      line.text =
        line.text.slice(0, start) + originalPadding + kept.join(",") + line.text.slice(end);
    }
  }
}

export const applyLessonUpdate = (
  source: LessonDocumentSource,
  target: ParsedLesson,
  updated: LessonWriteEntry,
  options?: {
    readonly extraMetadata?: LessonMetadataRecord | undefined;
    readonly updateBulletLine?: boolean | undefined;
    readonly includeUpdatedAt?: boolean | undefined;
    readonly includeOccurrences?: boolean | undefined;
  },
): string => {
  const { spans, hadFinalNewline, hasBom } = resolveDocumentSpans(source);
  const extraMetadata =
    options !== undefined && "extraMetadata" in options
      ? options.extraMetadata
      : target.extraMetadata;
  const includeUpdatedAt =
    options?.includeUpdatedAt ??
    (updated.updatedAt !== undefined &&
      (target.hasExplicitUpdatedAt || updated.updatedAt !== target.entry.updatedAt));
  const includeOccurrences =
    options?.includeOccurrences ??
    (updated.occurrences !== undefined &&
      (target.hasExplicitOccurrences || updated.occurrences !== target.entry.occurrences));
  const payload = buildLessonMetadataPayload(updated, {
    extraMetadata,
    includeUpdatedAt,
    includeOccurrences,
  });
  const indicesToRemove = new Set<number>();
  const insertions = new Map<number, MutableLineSpan>();
  const standaloneComment = options?.updateBulletLine
    ? reviseBulletKeepingInlineComments(spans, target, updated, indicesToRemove, insertions)
    : undefined;

  const baseline = buildLessonMetadataPayload(target.entry, {
    extraMetadata: target.extraMetadata,
    includeUpdatedAt: target.hasExplicitUpdatedAt,
    includeOccurrences: target.hasExplicitOccurrences,
  });
  reviseExistingMetadata(spans, target, baseline, payload, indicesToRemove);
  const output: MutableLineSpan[] = [];
  const insertMetadata = target.metadataLineIndices.length === 0 && Object.keys(payload).length > 0;
  const newMetadataBeforeIndex = standaloneComment?.metadataBefore?.insertNew
    ? standaloneComment.index
    : undefined;
  const newMetadataIndex = newMetadataBeforeIndex ?? target.metadataInsertAfterLineIndex;
  for (const [index, span] of spans.entries()) {
    if (!indicesToRemove.has(index) && !standaloneComment?.metadataBefore?.existing.has(index))
      output.push(span);
    const inserted = insertions.get(index);
    if (inserted !== undefined) output.push(inserted);
    const standalone = standaloneComment?.index === index ? standaloneComment : undefined;
    if (standalone !== undefined) {
      for (const metadataIndex of standalone.metadataBefore?.existing ?? []) {
        if (indicesToRemove.has(metadataIndex)) continue;
        const metadata = spans[metadataIndex]!;
        output.push(
          metadata.eol ? metadata : { ...metadata, eol: detectDocumentEol(spans, index) },
        );
      }
      if (newMetadataBeforeIndex !== index) output.push(standalone.span);
    }
    if (insertMetadata && index === newMetadataIndex) {
      const bullet = spans[target.bulletLineIndex]!.text;
      const itemIndent = tryConsumeListItemMarker(
        createLineCursor(bullet),
        false,
        Infinity,
      )!.relativeContentIndent;
      const opener = target.unclosedCommentOpener;
      const outsideItem =
        opener &&
        index !== newMetadataBeforeIndex &&
        index !== target.bulletLineIndex &&
        peekLeadingSpaces(createLineCursor(span.text)).width < itemIndent;
      const indent = opener?.boundedToContainer ? "" : " ".repeat(outsideItem ? 2 : itemIndent);
      const eol = span.eol || detectDocumentEol(spans, index);
      if (output.length > 0 && !output.at(-1)!.eol) output.at(-1)!.eol = eol;
      output.push({ text: formatLessonMetadataPayload(payload, indent), eol });
    }
    if (standalone !== undefined && newMetadataBeforeIndex === index) output.push(standalone.span);
  }
  if (!hadFinalNewline && output.length > 0) output.at(-1)!.eol = "";
  return joinSpans(output, hasBom);
};

export const applyLessonInsert = (
  source: LessonDocumentSource,
  lesson: LessonWriteEntry,
  options?: {
    readonly extraMetadata?: LessonMetadataRecord | undefined;
    readonly includeUpdatedAt?: boolean | undefined;
    readonly includeOccurrences?: boolean | undefined;
  },
): string => {
  const { spans, hadFinalNewline, hasBom } = resolveDocumentSpans(source);
  const wantedHeading = `## ${lesson.date}`;
  const payload = buildLessonMetadataPayload(lesson, {
    extraMetadata: options?.extraMetadata,
    includeUpdatedAt: options?.includeUpdatedAt,
    includeOccurrences: options?.includeOccurrences,
  });
  const entryLines =
    Object.keys(payload).length > 0
      ? [formatLessonBulletLine(lesson.id, lesson.text), formatLessonMetadataPayload(payload)]
      : [formatLessonBulletLine(lesson.id, lesson.text)];

  const texts = spans.map((span) => span.text);
  const { lines: lexicalLines, unclosedStartIndex } = scanDocumentLexicalState(texts);

  let headingIndex = -1;
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const info = lexicalLines[i]!;
    if (info.opaque || info.containerDepth !== 0) continue;
    if (info.kind === "heading" && spans[i]!.text.match(LESSON_DATE_HEADING)?.[1] === lesson.date) {
      headingIndex = i;
      break;
    }
  }

  if (headingIndex !== -1) {
    let sectionEnd = spans.length;
    for (let i = headingIndex + 1; i < spans.length; i += 1) {
      const info = lexicalLines[i]!;
      if (info.kind === "heading" && info.containerDepth === 0) {
        sectionEnd = i;
        break;
      }
    }
    if (
      unclosedStartIndex !== -1 &&
      unclosedStartIndex > headingIndex &&
      unclosedStartIndex < sectionEnd
    ) {
      sectionEnd = unclosedStartIndex;
    }
    let insertAt = sectionEnd;
    while (insertAt > headingIndex + 1 && spans[insertAt - 1]!.text.trim() === "") {
      insertAt -= 1;
    }
    const eol = detectDocumentEol(spans, insertAt - 1);
    const needsLeadingBlankAfterHtml =
      insertAt > headingIndex + 1 && lexicalLines[insertAt - 1]?.requiresBlankLineAfter === true;
    const needsTrailingBlankBeforeUnclosed =
      insertAt === unclosedStartIndex &&
      insertAt < spans.length &&
      /^\s+\S/.test(spans[insertAt]!.text);
    const toInsertTexts =
      insertAt === headingIndex + 1
        ? [
            "",
            ...entryLines,
            ...(insertAt < spans.length && spans[insertAt]!.text !== "" ? [""] : []),
          ]
        : [
            ...(needsLeadingBlankAfterHtml ? [""] : []),
            ...entryLines,
            ...(needsTrailingBlankBeforeUnclosed ? [""] : []),
          ];
    if (insertAt === spans.length) {
      if (spans.length > 0 && spans[spans.length - 1]!.eol === "") {
        spans[spans.length - 1] = { text: spans[spans.length - 1]!.text, eol };
      }
      spans.push(
        ...toInsertTexts.map((text, idx) => ({
          text,
          eol: idx < toInsertTexts.length - 1 ? eol : hadFinalNewline ? eol : ("" as const),
        })),
      );
    } else {
      spans.splice(insertAt, 0, ...toInsertTexts.map((text) => ({ text, eol })));
    }
    return joinSpans(spans, hasBom);
  }

  if (spans.length === 0) {
    return `${hasBom ? "\uFEFF" : ""}${[wantedHeading, "", ...entryLines].join("\n")}`;
  }
  if (unclosedStartIndex !== -1) {
    let insertAt = unclosedStartIndex;
    while (insertAt > 0 && spans[insertAt - 1]!.text.trim() === "") {
      insertAt -= 1;
    }
    const eol = detectDocumentEol(spans, insertAt > 0 ? insertAt - 1 : 0);
    const needsTrailingBlank = insertAt < spans.length && spans[insertAt]!.text.trim() !== "";
    const toInsertTexts =
      insertAt === 0
        ? [wantedHeading, "", ...entryLines, ...(needsTrailingBlank ? [""] : [])]
        : ["", wantedHeading, "", ...entryLines, ...(needsTrailingBlank ? [""] : [])];
    spans.splice(insertAt, 0, ...toInsertTexts.map((text) => ({ text, eol })));
    return joinSpans(spans, hasBom);
  }
  const eol = detectDocumentEol(spans, spans.length - 1);
  if (spans[spans.length - 1]!.eol === "") {
    spans[spans.length - 1] = { text: spans[spans.length - 1]!.text, eol };
  }
  const toAppendTexts =
    spans[spans.length - 1]!.text.trim() === ""
      ? [wantedHeading, "", ...entryLines]
      : ["", wantedHeading, "", ...entryLines];
  spans.push(
    ...toAppendTexts.map((text, idx) => ({
      text,
      eol: idx < toAppendTexts.length - 1 ? eol : hadFinalNewline ? eol : ("" as const),
    })),
  );
  return joinSpans(spans, hasBom);
};

export const applyLessonRemove = (source: LessonDocumentSource, target: ParsedLesson): string => {
  const { spans: original, hadFinalNewline, hasBom } = resolveDocumentSpans(source);
  const originalLastIndex = original.length - 1;
  const indicesToRemove = new Set<number>([
    target.bulletLineIndex,
    ...target.continuationLineIndices,
    ...target.metadataLineIndices,
  ]);
  const opener = target.unclosedCommentOpener;
  let closeCommentAfterLine: number | null = null;
  if (opener !== null && indicesToRemove.has(opener.lineIndex)) {
    if (!opener.boundedToContainer) {
      original[opener.lineIndex] = {
        text: original[opener.lineIndex]!.text.slice(opener.offset),
        eol: original[opener.lineIndex]!.eol,
      };
      indicesToRemove.delete(opener.lineIndex);
    } else if (opener.commentContinuationEndLine !== null) {
      original[opener.lineIndex] = {
        text: original[opener.lineIndex]!.text.slice(opener.offset),
        eol: original[opener.lineIndex]!.eol,
      };
      indicesToRemove.delete(opener.lineIndex);
      closeCommentAfterLine = opener.commentContinuationEndLine;
    }
  }
  const sortedRemoved = [...indicesToRemove].sort((a, b) => a - b);
  for (let k = 0; k + 1 < sortedRemoved.length; k += 1) {
    const gapStart = sortedRemoved[k]! + 1;
    const gapEnd = sortedRemoved[k + 1]!;
    if (gapStart >= gapEnd) continue;
    let onlyBlanks = true;
    for (let idx = gapStart; idx < gapEnd; idx += 1) {
      if (original[idx]!.text.trim() !== "") {
        onlyBlanks = false;
        break;
      }
    }
    if (onlyBlanks) {
      for (let idx = gapStart; idx < gapEnd; idx += 1) {
        indicesToRemove.add(idx);
      }
    }
  }
  let removedLast = indicesToRemove.has(originalLastIndex);
  const spans: MutableLineSpan[] = [];
  for (const [index, span] of original.entries()) {
    if (indicesToRemove.has(index)) continue;
    if (index === closeCommentAfterLine) {
      const eol = span.eol !== "" ? span.eol : detectDocumentEol(original, index);
      spans.push({ text: span.text, eol }, { text: "-->", eol: span.eol });
    } else {
      spans.push(span);
    }
  }

  // Drop the enclosing date heading only when removing this bullet leaves that dated section empty.
  const { lines: lexicalLines } = scanDocumentLexicalState(spans.map((span) => span.text));
  let headingIndex = -1;
  for (let i = Math.min(target.bulletLineIndex - 1, spans.length - 1); i >= 0; i -= 1) {
    const info = lexicalLines[i]!;
    if (info.kind !== "heading" || info.containerDepth !== 0) continue;
    if (LESSON_DATE_HEADING.test(spans[i]!.text)) headingIndex = i;
    break;
  }
  if (headingIndex !== -1) {
    let sectionEnd = spans.length;
    for (let i = headingIndex + 1; i < spans.length; i += 1) {
      const info = lexicalLines[i]!;
      if (info.kind === "heading" && info.containerDepth === 0) {
        sectionEnd = i;
        break;
      }
    }
    const sectionHasContent = spans
      .slice(headingIndex + 1, sectionEnd)
      .some((span) => span.text.trim() !== "");
    if (!sectionHasContent) {
      if (sectionEnd === spans.length) {
        removedLast = true;
      }
      spans.splice(headingIndex, sectionEnd - headingIndex);
    }
  }

  if (spans.length === 0) return "";
  if (!hadFinalNewline && removedLast) {
    spans[spans.length - 1] = { text: spans[spans.length - 1]!.text, eol: "" };
  }
  return joinSpans(spans, hasBom);
};

export const applyLessonUpsert = (
  document: ParsedLessonsDocument,
  lesson: LessonWriteEntry,
  options?: {
    readonly extraMetadata?: LessonMetadataRecord | undefined;
    readonly mergeExtraMetadata?: boolean | undefined;
    readonly includeUpdatedAt?: boolean | undefined;
    readonly includeOccurrences?: boolean | undefined;
  },
): string => {
  const normalizedId = normalizeProjectLessonId(lesson.id);
  const existing = document.lessons.findLast(
    (item) => normalizeProjectLessonId(item.entry.id) === normalizedId,
  );
  if (existing !== undefined) {
    const extraMetadata =
      options?.mergeExtraMetadata === false
        ? options.extraMetadata
        : mergeLessonExtraMetadata(existing.extraMetadata, options?.extraMetadata);
    return applyLessonUpdate(document, existing, lesson, {
      extraMetadata,
      updateBulletLine: true,
      includeUpdatedAt: options?.includeUpdatedAt,
      includeOccurrences: options?.includeOccurrences,
    });
  }
  return applyLessonInsert(document, lesson, {
    extraMetadata: mergeLessonExtraMetadata(undefined, options?.extraMetadata),
    includeUpdatedAt: options?.includeUpdatedAt,
    includeOccurrences: options?.includeOccurrences,
  });
};

export const exactLessonRootPath = (value: string, separator: string) => {
  if (separator === "/") return value;
  const windowsPath = value
    .replaceAll("/", "\\")
    .replace(/^[a-z]:/, (drive) => drive.toUpperCase());
  const withoutSeparators = windowsPath.replace(/\\+$/, "");
  if (!withoutSeparators || /^[A-Z]:$/.test(withoutSeparators)) return windowsPath;
  return withoutSeparators;
};

export const computeRegisteredProjectLessonOverlayPath = (
  stateDir: string,
  authorizedProjectId: ProjectId,
  path: Path.Path,
): string => {
  const digest = sha256Hex(authorizedProjectId);
  return path.join(stateDir, "project-lessons", "registered-v1", digest, "lessons.md");
};

type RootFilesystemIdentity =
  | {
      readonly status: "inode";
      readonly dev: bigint | number;
      readonly ino: bigint;
    }
  | {
      readonly status: "realPath";
      readonly canonicalPath: string;
    }
  | {
      readonly status: "absent";
    }
  | {
      readonly status: "error";
    };

const resolveCanonicalRootPath = (
  fileSystem: FileSystem.FileSystem,
  resolvedPath: string,
): Effect.Effect<RootFilesystemIdentity> =>
  fileSystem.realPath(resolvedPath).pipe(
    Effect.map((canonicalPath): RootFilesystemIdentity => ({
      status: "realPath",
      canonicalPath,
    })),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed<RootFilesystemIdentity>({ status: "absent" }),
    ),
    Effect.orElseSucceed((): RootFilesystemIdentity => ({ status: "error" })),
  );

const inspectRegisteredRootIdentity = (
  fileSystem: FileSystem.FileSystem,
  resolvedPath: string,
): Effect.Effect<RootFilesystemIdentity> =>
  fileSystem.stat(resolvedPath).pipe(
    Effect.flatMap((info): Effect.Effect<RootFilesystemIdentity> => {
      const ino = Option.getOrUndefined(info.ino);
      if (ino !== undefined && ino !== 0n) {
        return Effect.succeed<RootFilesystemIdentity>({
          status: "inode",
          dev: info.dev,
          ino,
        });
      }
      return resolveCanonicalRootPath(fileSystem, resolvedPath);
    }),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed<RootFilesystemIdentity>({ status: "absent" }),
    ),
    Effect.orElseSucceed((): RootFilesystemIdentity => ({ status: "error" })),
  );

export const resolveRegisteredProjectLessonPath = Effect.fn(
  "ProjectLessonStorage.resolveRegisteredPath",
)(function* (selectedRoot: string, stateDir: string, authorizedProjectId: ProjectId) {
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);

  const allProjects = yield* projects.list();
  let registrations: ReadonlyArray<ProjectStore.ProjectRow>;

  if (Option.isSome(fileSystemOption)) {
    const fileSystem = fileSystemOption.value;
    const selectedNormalizedRoot = path.resolve(selectedRoot);
    const selectedIdentity = yield* inspectRegisteredRootIdentity(
      fileSystem,
      selectedNormalizedRoot,
    );
    if (selectedIdentity.status === "error") {
      return undefined;
    }
    let selectedCanonicalCache: RootFilesystemIdentity | undefined;
    const matched: Array<ProjectStore.ProjectRow> = [];
    for (const project of allProjects) {
      const candidateNormalizedRoot = path.resolve(project.workspaceRoot);
      const candidateIdentity = yield* inspectRegisteredRootIdentity(
        fileSystem,
        candidateNormalizedRoot,
      );
      if (candidateIdentity.status === "error") {
        return undefined;
      }
      let isMatch: boolean;
      if (selectedIdentity.status === "inode" && candidateIdentity.status === "inode") {
        isMatch =
          selectedIdentity.dev === candidateIdentity.dev &&
          selectedIdentity.ino === candidateIdentity.ino;
      } else if (
        selectedIdentity.status === "realPath" &&
        candidateIdentity.status === "realPath"
      ) {
        isMatch = selectedIdentity.canonicalPath === candidateIdentity.canonicalPath;
      } else if (selectedIdentity.status === "absent" && candidateIdentity.status === "absent") {
        isMatch =
          path.sep === "/"
            ? selectedNormalizedRoot === candidateNormalizedRoot
            : selectedNormalizedRoot.toLowerCase() === candidateNormalizedRoot.toLowerCase();
      } else if (selectedIdentity.status !== "absent" && candidateIdentity.status !== "absent") {
        const selectedCanonical =
          selectedIdentity.status === "realPath"
            ? selectedIdentity
            : (selectedCanonicalCache ??= yield* resolveCanonicalRootPath(
                fileSystem,
                selectedNormalizedRoot,
              ));
        const candidateCanonical =
          candidateIdentity.status === "realPath"
            ? candidateIdentity
            : yield* resolveCanonicalRootPath(fileSystem, candidateNormalizedRoot);
        if (selectedCanonical.status === "error" || candidateCanonical.status === "error") {
          return undefined;
        }
        isMatch =
          selectedCanonical.status === "realPath" &&
          candidateCanonical.status === "realPath" &&
          selectedCanonical.canonicalPath === candidateCanonical.canonicalPath;
      } else {
        isMatch = false;
      }
      if (isMatch) {
        matched.push(project);
      }
    }
    registrations = matched;
  } else {
    const registrationKey = (root: string) =>
      path.sep === "/"
        ? path.resolve(root)
        : normalizeProjectPathForComparison(path.resolve(normalizeProjectPathForDispatch(root)));
    const rootKey = registrationKey(selectedRoot);
    registrations = allProjects.filter(
      (project) => registrationKey(project.workspaceRoot) === rootKey,
    );
  }

  const project = registrations[0];
  if (
    registrations.length !== 1 ||
    project?.projectId !== authorizedProjectId ||
    exactLessonRootPath(project.workspaceRoot, path.sep) !==
      exactLessonRootPath(selectedRoot, path.sep)
  ) {
    return undefined;
  }
  return computeRegisteredProjectLessonOverlayPath(stateDir, authorizedProjectId, path);
});

export function mergeProjectLessons<A>(
  seed: ReadonlyArray<A>,
  stored: ReadonlyArray<A>,
  idOf: (lesson: A) => string | undefined,
  textOf: (lesson: A) => string,
  isInactive: (lesson: A) => boolean = () => false,
): Array<A> {
  const storedById = new Map(
    stored.flatMap((lesson) => {
      const id = idOf(lesson);
      return id === undefined ? [] : [[id, lesson] as const];
    }),
  );
  const canonicalStored = (lesson: A) => {
    const id = idOf(lesson);
    return (id === undefined ? undefined : storedById.get(id)) ?? lesson;
  };
  const currentStored = stored.map(canonicalStored);
  const storedByText = new Map(
    currentStored
      .filter((lesson) => !isInactive(lesson))
      .map((lesson) => [normalizeLessonText(textOf(lesson)), lesson]),
  );
  const preferStoredText = (lesson: A) =>
    isInactive(lesson) ? lesson : (storedByText.get(normalizeLessonText(textOf(lesson))) ?? lesson);
  const seenTexts = new Set<string>();
  const seenIds = new Set<string>();
  const merged: Array<A> = [];
  for (const lesson of [
    ...seed.map((item) => preferStoredText(canonicalStored(preferStoredText(item)))),
    ...currentStored.map(preferStoredText),
  ]) {
    const id = idOf(lesson);
    const inactive = isInactive(lesson);
    const text = normalizeLessonText(textOf(lesson));
    if ((!inactive && seenTexts.has(text)) || (id !== undefined && seenIds.has(id))) continue;
    if (!inactive) seenTexts.add(text);
    if (id !== undefined) seenIds.add(id);
    merged.push(lesson);
  }
  return merged;
}
