import type { OrchestrationV2Run, RunId, ThreadId } from "@egresscode/contracts";
import { normalizeProjectPathForComparison } from "@egresscode/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ExecutionTelemetryMonitor from "../orchestration-v2/ExecutionTelemetryMonitor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { type DelegatedLineageRole, resolveCallerDelegatedRole } from "./delegatedRoleLineage.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export const INSPECTOR_SOFT_CALL_WARN = 18;
export const INSPECTOR_HARD_CALL_CAP = 25;
export const INSPECTOR_SOFT_LINE_WARN = 2_000;
export const INSPECTOR_HARD_LINE_CAP = 3_000;
/** Wholly duplicate zero-line reads a run may make before they count against the call cap. */
export const INSPECTOR_FREE_DUPLICATE_READS = 6;
const STALL_REPEAT_WARN_THRESHOLD = 3;
const STALL_REPEAT_BLOCK_THRESHOLD = 6;

const MAX_STATE_DIRS = 16;
const MAX_RUN_STATES = 256;
const MAX_THREAD_LEDGERS = 128;
const MAX_SESSIONS_PER_THREAD = 8;
const MAX_LEDGER_FILES_PER_THREAD = 48;
const MAX_LEDGER_UTF8_BYTES = 1_600;
const MAX_SYMBOLS_PER_INTERVAL = 3;
const DEFAULT_STATE_DIR_BUCKET = "__default__";
const DEFAULT_SESSION_BUCKET = "__default__";

