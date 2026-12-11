const CREDENTIAL_KEY_NAME =
  /["']?[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b["']?/u;
const CREDENTIAL_KEY = String.raw`${CREDENTIAL_KEY_NAME.source}\s*[:=]`;
const AUTH_SCHEME = /Bearer|Basic/u;
// Only check for a new assignment after a separator, so the candidate key runs don't overlap.
const HTTP_URL_CHAR = String.raw`(?:[^\s<>",;]|[,;](?!${CREDENTIAL_KEY}\s*(?:(?:${AUTH_SCHEME.source})\s+)?["']))`;

function urlEnd(match: string): number {
  let end = match.length;
  while (end > 0 && "),.;!?'".includes(match[end - 1]!)) end -= 1;
  return end;
}

function redactUrl(match: string): string {
  const end = urlEnd(match);
  const trailing = match.slice(end);
  const candidate = match.slice(0, end);
  try {
    const url = new URL(candidate);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return `${url.toString()}${trailing}`;
  } catch {
    return "[REDACTED_URL]";
  }
}

function redactSpan(
  _match: string,
  assignment: string | undefined,
  assignmentScheme: string | undefined,
  scheme: string | undefined,
  doubleQuoted: string | undefined,
  doubleClose: string | undefined,
  singleQuoted: string | undefined,
  singleClose: string | undefined,
  credentialUrl: string | undefined,
  urlOrOffset: string | number | undefined,
): string {
  if (typeof urlOrOffset === "string") {
    return redactUrl(urlOrOffset).replace(CREDENTIAL_SPAN, redactSpan);
  }

  const value = doubleQuoted ?? singleQuoted;
  const breaks = value?.match(/[\r\n]+[^\S\r\n]*/gu)?.join("") ?? "";
  const keepQuotes = value !== undefined && assignment && !assignmentScheme;
  const open = keepQuotes ? (doubleQuoted === undefined ? "'" : '"') : "";
  const close = keepQuotes ? (doubleClose ?? singleClose ?? "") : "";
  const trailing = credentialUrl?.slice(urlEnd(credentialUrl)) ?? "";
  return (
    (assignment ?? "") +
    (assignmentScheme ?? scheme ?? "") +
    open +
    "[REDACTED]" +
    breaks +
    close +
    trailing
  );
}

const CREDENTIAL_SPAN = new RegExp(
  String.raw`(?:((?<![\w-])${CREDENTIAL_KEY}\s*)((?:${AUTH_SCHEME.source})\s+)?|\b((?:${AUTH_SCHEME.source})\s+))` +
    String.raw`(?:"((?:\\[\s\S]|[^"\\])*)(?:(")|\\?$)|'((?:\\[\s\S]|[^'\\])*)(?:(')|\\?$)|(https?:\/\/${HTTP_URL_CHAR}*)|(?![\s"'])[^\s,;]+)|` +
    String.raw`\b(?:sk-[A-Za-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+)`,
  "giu",
);
const CREDENTIAL_OR_URL_SPAN = new RegExp(
  CREDENTIAL_SPAN.source + String.raw`|(\bhttps?:\/\/${HTTP_URL_CHAR}+)`,
  CREDENTIAL_SPAN.flags,
);

export function redactCredentialText(text: string): string {
  // Match original spans so a URL inside a credential cannot change its quote boundaries.
  return text.replace(CREDENTIAL_OR_URL_SPAN, redactSpan);
}

export interface CredentialBoundary {
  readonly quote: "" | '"' | "'";
  readonly escaped: boolean;
  readonly inUrl: boolean;
  readonly pending: string;
}

export const INITIAL_CREDENTIAL_BOUNDARY: CredentialBoundary = {
  quote: "",
  escaped: false,
  inUrl: false,
  pending: "",
};

const MAX_PENDING_LENGTH = 128;
const SPACE = /\s/u;

function prefixesOf(...words: string[]): string {
  return words
    .flatMap((word) => Array.from(word, (_, index) => word.slice(0, index + 1)))
    .join("|");
}

const AUTH_PREFIX = prefixesOf(...AUTH_SCHEME.source.split("|"));
const URL_PREFIX = prefixesOf("https://", "http://");
const SCHEME_PENDING = String.raw`(?:(?:${AUTH_PREFIX})|(?:${AUTH_SCHEME.source})\s+(?:${URL_PREFIX})?)`;
const KEY_PENDING = String.raw`(?:${CREDENTIAL_KEY}\s*(?:${SCHEME_PENDING}|${URL_PREFIX})?|${CREDENTIAL_KEY_NAME.source}\s*|["']?[\w-]+|["'])`;
const URL_ASSIGNMENT_PENDING = new RegExp(String.raw`^[,;](?:${KEY_PENDING})?$`, "iu");
const CREDENTIAL_PENDING = new RegExp(
  String.raw`(?<![\w-])${KEY_PENDING}$|\b(?:(?:${AUTH_SCHEME.source})\s+(?:${URL_PREFIX})?|(?:${URL_PREFIX}))$`,
  "iu",
);
const EXTENDIBLE_VALUE = new RegExp(String.raw`^(?:(?:${AUTH_PREFIX})|(?:${URL_PREFIX}))$`, "iu");

function boundedSuffix(text: string, start: number): string {
  let suffix = "";
  let inSpace = false;
  for (let index = text.length - 1; index >= start && suffix.length < MAX_PENDING_LENGTH; index--) {
    const char = text[index]!;
    if (SPACE.test(char)) {
      if (!inSpace) suffix = " " + suffix;
      inSpace = true;
    } else {
      suffix = char + suffix;
      inSpace = false;
    }
  }
  return suffix;
}

function pendingUrlAssignment(text: string): string {
  // The key grammar permits arbitrarily long word prefixes. Only its ending affects recognition.
  const compact = text.replace(
    /^([,;]["']?)[\w-]{64,}/u,
    (key, prefix: string) => prefix + key.slice(-32),
  );
  const pending = compact.replace(/\s+/gu, " ");
  return pending.length <= MAX_PENDING_LENGTH && URL_ASSIGNMENT_PENDING.test(pending)
    ? pending
    : "";
}

export function hasOpenCredentialState(boundary: CredentialBoundary): boolean {
  return boundary.quote !== "" || boundary.inUrl || boundary.pending !== "";
}

export function advanceCredentialBoundary(
  initial: CredentialBoundary,
  text: string,
): CredentialBoundary {
  if (text.length === 0) return initial;

  let start = 0;
  const quote = initial.quote;
  if (quote) {
    let escaped = initial.escaped;
    let closed = false;
    while (start < text.length) {
      const char = text[start++]!;
      if (escaped) escaped = false;
      else if (char === quote) {
        closed = true;
        break;
      } else escaped = char === "\\";
    }
    if (!closed) {
      return { ...INITIAL_CREDENTIAL_BOUNDARY, quote, escaped };
    }
  }

  // Replaying the URL suffix lets a split separator and key use the same lookahead as redaction.
  const input = initial.inUrl
    ? "https://u/" + initial.pending + text
    : initial.pending + text.slice(start);
  let end = 0;
  let lastSpan: RegExpMatchArray | undefined;
  for (const span of input.matchAll(CREDENTIAL_OR_URL_SPAN)) {
    lastSpan = span;
    end = span.index! + span[0].length;
  }
  if (lastSpan) {
    const [
      match,
      assignment,
      assignmentScheme,
      scheme,
      doubleQuoted,
      doubleClose,
      singleQuoted,
      singleClose,
      credentialUrl,
      standaloneUrl,
    ] = lastSpan;
    const value = doubleQuoted ?? singleQuoted;
    const prefixLength = (assignment ?? scheme ?? "").length + (assignmentScheme ?? "").length;
    if (value !== undefined && doubleClose === undefined && singleClose === undefined) {
      return {
        ...INITIAL_CREDENTIAL_BOUNDARY,
        quote: doubleQuoted === undefined ? "'" : '"',
        escaped: match.length > prefixLength + 1 + value.length,
      };
    }
    const url = credentialUrl ?? standaloneUrl;
    if (url !== undefined) {
      const separator = Math.max(url.lastIndexOf(","), url.lastIndexOf(";"));
      const pending =
        separator < 0 ? "" : pendingUrlAssignment(input.slice(end - url.length + separator));
      if (pending || end === input.length) {
        return { ...INITIAL_CREDENTIAL_BOUNDARY, inUrl: true, pending: pending || "x" };
      }
    } else if (prefixLength > 0 && value === undefined) {
      if (EXTENDIBLE_VALUE.test(match.slice(prefixLength))) {
        end = lastSpan.index!;
      } else if (end === input.length) {
        // Preserve the unquoted value's boundary without retaining the value itself.
        return { ...INITIAL_CREDENTIAL_BOUNDARY, pending: "token=x" };
      }
    }
  }

  const pending = CREDENTIAL_PENDING.exec(boundedSuffix(input, end))?.[0] ?? "";
  return pending ? { ...INITIAL_CREDENTIAL_BOUNDARY, pending } : INITIAL_CREDENTIAL_BOUNDARY;
}
