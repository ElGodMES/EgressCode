const MARKER = "[truncated; call task_status for the full result]";
const OMITTED = "[summary omitted; call task_status for the full result]";
const FOOTER = "Some summaries were shortened; call task_status with a taskId for the full result.";

const MAX_EXCERPT_CHARS = 2500;
const MAX_CONTENT_CHARS = MAX_EXCERPT_CHARS - 1 - MARKER.length;

export interface DelegatedCompletionBannerTask {
  title: string;
  taskId: string;
  role?: string;
  checklistItemId?: string;
  status: string;
  receipt?: string;
  threadLink: string;
  summary: string;
}

export interface DelegatedCompletionBannerOptions {
  inlineCapBytes?: number;
}

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

const normalizeSummary = (summary: string): string =>
  summary.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");

const isReviewRole = (role?: string): boolean => (role ?? "").toLowerCase().includes("review");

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
  if (idx === -1) return summary.slice(0, max);
  return summary.slice(0, Math.min(max, idx)) + summary.slice(idx);
};

const buildPrefix = (task: DelegatedCompletionBannerTask): string => {
  const role = task.role && task.role.trim().length > 0 ? task.role : "unknown";
  const checklistPart =
    task.checklistItemId && task.checklistItemId.trim().length > 0
      ? `checklistItemId: ${task.checklistItemId}; `
      : "";
  return [
    `Delegated task "${task.title}" finished. taskId: ${task.taskId}; role: ${role}; ${checklistPart}status: ${task.status}; receipt: ${task.receipt ?? "none"}.`,
    `Thread: ${task.threadLink}`,
    "Summary:",
  ].join("\n");
};

export function formatDelegatedCompletionBanner(
  tasks: ReadonlyArray<DelegatedCompletionBannerTask>,
  options?: DelegatedCompletionBannerOptions,
): string {
  const cap = Math.min(options?.inlineCapBytes ?? 16000, 16000);

  let verdictCapped = false;
  const normalized = tasks.map((task) => {
    let s = normalizeSummary(task.summary);
    if (isReviewRole(task.role)) {
      const firstLineEnd = s.indexOf("\n");
      const firstLine = firstLineEnd === -1 ? s : s.slice(0, firstLineEnd);
      if (/^(PASS|FAIL)/.test(firstLine) && firstLine.length > 200) {
        const capped = capFirstLine(s, 200);
        if (capped !== s) {
          verdictCapped = true;
          s = capped;
        }
      }
    }
    return s;
  });

  const minExcerpts = tasks.map((task, i) => {
    if (isReviewRole(task.role)) {
      const s = normalized[i]!;
      const firstLineEnd = s.indexOf("\n");
      const firstLine = firstLineEnd === -1 ? s : s.slice(0, firstLineEnd);
      if (/^(PASS|FAIL)/.test(firstLine)) return firstLine;
    }
    return OMITTED;
  });

  const minChars = tasks.map((task, i) => {
    if (isReviewRole(task.role)) {
      const s = normalized[i]!;
      const firstLineEnd = s.indexOf("\n");
      const firstLine = firstLineEnd === -1 ? s : s.slice(0, firstLineEnd);
      if (/^(PASS|FAIL)/.test(firstLine)) return firstLine.length;
    }
    return 0;
  });

  const prefixes = tasks.map(buildPrefix);

  const buildBanner = (excerpts: ReadonlyArray<string>, shortened: boolean): string => {
    const blocks = tasks.map((_, i) => `${prefixes[i]!}\n${excerpts[i]!}`);
    const joined = blocks.join("\n\n");
    return shortened ? `${joined}\n\n${FOOTER}` : joined;
  };

  const isShortened = (excerpts: ReadonlyArray<string>): boolean => {
    if (verdictCapped) return true;
    return excerpts.some((ex, i) => {
      if (ex.includes(MARKER)) return true;
      return ex !== normalized[i]!;
    });
  };

  let bestExcerpts: string[] = minExcerpts.slice();
  const minBanner = buildBanner(minExcerpts, isShortened(minExcerpts));
  const minBannerBytes = utf8Bytes(minBanner);
  const canUpgrade = minBannerBytes < cap;

  if (canUpgrade) {
    let low = 1;
    let high = MAX_CONTENT_CHARS;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const ex = tasks.map((_, i) => {
        const summary = normalized[i]!;
        const L = summary.length;
        if (mid >= L) return summary;
        if (mid < minChars[i]!) return minExcerpts[i]!;
        const content = sliceSafe(summary, mid);
        return `${content}\n${MARKER}`;
      });
      const banner = buildBanner(ex, isShortened(ex));
      if (utf8Bytes(banner) < cap) {
        bestExcerpts = ex;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
  }

  let banner = buildBanner(bestExcerpts, isShortened(bestExcerpts));

  if (utf8Bytes(banner) > cap) {
    const codePoints = Array.from(banner);
    while (codePoints.length > 0 && utf8Bytes(codePoints.join("")) > cap) {
      codePoints.pop();
    }
    banner = codePoints.join("");
  }

  return banner;
}