const ACTIVE_RUN_STATUSES = [
  "preparing",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

const ACTIVE_RUN_STATUS_SET = new Set<OrchestrationV2Run["status"]>(ACTIVE_RUN_STATUSES);

const LEDGER_HEADER =
  "<workspace_read_ledger>\nVisited workspace ranges earlier in this session (re-read only if needed):\n";
const LEDGER_FOOTER = "\n</workspace_read_ledger>";

const utf8Encoder = new TextEncoder();

export interface WorkspaceCallerIdentity {
  readonly sessionKey?: string | undefined;
  readonly threadId: ThreadId | undefined;
  readonly runId: RunId | undefined;
  readonly runKey: string | undefined;
  readonly delegatedRole: DelegatedLineageRole | undefined;
}

export interface CheckReadSliceInput {
  readonly sessionKey?: string | undefined;
  readonly runKey: string | undefined;
  readonly threadId: ThreadId | string | undefined;
  readonly canonicalRoot: string;
  readonly relPath: string;
  readonly displayPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly fileSignature: string;
  readonly force?: boolean;
}

export type CheckReadSliceResult =
  | { readonly deduplicated: false }
  | {
      readonly deduplicated: true;
      readonly coveredStartLine: number;
      readonly coveredEndLine: number;
      readonly stub: string;
    };

export interface RecordReadSliceInput {
  readonly sessionKey?: string | undefined;
  readonly runKey: string | undefined;
  readonly threadId: ThreadId | string | undefined;
  readonly canonicalRoot: string;
  readonly relPath: string;
  readonly displayPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly fileSignature: string;
  readonly symbolLabel?: string;
}

interface LessonReadQuery {
  readonly role: string | undefined;
  readonly paths: ReadonlyArray<string>;
  readonly status: string;
  readonly includeRevised?: boolean;
  readonly domain: string | undefined;
  readonly problemGroup: string | undefined;
  readonly model: string | undefined;
  readonly limit: number;
  readonly maxBytes: number;
}

export interface CheckLessonReadInput extends LessonReadQuery {
  readonly sessionKey?: string | undefined;
  readonly runKey: string | undefined;
  readonly threadId: ThreadId | string | undefined;
  readonly canonicalRoot: string;
  readonly displayRoot: string;
  readonly signature: string;
  readonly force?: boolean;
}

export type CheckLessonReadResult =
  | { readonly deduplicated: false }
  | { readonly deduplicated: true; readonly priorLessonCount: number; readonly note: string };

interface RunLessonReadRecord extends LessonReadQuery {
  readonly recordedRunKey?: string | undefined;
  readonly signature: string;
  readonly truncated: boolean;
  readonly lessonCount: number;
}

interface SeedPreinjectedLessonReadInput {
  readonly sessionKey?: string | undefined;
  readonly threadId: ThreadId | string;
  readonly canonicalRoot: string;
  readonly signature: string;
  readonly role: string | undefined;
  readonly lessonCount: number;
  readonly truncated: boolean;
}

interface ReadCacheIdentity {
  readonly sessionKey?: string | undefined;
  readonly runKey: string | undefined;
  readonly threadId: ThreadId | string | undefined;
}

interface CheckScratchpadReadInput extends ReadCacheIdentity {
  readonly teamThreadId: ThreadId | string;
  readonly filterSignature: string;
  readonly revision: string;
  readonly force?: boolean;
}

interface RecordScratchpadReadInput extends Omit<CheckScratchpadReadInput, "force"> {
  readonly byteLength: number;
  readonly exists: boolean;
}

interface CheckDiffReadInput extends ReadCacheIdentity {
  readonly canonicalRoot: string;
  readonly scopeKey: string;
  readonly treeFingerprint: string;
  readonly force?: boolean;
}

interface RecordDiffReadInput extends Omit<CheckDiffReadInput, "force"> {
  readonly totalLines: number;
  readonly lineCount: number;
  readonly byteLength: number;
}

type CachedReadResult =
  | { readonly deduplicated: false }
  | { readonly deduplicated: true; readonly stub: string };

export interface RecordLessonReadInput extends RunLessonReadRecord {
  readonly sessionKey?: string | undefined;
  readonly runKey: string | undefined;
  readonly threadId: ThreadId | string | undefined;
  readonly canonicalRoot: string;
}

function sameLessonReadFilters(
  prior: LessonReadQuery,
  query: LessonReadQuery,
  paths: ReadonlyArray<string>,
): boolean {
  return (
    prior.status === query.status &&
    prior.includeRevised === query.includeRevised &&
    prior.domain === query.domain &&
    prior.problemGroup === query.problemGroup &&
    prior.model === query.model &&
    prior.role === query.role &&
    prior.paths.length === paths.length &&
    prior.paths.every((path, index) => path === paths[index])
  );
}

export type InspectorReadBudgetCheckResult =
  | { readonly allowed: true; readonly calls: number; readonly lines: number }
  | {
      readonly allowed: false;
      readonly calls: number;
      readonly lines: number;
      readonly message: string;
    };

export interface InspectorReadUsageResult {
  readonly calls: number;
  readonly lines: number;
  readonly softWarning: string | undefined;
}

export type InspectorReadUsageRecorder = (
  returnedLines: number,
  options?: { readonly duplicate?: boolean },
) => InspectorReadUsageResult | undefined;

export interface RecordSearchActionInput {
  readonly runKey: string | undefined;
  readonly threadId?: ThreadId | string | undefined;
  readonly canonicalRoot: string;
  readonly query: string;
  readonly path?: string | undefined;
  readonly glob?: string | undefined;
  readonly cursor?: string | undefined;
}

export interface RunStallStatus {
  readonly stalled: boolean;
  readonly consecutiveUnproductiveActions: number;
  readonly totalRepeatedReads: number;
  readonly totalDeduplicatedReads: number;
  readonly warning: string | undefined;
  readonly reason: string | undefined;
}

export interface WorkspaceRunStateShape {
  readonly checkReadSlice: (input: CheckReadSliceInput) => CheckReadSliceResult;
  readonly recordReadSlice: (input: RecordReadSliceInput) => void;
  readonly checkLessonRead: (input: CheckLessonReadInput) => CheckLessonReadResult;
  readonly recordLessonRead: (input: RecordLessonReadInput) => void;
  readonly invalidateLessonReads: (canonicalRoot: string) => void;
  readonly seedPreinjectedLessonRead: (input: SeedPreinjectedLessonReadInput) => void;
  readonly checkScratchpadRead: (input: CheckScratchpadReadInput) => CachedReadResult;
  readonly recordScratchpadRead: (input: RecordScratchpadReadInput) => void;
  readonly invalidateScratchpadReads: (teamThreadId: ThreadId | string) => void;
  readonly checkDiffRead: (input: CheckDiffReadInput) => CachedReadResult;
  readonly recordDiffRead: (input: RecordDiffReadInput) => void;
  readonly recordSearchAction: (input: RecordSearchActionInput) => RunStallStatus;
  readonly recordRunProgress: (runKey: string | undefined) => void;
  readonly getRunStallStatus: (runKey: string | undefined) => RunStallStatus;
  readonly consumeCompactionLedger: (
    threadId: ThreadId | string,
    compactionMarkerKey: string,
  ) => string | undefined;
  readonly clearThreadLedger: (threadId: ThreadId | string) => void;
  readonly syncThreadContextBoundary: (
    threadId: ThreadId | string,
    boundaryOrdinal: number,
  ) => void;
  readonly hasThreadState: (threadId: ThreadId | string) => boolean;
  /** Reserves one call when allowed; pair each allowed check with one `recordInspectorReadUsage` or `releaseInspectorReadReservation`. */
  readonly checkInspectorReadBudget: (runKey: string | undefined) => InspectorReadBudgetCheckResult;
  /** Releases an unused reservation when an invocation is cancelled before settling. */
  readonly releaseInspectorReadReservation: (runKey: string | undefined) => void;
  /**
   * Settles a reserved call. A zero-line call is refunded while the duplicate allowance lasts only
   * when `options.duplicate === true`.
   */
  readonly recordInspectorReadUsage: (
    runKey: string | undefined,
    returnedLines: number,
    options?: { readonly duplicate?: boolean },
  ) => InspectorReadUsageResult;
  readonly getCachedDelegatedRole: (runKey: string) => {
    readonly resolved: boolean;
    readonly role: DelegatedLineageRole | undefined;
  };
  readonly setCachedDelegatedRole: (runKey: string, role: DelegatedLineageRole | undefined) => void;
}

interface ReadLineInterval {
  startLine: number;
  endLine: number;
  recordedRunKey?: string | undefined;
}

interface RunFileReadState {
  fileSignature: string;
  intervals: Array<ReadLineInterval>;
}

interface ReadCaches {
  readSlices: BoundedLruMap<string, RunFileReadState>;
  lessonReads: BoundedLruMap<string, Array<RunLessonReadRecord & { preinjected?: true }>>;
  scratchpadReads: BoundedLruMap<
    string,
    Pick<RecordScratchpadReadInput, "revision" | "byteLength" | "exists">
  >;
  diffReads: BoundedLruMap<
    string,
    Pick<RecordDiffReadInput, "treeFingerprint" | "totalLines" | "lineCount" | "byteLength">
  >;
}

interface RunStateEntry extends ReadCaches {
  inspectorCalls: number;
  inspectorLines: number;
  inspectorReservedCalls: number;
  inspectorFreeCalls: number;
  delegatedRoleResolved: boolean;
  delegatedRole: DelegatedLineageRole | undefined;
  consecutiveUnproductiveActions: number;
  totalRepeatedReads: number;
  totalDeduplicatedReads: number;
  recentActionCounts: Map<string, number>;
  stalled: boolean;
  stallReason: string | undefined;
}

interface LedgerSymbolAnnotation {
  readonly startLine: number;
  readonly endLine: number;
  readonly label: string;
}

interface ThreadLedgerFileEntry {
  displayPath: string;
  fileSignature: string;
  intervals: Array<ReadLineInterval>;
  symbols: Array<LedgerSymbolAnnotation>;
}

interface ThreadLedgerEntry {
  sessionCaches: BoundedLruMap<string, ReadCaches>;
  lastConsumedCompactionMarkerKey: string | undefined;
  lastContextBoundaryOrdinal: number;
  files: BoundedLruMap<string, ThreadLedgerFileEntry>;
}

class BoundedLruMap<K, V> {
  readonly #maxEntries: number;
  readonly #map = new Map<K, V>();

  constructor(maxEntries: number) {
    this.#maxEntries = maxEntries;
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: K): V | undefined {
    const value = this.#map.get(key);
    if (value === undefined) return undefined;
    this.#map.delete(key);
    this.#map.set(key, value);
    return value;
  }

  peek(key: K): V | undefined {
    return this.#map.get(key);
  }

  set(key: K, value: V): void {
    if (this.#map.has(key)) {
      this.#map.delete(key);
    }
    this.#map.set(key, value);
    while (this.#map.size > this.#maxEntries) {
      const oldestKey = this.#map.keys().next().value;
      if (oldestKey === undefined) break;
      this.#map.delete(oldestKey);
    }
  }

  delete(key: K): boolean {
    return this.#map.delete(key);
  }

  clear(): void {
    this.#map.clear();
  }

  entries(): IterableIterator<[K, V]> {
    return this.#map.entries();
  }

  values(): IterableIterator<V> {
    return this.#map.values();
  }
}

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function computeWorkspaceFileSignature(
  mtimeMs: number,
  sizeBytes: number,
  content: string,
): string {
  const normalizedMtime = Number.isFinite(mtimeMs) ? Math.trunc(mtimeMs) : 0;
  const normalizedSize = Number.isFinite(sizeBytes) ? Math.trunc(sizeBytes) : 0;
  return `${normalizedMtime}:${normalizedSize}:${fnv1a32Hex(content)}`;
}

function normalizeFileKey(canonicalRoot: string, relPath: string): string {
  const rootKey = normalizeProjectPathForComparison(canonicalRoot);
  const relKey = relPath.replaceAll("\\", "/").replace(/^\/+/, "");
  return `${rootKey}\0${relKey}`;
}

function normalizeStateDirKey(stateDir: string | undefined): string {
  if (typeof stateDir !== "string" || stateDir.trim().length === 0) {
    return DEFAULT_STATE_DIR_BUCKET;
  }
  return normalizeProjectPathForComparison(stateDir);
}

function coalesceIntervals(
  existing: ReadonlyArray<ReadLineInterval>,
  next: ReadLineInterval,
): Array<ReadLineInterval> {
  const retained =
    next.recordedRunKey === undefined
      ? existing
      : existing.filter(
          (interval) => interval.startLine < next.startLine || interval.endLine > next.endLine,
        );
  const sorted = [...retained, next].sort(
    (a, b) => a.startLine - b.startLine || a.endLine - b.endLine,
  );
  const merged: Array<ReadLineInterval> = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (previous === undefined || interval.startLine > previous.endLine + 1) {
      merged.push({ ...interval });
      continue;
    }
    if (
      interval.startLine <= previous.startLine &&
      interval.endLine >= previous.endLine &&
      interval.recordedRunKey !== undefined
    ) {
      previous.recordedRunKey = interval.recordedRunKey;
    } else if (previous.recordedRunKey !== interval.recordedRunKey) {
      previous.recordedRunKey = undefined;
    }
    previous.endLine = Math.max(previous.endLine, interval.endLine);
  }
  return merged;
}

