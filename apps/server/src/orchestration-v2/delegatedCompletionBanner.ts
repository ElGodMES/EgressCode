const MARKER = "[truncated; call task_status for the full result]";
const OMITTED = "[summary omitted; call task_status for the full result]";
const FOOTER = "Some summaries were shortened; call task_status with a taskId for the full result.";

const MAX_EXCERPT_CHARS = 2500;
const MAX_CONTENT_CHARS = MAX_EXCERPT_CHARS - 1 - MARKER.length;
const VERDICT_PREFIX = /^(?:PASS|FAIL)\b/;

export interface DelegatedCompletionBannerTask {
  title: string;
  taskId: string;
  role?: string | undefined;
  checklistItemId?: string | undefined;
  status: string;
  receipt?: string | undefined;
  threadLink: string;
  summary: string;
}

export interface DelegatedCompletionBannerOptions {
  inlineCapBytes?: number | undefined;
}

const textEncoder = new TextEncoder();
const utf8Bytes = (text: string): number => textEncoder.encode(text).length;
const OMITTED_BYTES = utf8Bytes(OMITTED);

const normalizeSummary = (summary: string): string =>
  summary.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");

const isReviewRole = (role?: string): boolean => (role ?? "").toLowerCase().includes("review");

const getFirstLine = (summary: string): string => {
  const idx = summary.indexOf("\n");
  return idx === -1 ? summary : summary.slice(0, idx);
};

const sliceSafe = (text: string, maxUnits: number): string => {
  if (maxUnits <= 0 || text.length === 0) return "";
  if (maxUnits >= text.length) return text;
  let slice = text.slice(0, maxUnits);
  const last = slice.charCodeAt(slice.length - 1);
  if (last >= 0xd800 && last <= 0xdbff && maxUnits < text.length) {
    slice = slice.slice(0, -1);
  }
  return slice;
};

const capFirstLine = (summary: string, max: number): string => {
  const idx = summary.indexOf("\n");
  if (idx === -1) return sliceSafe(summary, max);
  return sliceSafe(summary, Math.min(max, idx)) + summary.slice(idx);
};

const trimToUtf8Bytes = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0 || text.length === 0) return "";
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    end += cp > 0xffff ? 2 : 1;
  }
  return text.slice(0, end);
};

const buildPrefix = (task: DelegatedCompletionBannerTask): string => {
  const role = task.role?.trim() || "unknown";
  const checklistItemId = task.checklistItemId?.trim();
  const checklistPart = checklistItemId ? `checklistItemId: ${checklistItemId}; ` : "";
  const receipt = task.receipt?.trim() || "none";
  return [
    `Delegated task "${task.title}" finished. taskId: ${task.taskId}; role: ${role}; ${checklistPart}status: ${task.status}; receipt: ${receipt}.`,
    `Thread: ${task.threadLink}`,
    "Summary:",
  ].join("\n");
};

export function formatDelegatedCompletionBanner(
  tasks: ReadonlyArray<DelegatedCompletionBannerTask>,
  options?: DelegatedCompletionBannerOptions,
): string {
  const cap = Math.max(0, Math.min(options?.inlineCapBytes ?? 16000, 16000));

  let verdictCapped = false;
  const normalized = tasks.map((task) => {
    let s = normalizeSummary(task.summary);
    if (isReviewRole(task.role)) {
      const firstLine = getFirstLine(s);
      if (VERDICT_PREFIX.test(firstLine) && firstLine.length > 200) {
        const capped = capFirstLine(s, 200);
        if (capped !== s) {
          verdictCapped = true;
          s = capped;
        }
      }
    }
    return s;
  });

  const prefixes = tasks.map(buildPrefix);

  const buildBanner = (excerpts: ReadonlyArray<string>, shortened: boolean): string => {
    const blocks = tasks.map((_, i) => `${prefixes[i]!}\n${excerpts[i]!}`);
    const joined = blocks.join("\n\n");
    return shortened ? `${joined}\n\n${FOOTER}` : joined;
  };

  const isShortened = (excerpts: ReadonlyArray<string>): boolean => {
    if (verdictCapped) return true;
    return excerpts.some((ex, i) => ex !== normalized[i]!);
  };

  const cappedSummaries = normalized.map((summary) => {
    if (summary.length <= MAX_EXCERPT_CHARS) return summary;
    const content = sliceSafe(summary, MAX_CONTENT_CHARS);
    return `${content}\n${MARKER}`;
  });
  const initialBanner = buildBanner(cappedSummaries, isShortened(cappedSummaries));
  if (utf8Bytes(initialBanner) <= cap) {
    return initialBanner;
  }

  const normalizedBytes = normalized.map(utf8Bytes);

  const minExcerpts = tasks.map((task, i) => {
    const s = normalized[i]!;
    if (isReviewRole(task.role)) {
      const firstLine = getFirstLine(s);
      if (VERDICT_PREFIX.test(firstLine)) return firstLine;
    }
    if (s.length <= MAX_EXCERPT_CHARS && normalizedBytes[i]! <= OMITTED_BYTES) {
      return s;
    }
    return OMITTED;
  });

  const minChars = tasks.map((task, i) => {
    if (isReviewRole(task.role)) {
      const firstLine = getFirstLine(normalized[i]!);
      if (VERDICT_PREFIX.test(firstLine)) return firstLine.length;
    }
    return 0;
  });

  let bestExcerpts: string[] = minExcerpts.slice();
  const minBanner = buildBanner(minExcerpts, isShortened(minExcerpts));
  const minBannerBytes = utf8Bytes(minBanner);
  const canUpgrade = minBannerBytes < cap;

  if (canUpgrade) {
    let low = 1;
    let high = MAX_EXCERPT_CHARS;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const ex = tasks.map((_, i) => {
        const summary = normalized[i]!;
        if (minExcerpts[i] === summary) return summary;
        const L = summary.length;
        if (mid >= L) return summary;
        if (mid < minChars[i]!) return minExcerpts[i]!;
        const content = sliceSafe(summary, Math.min(mid, MAX_CONTENT_CHARS));
        if (content.length === 0) return minExcerpts[i]!;
        return `${content}\n${MARKER}`;
      });
      const banner = buildBanner(ex, isShortened(ex));
      if (utf8Bytes(banner) <= cap) {
        bestExcerpts = ex;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
  }

  let banner = buildBanner(bestExcerpts, isShortened(bestExcerpts));

  if (utf8Bytes(banner) > cap) {
    banner = trimToUtf8Bytes(banner, cap);
  }

  return banner;
}