function formatLedgerFileLine(entry: ThreadLedgerFileEntry): string {
  const renderedRanges = entry.intervals.map((interval) => {
    const labels: Array<string> = [];
    for (const sym of entry.symbols) {
      if (sym.startLine <= interval.endLine && sym.endLine >= interval.startLine) {
        if (!labels.includes(sym.label)) {
          labels.push(sym.label);
          if (labels.length >= MAX_SYMBOLS_PER_INTERVAL) break;
        }
      }
    }
    const base = `L${interval.startLine}-L${interval.endLine}`;
    return labels.length > 0 ? `${base} [${labels.join(", ")}]` : base;
  });
  return `- ${entry.displayPath}: ${renderedRanges.join(", ")}`;
}

function clipUtf8Line(line: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(line) <= maxBytes) return line;
  const suffix = "...";
  const suffixBytes = utf8ByteLength(suffix);
  if (maxBytes <= suffixBytes) return "";
  const targetBytes = maxBytes - suffixBytes;
  let low = 0;
  let high = line.length;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (utf8ByteLength(line.slice(0, mid)) <= targetBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${line.slice(0, low)}${suffix}`;
}

function renderCompactionLedger(
  files: BoundedLruMap<string, ThreadLedgerFileEntry>,
): string | undefined {
  if (files.size === 0) return undefined;
  const baseBytes = utf8ByteLength(LEDGER_HEADER) + utf8ByteLength(LEDGER_FOOTER);
  let remainingBytes = MAX_LEDGER_UTF8_BYTES - baseBytes;
  if (remainingBytes <= 0) return undefined;

  // Iterate most-recently-read files first so overflow keeps the freshest ranges.
  const recentEntries = [...files.values()].reverse();
  const lines: Array<string> = [];
  for (const entry of recentEntries) {
    const line = formatLedgerFileLine(entry);
    const separatorBytes = lines.length > 0 ? 1 : 0;
    const neededBytes = separatorBytes + utf8ByteLength(line);
    if (neededBytes <= remainingBytes) {
      lines.push(line);
      remainingBytes -= neededBytes;
      continue;
    }
    if (lines.length === 0) {
      const clipped = clipUtf8Line(line, remainingBytes);
      if (clipped.length > 0) {
        lines.push(clipped);
      }
    }
    break;
  }

  if (lines.length === 0) return undefined;
  return `${LEDGER_HEADER}${lines.join("\n")}${LEDGER_FOOTER}`;
}

const ENCODED_RUN_KEY_PREFIX = "ec-runkey:v1:";

export function formatWorkspaceRunKey(
  threadId: ThreadId | string,
  kind: "run" | "session",
  identifier: string,
): string {
  const plain = `${threadId}::${kind}:${identifier}`;
  if (
    !threadId.includes("::") &&
    !threadId.endsWith(":") &&
    !identifier.includes("::") &&
    !identifier.startsWith(":") &&
    !/[\r\n\u2028\u2029]/.test(threadId) &&
    !/[\r\n\u2028\u2029]/.test(identifier) &&
    !plain.startsWith(ENCODED_RUN_KEY_PREFIX)
  ) {
    return plain;
  }
  return `${ENCODED_RUN_KEY_PREFIX}${JSON.stringify([threadId, kind, identifier])}`;
}

function parseRunKeyThreadId(runKey: string): string | undefined {
  if (runKey.startsWith(ENCODED_RUN_KEY_PREFIX)) {
    try {
      const tuple: unknown = JSON.parse(runKey.slice(ENCODED_RUN_KEY_PREFIX.length));
      if (Array.isArray(tuple) && tuple.length === 3) {
        const [threadId, kind, identifier] = tuple;
        if (
          typeof threadId === "string" &&
          threadId.length > 0 &&
          (kind === "run" || kind === "session") &&
          typeof identifier === "string" &&
          identifier.length > 0
        ) {
          return threadId;
        }
      }
    } catch {
      // A legacy thread ID can produce a key that starts with the encoded prefix.
    }
  }
  const match = /^(.*)::(?:run|session):(.+)$/s.exec(runKey);
  return match?.[1] || undefined;
}

const runKeyBelongsToThread = (runKey: string, threadId: ThreadId | string): boolean =>
  parseRunKeyThreadId(runKey) === threadId;

function makeWorkspaceRunStateStore(): WorkspaceRunStateShape {
  const runStates = new BoundedLruMap<string, RunStateEntry>(MAX_RUN_STATES);
  const threadLedgers = new BoundedLruMap<string, ThreadLedgerEntry>(MAX_THREAD_LEDGERS);
  const createReadCaches = (): ReadCaches => ({
    readSlices: new BoundedLruMap(MAX_LEDGER_FILES_PER_THREAD),
    lessonReads: new BoundedLruMap(MAX_LEDGER_FILES_PER_THREAD),
    scratchpadReads: new BoundedLruMap(MAX_LEDGER_FILES_PER_THREAD),
    diffReads: new BoundedLruMap(MAX_LEDGER_FILES_PER_THREAD),
  });

  const getOrCreateThreadLedger = (threadId: string): ThreadLedgerEntry => {
    const existing = threadLedgers.get(threadId);
    if (existing !== undefined) return existing;
    const created: ThreadLedgerEntry = {
      sessionCaches: new BoundedLruMap(MAX_SESSIONS_PER_THREAD),
      lastConsumedCompactionMarkerKey: undefined,
      lastContextBoundaryOrdinal: 0,
      files: new BoundedLruMap<string, ThreadLedgerFileEntry>(MAX_LEDGER_FILES_PER_THREAD),
    };
    threadLedgers.set(threadId, created);
    return created;
  };

  const getOrCreateRunState = (runKey: string): RunStateEntry => {
    const existing = runStates.get(runKey);
    if (existing !== undefined) return existing;
    const created: RunStateEntry = {
      ...createReadCaches(),
      inspectorCalls: 0,
      inspectorLines: 0,
      inspectorReservedCalls: 0,
      inspectorFreeCalls: 0,
      delegatedRoleResolved: false,
      delegatedRole: undefined,
      consecutiveUnproductiveActions: 0,
      totalRepeatedReads: 0,
      totalDeduplicatedReads: 0,
      recentActionCounts: new Map<string, number>(),
      stalled: false,
      stallReason: undefined,
    };
    runStates.set(runKey, created);
    return created;
  };

  const resetStallProgress = (runState: RunStateEntry): void => {
    runState.consecutiveUnproductiveActions = 0;
    runState.recentActionCounts.clear();
    runState.stalled = false;
    runState.stallReason = undefined;
  };

  const noteUnproductiveAction = (runState: RunStateEntry, actionDescription: string): void => {
    runState.consecutiveUnproductiveActions += 1;
    if (runState.consecutiveUnproductiveActions >= STALL_REPEAT_BLOCK_THRESHOLD) {
      runState.stalled = true;
      runState.stallReason = `Detected unproductive stall loop (${runState.consecutiveUnproductiveActions} consecutive repeated actions without progress; latest: ${actionDescription}).`;
    }
  };

  const formatRunStallStatus = (runState: RunStateEntry | undefined): RunStallStatus => {
    if (runState === undefined) {
      return {
        stalled: false,
        consecutiveUnproductiveActions: 0,
        totalRepeatedReads: 0,
        totalDeduplicatedReads: 0,
        warning: undefined,
        reason: undefined,
      };
    }
    const warning =
      runState.consecutiveUnproductiveActions >= STALL_REPEAT_WARN_THRESHOLD
        ? `[stall_warning: ${runState.consecutiveUnproductiveActions} consecutive repeated reads/searches without progress; change approach or synthesize current evidence]`
        : undefined;
    return {
      stalled: runState.stalled,
      consecutiveUnproductiveActions: runState.consecutiveUnproductiveActions,
      totalRepeatedReads: runState.totalRepeatedReads,
      totalDeduplicatedReads: runState.totalDeduplicatedReads,
      warning,
      reason: runState.stallReason,
    };
  };

  const sessionBucketKey = (input: ReadCacheIdentity): string =>
    input.sessionKey ??
    (input.runKey !== undefined ? `run-key:${input.runKey}` : DEFAULT_SESSION_BUCKET);

  const readCaches = (input: ReadCacheIdentity): ReadCaches | undefined =>
    input.threadId !== undefined
      ? threadLedgers.get(input.threadId)?.sessionCaches.get(sessionBucketKey(input))
      : input.runKey === undefined
        ? undefined
        : runStates.get(input.runKey);

  const writableReadCaches = (input: ReadCacheIdentity): ReadCaches | undefined => {
    if (input.threadId === undefined) {
      return input.runKey === undefined ? undefined : getOrCreateRunState(input.runKey);
    }
    const { sessionCaches } = getOrCreateThreadLedger(input.threadId);
    const key = sessionBucketKey(input);
    const existing = sessionCaches.get(key);
    if (existing !== undefined) return existing;
    const created = createReadCaches();
    sessionCaches.set(key, created);
    return created;
  };

  const allReadCaches = function* () {
    for (const ledger of threadLedgers.values()) yield* ledger.sessionCaches.values();
    yield* runStates.values();
  };

  const noteRepeatedRead = (
    runKey: string | undefined,
    force: boolean | undefined,
    action: string,
  ): string => {
    if (runKey === undefined) return "";
    const runState = getOrCreateRunState(runKey);
    runState.totalRepeatedReads += 1;
    if (!force) runState.totalDeduplicatedReads += 1;
    noteUnproductiveAction(runState, action);
    return runState.consecutiveUnproductiveActions >= STALL_REPEAT_WARN_THRESHOLD
      ? ` [stall_warning: ${runState.consecutiveUnproductiveActions} repeated reads/searches without progress]`
      : "";
  };

  const checkLessonRead = (input: CheckLessonReadInput): CheckLessonReadResult => {
    const lessonReads = readCaches(input)?.lessonReads;
    if (lessonReads === undefined) return { deduplicated: false };

    const rootKey = normalizeProjectPathForComparison(input.canonicalRoot);
    const records = lessonReads.get(rootKey);
    if (records === undefined) return { deduplicated: false };
    const current = records.filter((record) => record.signature === input.signature);
    if (current.length === 0) {
      lessonReads.delete(rootKey);
      return { deduplicated: false };
    }
    if (current.length !== records.length) lessonReads.set(rootKey, current);

    const paths = [...input.paths].sort();
    const prior = current.find(
      (record) =>
        sameLessonReadFilters(record, input, paths) &&
        ((record.limit === input.limit && record.maxBytes === input.maxBytes) ||
          (record.preinjected !== true &&
            !record.truncated &&
            input.limit >= record.limit &&
            input.maxBytes >= record.maxBytes)),
    );
    if (prior === undefined) return { deduplicated: false };

    const warning = noteRepeatedRead(
      input.runKey,
      input.force,
      input.force
        ? `forced re-read of lessons for ${input.displayRoot}`
        : `repeated ec_lesson_read for ${input.displayRoot}`,
    );
    if (input.force === true) return { deduplicated: false };

    const count = prior.lessonCount;
    if (prior.preinjected && prior.truncated) {
      return {
        deduplicated: true,
        priorLessonCount: count,
        note: `The ${count} top-ranked lessons were included in startup context (truncated) for ${input.displayRoot}. Reuse those lessons, narrow with paths, domain, or ec_lesson_search, or pass force: true to read the full store under the usual limits.${warning}`,
      };
    }
    const source = prior.preinjected
      ? "included in startup context"
      : input.runKey === undefined || prior.recordedRunKey === input.runKey
        ? "read earlier in this run"
        : "read earlier in this conversation";
    return {
      deduplicated: true,
      priorLessonCount: count,
      note: `Lessons for ${input.displayRoot} were already ${source} (${count} ${count === 1 ? "lesson" : "lessons"}, unchanged); reuse the prior result or pass force: true to re-read.${warning}`,
    };
  };

  const recordLessonRead = (input: RecordLessonReadInput, preinjected?: true): void => {
    const { runKey, threadId, sessionKey, canonicalRoot, ...record } = input;
    const cache = writableReadCaches({ runKey, threadId, sessionKey });
    if (cache === undefined) return;
    if (runKey !== undefined) resetStallProgress(getOrCreateRunState(runKey));

    const rootKey = normalizeProjectPathForComparison(canonicalRoot);
    const paths = [...record.paths].sort();
    const current = (cache.lessonReads.get(rootKey) ?? []).filter(
      (prior) =>
        prior.signature === record.signature &&
        !(
          sameLessonReadFilters(prior, record, paths) &&
          prior.limit === record.limit &&
          prior.maxBytes === record.maxBytes
        ),
    );
    current.push({
      ...record,
      paths,
      recordedRunKey: runKey,
      ...(preinjected === true ? { preinjected } : {}),
    });
    cache.lessonReads.set(rootKey, current.slice(-16));
  };

  const seedPreinjectedLessonRead = (input: SeedPreinjectedLessonReadInput): void => {
    recordLessonRead(
      {
        ...input,
        runKey: undefined,
        paths: [],
        status: "active",
        includeRevised: true,
        domain: undefined,
        problemGroup: undefined,
        model: undefined,
        // Match the bare ec_lesson_read query, not explicit pagination.
        limit: 60,
        maxBytes: 32_768,
      },
      true,
    );
  };

  const invalidateLessonReads = (canonicalRoot: string): void => {
    const rootKey = normalizeProjectPathForComparison(canonicalRoot);
    for (const entry of allReadCaches()) entry.lessonReads.delete(rootKey);
  };

  const checkReadSlice = (input: CheckReadSliceInput): CheckReadSliceResult => {
    if (input.startLine < 1 || input.endLine < input.startLine) {
      return { deduplicated: false };
    }
    const fileKey = normalizeFileKey(input.canonicalRoot, input.relPath);
    const cache = readCaches(input);
    const ledger = input.threadId === undefined ? undefined : threadLedgers.peek(input.threadId);
    const ledgerFile = ledger?.files.peek(fileKey);
    if (ledgerFile !== undefined && ledgerFile.fileSignature !== input.fileSignature) {
      ledger?.files.delete(fileKey);
    }

    const fileState = cache?.readSlices.get(fileKey);
    if (fileState === undefined) return { deduplicated: false };
    if (fileState.fileSignature !== input.fileSignature) {
      cache?.readSlices.delete(fileKey);
      return { deduplicated: false };
    }

    const coveringInterval = fileState.intervals.find(
      (interval) => interval.startLine <= input.startLine && input.endLine <= interval.endLine,
    );
    if (coveringInterval === undefined) return { deduplicated: false };

    const action = input.force ? "forced re-read" : "repeated read";
    const warning = noteRepeatedRead(
      input.runKey,
      input.force,
      `${action} of ${input.displayPath}:L${input.startLine}-L${input.endLine}`,
    );
    if (input.force === true) return { deduplicated: false };

    const source =
      input.runKey === undefined || coveringInterval.recordedRunKey === input.runKey
        ? "earlier in this run"
        : "earlier in this conversation";
    return {
      deduplicated: true,
      coveredStartLine: coveringInterval.startLine,
      coveredEndLine: coveringInterval.endLine,
      stub: `${input.displayPath}: already read ${source} at L${coveringInterval.startLine}-L${coveringInterval.endLine}; pass force: true to re-read${warning}`,
    };
  };

  const recordReadSlice = (input: RecordReadSliceInput): void => {
    if (input.startLine < 1 || input.endLine < input.startLine) {
      return;
    }
    const threadId = input.threadId;
    const fileKey = normalizeFileKey(input.canonicalRoot, input.relPath);

    const cache = writableReadCaches(input);
    if (cache !== undefined) {
      const existing = cache.readSlices.get(fileKey);
      const intervals = existing?.fileSignature === input.fileSignature ? existing.intervals : [];
      if (
        input.runKey !== undefined &&
        !intervals.some(
          (range) => range.startLine <= input.startLine && input.endLine <= range.endLine,
        )
      ) {
        resetStallProgress(getOrCreateRunState(input.runKey));
      }
      cache.readSlices.set(fileKey, {
        fileSignature: input.fileSignature,
        intervals: coalesceIntervals(intervals, {
          startLine: input.startLine,
          endLine: input.endLine,
          recordedRunKey: input.runKey,
        }),
      });
    }

    if (threadId !== undefined) {
      const ledger = getOrCreateThreadLedger(threadId);
      const existingLedgerFile = ledger.files.get(fileKey);
      const symbolAnnotation =
        input.symbolLabel !== undefined && input.symbolLabel.trim().length > 0
          ? {
              startLine: input.startLine,
              endLine: input.endLine,
              label: input.symbolLabel.trim(),
            }
          : undefined;
      if (
        existingLedgerFile === undefined ||
        existingLedgerFile.fileSignature !== input.fileSignature
      ) {
        ledger.files.set(fileKey, {
          displayPath: input.displayPath,
          fileSignature: input.fileSignature,
          intervals: [{ startLine: input.startLine, endLine: input.endLine }],
          symbols: symbolAnnotation === undefined ? [] : [symbolAnnotation],
        });
      } else {
        existingLedgerFile.displayPath = input.displayPath;
        existingLedgerFile.intervals = coalesceIntervals(existingLedgerFile.intervals, {
          startLine: input.startLine,
          endLine: input.endLine,
        });
        if (
          symbolAnnotation !== undefined &&
          !existingLedgerFile.symbols.some(
            (existing) =>
              existing.label === symbolAnnotation.label &&
              existing.startLine === symbolAnnotation.startLine &&
              existing.endLine === symbolAnnotation.endLine,
          )
        ) {
          existingLedgerFile.symbols.push(symbolAnnotation);
        }
        ledger.files.set(fileKey, existingLedgerFile);
      }
    }
  };
  const scratchpadKeyPrefix = (teamThreadId: string): string => `${JSON.stringify(teamThreadId)}:`;

  const checkScratchpadRead = (input: CheckScratchpadReadInput): CachedReadResult => {
    if (input.force === true) return { deduplicated: false };
    const key = scratchpadKeyPrefix(input.teamThreadId) + input.filterSignature;
    const prior = readCaches(input)?.scratchpadReads.get(key);
    if (prior?.revision !== input.revision) return { deduplicated: false };
    return {
      deduplicated: true,
      stub: "Scratchpad result is unchanged. Reuse the prior result or pass force: true to re-read.",
    };
  };

  const recordScratchpadRead = (input: RecordScratchpadReadInput): void => {
    const { teamThreadId, filterSignature, revision, byteLength, exists } = input;
    const key = scratchpadKeyPrefix(teamThreadId) + filterSignature;
    writableReadCaches(input)?.scratchpadReads.set(key, { revision, byteLength, exists });
  };

  const invalidateScratchpadReads = (teamThreadId: ThreadId | string): void => {
    const prefix = scratchpadKeyPrefix(teamThreadId);
    for (const cache of allReadCaches()) {
      for (const [key] of cache.scratchpadReads.entries()) {
        if (key.startsWith(prefix)) cache.scratchpadReads.delete(key);
      }
    }
  };

  const diffReadKey = (input: CheckDiffReadInput): string =>
    JSON.stringify([normalizeProjectPathForComparison(input.canonicalRoot), input.scopeKey]);

  const checkDiffRead = (input: CheckDiffReadInput): CachedReadResult => {
    if (input.force === true) return { deduplicated: false };
    const prior = readCaches(input)?.diffReads.get(diffReadKey(input));
    if (prior?.treeFingerprint !== input.treeFingerprint) return { deduplicated: false };
    return {
      deduplicated: true,
      stub: "Diff is unchanged. Reuse the prior result or pass force: true to re-read.",
    };
  };

  const recordDiffRead = (input: RecordDiffReadInput): void => {
    const { treeFingerprint, totalLines, lineCount, byteLength } = input;
    writableReadCaches(input)?.diffReads.set(diffReadKey(input), {
      treeFingerprint,
      totalLines,
      lineCount,
      byteLength,
    });
  };

  const clearRunDedupForThread = (threadId: ThreadId | string): void => {
    for (const [key, entry] of runStates.entries()) {
      if (!runKeyBelongsToThread(key, threadId)) continue;
      entry.readSlices.clear();
      entry.lessonReads.clear();
      entry.scratchpadReads.clear();
      entry.diffReads.clear();
    }
  };

  const consumeCompactionLedger = (
    threadId: ThreadId | string,
    compactionMarkerKey: string,
  ): string | undefined => {
    if (compactionMarkerKey.length === 0) return undefined;
    const ledger = getOrCreateThreadLedger(threadId);
    if (ledger.lastConsumedCompactionMarkerKey === compactionMarkerKey) {
      return undefined;
    }
    ledger.lastConsumedCompactionMarkerKey = compactionMarkerKey;
    ledger.sessionCaches.clear();
    clearRunDedupForThread(threadId);
    return renderCompactionLedger(ledger.files);
  };

  const clearThreadLedger = (threadId: ThreadId | string): void => {
    const ledger = threadLedgers.peek(threadId);
    if (ledger !== undefined) {
      ledger.files.clear();
      ledger.lastConsumedCompactionMarkerKey = undefined;
      ledger.sessionCaches.clear();
    }
    clearRunDedupForThread(threadId);
  };

  const syncThreadContextBoundary = (
    threadId: ThreadId | string,
    boundaryOrdinal: number,
  ): void => {
    if (boundaryOrdinal <= 0) return;
    const ledger = threadLedgers.get(threadId);
    if (ledger === undefined) {
      const created = getOrCreateThreadLedger(threadId);
      created.lastContextBoundaryOrdinal = boundaryOrdinal;
      clearRunDedupForThread(threadId);
      return;
    }
    if (boundaryOrdinal > ledger.lastContextBoundaryOrdinal) {
      ledger.files.clear();
      ledger.lastConsumedCompactionMarkerKey = undefined;
      ledger.sessionCaches.clear();
      ledger.lastContextBoundaryOrdinal = boundaryOrdinal;
      clearRunDedupForThread(threadId);
    }
  };

  const hasCachedReads = (cache: ReadCaches): boolean =>
    cache.readSlices.size > 0 ||
    cache.lessonReads.size > 0 ||
    cache.scratchpadReads.size > 0 ||
    cache.diffReads.size > 0;

  const hasThreadState = (threadId: ThreadId | string): boolean => {
    const ledger = threadLedgers.peek(threadId);
    if (ledger !== undefined) {
      if (ledger.files.size > 0) return true;
      for (const cache of ledger.sessionCaches.values()) {
        if (hasCachedReads(cache)) return true;
      }
    }
    for (const [key, entry] of runStates.entries()) {
      if (runKeyBelongsToThread(key, threadId) && hasCachedReads(entry)) return true;
    }
    return false;
  };

  const checkInspectorReadBudget = (runKey: string | undefined): InspectorReadBudgetCheckResult => {
    if (runKey === undefined) {
      return { allowed: true, calls: 0, lines: 0 };
    }
    const peeked = runStates.peek(runKey);
    const calls = peeked?.inspectorCalls ?? 0;
    const lines = peeked?.inspectorLines ?? 0;
    if (calls >= INSPECTOR_HARD_CALL_CAP || lines >= INSPECTOR_HARD_LINE_CAP) {
      return {
        allowed: false,
        calls,
        lines,
        message: `Leaf-inspector read budget exhausted (${calls}/${INSPECTOR_HARD_CALL_CAP} calls, ${lines}/3,000 lines). Do not call ec_ws_read or ec_ws_search again; synthesize your evidence brief from the gathered findings and finish now.`,
      };
    }
    // Charge up front so parallel calls checked before any of them settles cannot overshoot.
    const runState = getOrCreateRunState(runKey);
    runState.inspectorCalls += 1;
    runState.inspectorReservedCalls += 1;
    return { allowed: true, calls: runState.inspectorCalls, lines };
  };

  const releaseInspectorReadReservation = (runKey: string | undefined): void => {
    if (runKey === undefined) return;
    const runState = runStates.peek(runKey);
    if (runState === undefined || runState.inspectorReservedCalls <= 0) return;
    runState.inspectorReservedCalls -= 1;
    if (runState.inspectorCalls > 0) {
      runState.inspectorCalls -= 1;
    }
  };

  const recordInspectorReadUsage = (
    runKey: string | undefined,
    returnedLines: number,
    options?: { readonly duplicate?: boolean },
  ): InspectorReadUsageResult => {
    if (runKey === undefined) {
      return { calls: 0, lines: 0, softWarning: undefined };
    }
    const runState = getOrCreateRunState(runKey);
    if (runState.inspectorReservedCalls > 0) {
      runState.inspectorReservedCalls -= 1;
    } else {
      runState.inspectorCalls += 1;
    }
    const addedLines = Number.isFinite(returnedLines) ? Math.max(0, Math.trunc(returnedLines)) : 0;
    runState.inspectorLines += addedLines;
    // Only explicit zero-line duplicates refund while the bounded free allowance lasts.
    if (
      addedLines === 0 &&
      options?.duplicate === true &&
      runState.inspectorFreeCalls < INSPECTOR_FREE_DUPLICATE_READS
    ) {
      runState.inspectorFreeCalls += 1;
      if (runState.inspectorCalls > 0) {
        runState.inspectorCalls -= 1;
      }
    }
    const calls = runState.inspectorCalls;
    const lines = runState.inspectorLines;
    const softWarning =
      calls >= INSPECTOR_SOFT_CALL_WARN || lines >= INSPECTOR_SOFT_LINE_WARN
        ? `\n\n[inspector_budget: ${calls}/${INSPECTOR_HARD_CALL_CAP} calls, ${lines}/${INSPECTOR_HARD_LINE_CAP} lines - wrap up exploration and synthesize your evidence brief soon]`
        : undefined;
    return { calls, lines, softWarning };
  };

  const getCachedDelegatedRole = (runKey: string) => {
    const runState = runStates.peek(runKey);
    if (runState === undefined || !runState.delegatedRoleResolved) {
      return { resolved: false, role: undefined };
    }
    return { resolved: true, role: runState.delegatedRole };
  };

  const setCachedDelegatedRole = (runKey: string, role: DelegatedLineageRole | undefined): void => {
    const existing = runStates.get(runKey);
    const runState = existing ?? getOrCreateRunState(runKey);
    runState.delegatedRoleResolved = true;
    runState.delegatedRole = role;
  };

  const recordSearchAction = (input: RecordSearchActionInput): RunStallStatus => {
    if (input.runKey === undefined) {
      return formatRunStallStatus(undefined);
    }
    const runState = getOrCreateRunState(input.runKey);
    const signature = [
      normalizeProjectPathForComparison(input.canonicalRoot),
      input.query.trim(),
      input.path?.trim() ?? "",
      input.glob?.trim() ?? "",
      input.cursor?.trim() ?? "",
    ].join("::");
    const nextCount = (runState.recentActionCounts.get(signature) ?? 0) + 1;
    runState.recentActionCounts.set(signature, nextCount);
    if (nextCount >= 2) {
      noteUnproductiveAction(runState, `repeated search "${input.query.trim().slice(0, 60)}"`);
    } else {
      resetStallProgress(runState);
      runState.recentActionCounts.set(signature, 1);
    }
    return formatRunStallStatus(runState);
  };

  const recordRunProgress = (runKey: string | undefined): void => {
    if (runKey === undefined) return;
    const runState = runStates.peek(runKey);
    if (runState !== undefined) {
      resetStallProgress(runState);
    }
  };

  const getRunStallStatus = (runKey: string | undefined): RunStallStatus =>
    formatRunStallStatus(runKey === undefined ? undefined : runStates.peek(runKey));

  return {
    checkReadSlice,
    recordReadSlice,
    checkLessonRead,
    recordLessonRead,
    invalidateLessonReads,
    seedPreinjectedLessonRead,
    checkScratchpadRead,
    recordScratchpadRead,
    invalidateScratchpadReads,
    checkDiffRead,
    recordDiffRead,
    recordSearchAction,
    recordRunProgress,
    getRunStallStatus,
    consumeCompactionLedger,
    clearThreadLedger,
    syncThreadContextBoundary,
    hasThreadState,
    checkInspectorReadBudget,
    releaseInspectorReadReservation,
    recordInspectorReadUsage,
    getCachedDelegatedRole,
    setCachedDelegatedRole,
  };
}

function attachReadTelemetryMonitor(
  store: WorkspaceRunStateShape,
  monitor: ExecutionTelemetryMonitor.ExecutionTelemetryMonitor["Service"],
  runSyncExit: ReturnType<typeof Effect.runSyncExitWith<never>>,
): WorkspaceRunStateShape {
  return {
    ...store,
    checkReadSlice: (input) => {
      const beforeStatus = store.getRunStallStatus(input.runKey);
      const result = store.checkReadSlice(input);
      const afterStatus = store.getRunStallStatus(input.runKey);
      const scopeKey = String(input.threadId ?? input.runKey ?? "default");
      const sliceKey = `L${input.startLine}-L${input.endLine}`;
      const agentIdField = input.runKey === undefined ? {} : { agentId: input.runKey };
      if (result.deduplicated) {
        runSyncExit(
          monitor.recordFileRead({
            scopeKey,
            ...agentIdField,
            path: input.displayPath,
            sliceKey,
            contentHash: input.fileSignature,
            deduplicated: true,
            repeated: true,
          }),
        );
      } else if (afterStatus.totalRepeatedReads > beforeStatus.totalRepeatedReads) {
        runSyncExit(
          monitor.recordFileRead({
            scopeKey,
            ...agentIdField,
            path: input.displayPath,
            sliceKey,
            contentHash: input.fileSignature,
            deduplicated: false,
            repeated: true,
          }),
        );
      }
      return result;
    },
    recordReadSlice: (input) => {
      store.recordReadSlice(input);
      const scopeKey = String(input.threadId ?? input.runKey ?? "default");
      runSyncExit(
        monitor.recordFileRead({
          scopeKey,
          ...(input.runKey === undefined ? {} : { agentId: input.runKey }),
          path: input.displayPath,
          sliceKey: `L${input.startLine}-L${input.endLine}`,
          contentHash: input.fileSignature,
          deduplicated: false,
          repeated: false,
        }),
      );
    },
  };
}

const defaultStoresByStateDir = new BoundedLruMap<string, WorkspaceRunStateShape>(MAX_STATE_DIRS);

function getDefaultStoreForStateDir(stateDir: string | undefined): WorkspaceRunStateShape {
  const key = normalizeStateDirKey(stateDir);
  const existing = defaultStoresByStateDir.get(key);
  if (existing !== undefined) return existing;
  const created = makeWorkspaceRunStateStore();
  defaultStoresByStateDir.set(key, created);
  return created;
}

export class WorkspaceRunState extends Context.Service<WorkspaceRunState, WorkspaceRunStateShape>()(
  "ec/mcp/WorkspaceRunState",
) {
  static readonly layerTest = (): Layer.Layer<WorkspaceRunState> =>
    Layer.sync(WorkspaceRunState, makeWorkspaceRunStateStore);
}

export const resolveWorkspaceRunState = Effect.fn("WorkspaceRunState.resolve")(
  function* (options?: {
    readonly layerService?: Option.Option<WorkspaceRunStateShape>;
    readonly fallbackStateDir?: string;
  }) {
    const callService = yield* Effect.serviceOption(WorkspaceRunState);
    let baseStore: WorkspaceRunStateShape;
    if (Option.isSome(callService)) {
      baseStore = callService.value;
    } else if (options?.layerService !== undefined && Option.isSome(options.layerService)) {
      baseStore = options.layerService.value;
    } else {
      const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const stateDir = Option.isSome(serverConfig)
        ? serverConfig.value.stateDir
        : options?.fallbackStateDir;
      baseStore = getDefaultStoreForStateDir(stateDir);
    }
    const monitorOption = yield* Effect.serviceOption(
      ExecutionTelemetryMonitor.ExecutionTelemetryMonitor,
    );
    if (Option.isNone(monitorOption)) {
      return baseStore;
    }
    const runSyncExit = Effect.runSyncExitWith(yield* Effect.context<never>());
    return attachReadTelemetryMonitor(baseStore, monitorOption.value, runSyncExit);
  },
);

function selectActiveOrLatestRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | undefined {
  let latestActive: OrchestrationV2Run | undefined;
  let latestAny: OrchestrationV2Run | undefined;
  for (const candidate of runs) {
    if (latestAny === undefined || candidate.ordinal > latestAny.ordinal) {
      latestAny = candidate;
    }
    if (
      ACTIVE_RUN_STATUS_SET.has(candidate.status) &&
      (latestActive === undefined || candidate.ordinal > latestActive.ordinal)
    ) {
      latestActive = candidate;
    }
  }
  return latestActive ?? latestAny;
}

export const resolveWorkspaceCallerIdentity = Effect.fn("WorkspaceRunState.resolveCallerIdentity")(
  function* (storeOverride?: WorkspaceRunStateShape): Effect.fn.Return<WorkspaceCallerIdentity> {
    const invocationOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isNone(invocationOption)) {
      return {
        threadId: undefined,
        runId: undefined,
        runKey: undefined,
        delegatedRole: undefined,
      };
    }
    const scope = invocationOption.value;
    const threadCaller = scope.thread;
    if (threadCaller === undefined) {
      return {
        threadId: undefined,
        runId: undefined,
        runKey: undefined,
        delegatedRole: undefined,
      };
    }
    const threadId = threadCaller.threadId;
    const providerSessionId = threadCaller.providerSessionId;
    const threadsOption = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );

    let selectedRun: OrchestrationV2Run | undefined;
    let callerThreadRecord: Parameters<typeof resolveCallerDelegatedRole>[2] | undefined;

    if (Option.isSome(threadsOption)) {
      const threads = threadsOption.value;
      const records = yield* Effect.suspend(() =>
        threads.getThreadRecords(threadId, ["runs"], {
          runStatuses: ACTIVE_RUN_STATUSES,
          includeLatestRun: true,
        }),
      ).pipe(
        Effect.catch(() => Effect.undefined),
        Effect.catchDefect(() => Effect.undefined),
      );
      if (records !== undefined) {
        selectedRun = selectActiveOrLatestRun(records.runs);
        callerThreadRecord = records.thread;
      }
    }

    const runId = selectedRun?.id;
    const providerThreadId = selectedRun?.providerThreadId;
    const sessionKey = providerThreadId
      ? `provider-thread:${providerThreadId}`
      : selectedRun?.freshContext === true
        ? `run:${selectedRun.id}`
        : providerSessionId
          ? `provider-session:${providerSessionId}`
          : runId !== undefined
            ? `run:${runId}`
            : undefined;
    const runKey =
      runId !== undefined
        ? formatWorkspaceRunKey(threadId, "run", runId)
        : formatWorkspaceRunKey(
            threadId,
            "session",
            providerSessionId && providerSessionId.length > 0 ? providerSessionId : "default",
          );

    const store = storeOverride ?? (yield* resolveWorkspaceRunState());
    const cachedRole = store.getCachedDelegatedRole(runKey);
    if (cachedRole.resolved) {
      return {
        threadId,
        runId,
        runKey,
        sessionKey,
        delegatedRole: cachedRole.role,
      };
    }

    let delegatedRole: DelegatedLineageRole | undefined;
    if (Option.isSome(threadsOption)) {
      const threads = threadsOption.value;
      const resolved = yield* Effect.suspend(() =>
        resolveCallerDelegatedRole(scope, threads, callerThreadRecord),
      ).pipe(
        Effect.map((role) => ({ ok: true as const, role })),
        Effect.orElseSucceed(() => ({ ok: false as const, role: undefined })),
        Effect.catchDefect(() => Effect.succeed({ ok: false as const, role: undefined })),
      );
      if (resolved.ok) {
        delegatedRole = resolved.role;
        store.setCachedDelegatedRole(runKey, delegatedRole);
      }
    }

    return {
      threadId,
      runId,
      runKey,
      sessionKey,
      delegatedRole,
    };
  },
);

/**
 * Reserves one inspector read/search call up front and settles the slot once on every exit:
 * pure interruption releases the reservation, while failures, defects, and unsettled exits charge.
 */
export function withInspectorReadBudget<A, E, EDeny, R>(
  store: WorkspaceRunStateShape,
  runKey: string | undefined,
  onDenied: (message: string) => EDeny,
  use: (recordUsage: InspectorReadUsageRecorder) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | EDeny, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => ({
      budgetCheck: store.checkInspectorReadBudget(runKey),
      settled: false,
    })),
    (reservation): Effect.Effect<A, E | EDeny, R> => {
      if (!reservation.budgetCheck.allowed) {
        return Effect.fail(onDenied(reservation.budgetCheck.message));
      }
      return use((returnedLines, options) => {
        if (reservation.settled) return undefined;
        reservation.settled = true;
        return store.recordInspectorReadUsage(runKey, returnedLines, options);
      });
    },
    (reservation, exit) =>
      Effect.sync(() => {
        if (!reservation.budgetCheck.allowed || reservation.settled) return;
        reservation.settled = true;
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
          store.releaseInspectorReadReservation(runKey);
          return;
        }
        store.recordInspectorReadUsage(runKey, 0, { duplicate: false });
      }),
  );
}
