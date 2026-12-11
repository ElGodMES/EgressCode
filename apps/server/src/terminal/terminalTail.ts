import {
  advanceCredentialBoundary,
  hasOpenCredentialState,
  INITIAL_CREDENTIAL_BOUNDARY,
  redactCredentialText,
  type CredentialBoundary,
} from "@egresscode/shared/redactCredentialText";

export const TERMINAL_TAIL_RAW_BYTES = 64 * 1024;
const TERMINAL_TAIL_TEXT_BYTES = 16 * 1024;

export interface TerminalTail {
  readonly text: string;
  readonly truncated: boolean;
}

type Mode =
  | "ground"
  | "escape"
  | "intermediate"
  | "csi"
  | "osc"
  | "string"
  | "oscEsc"
  | "stringEsc";

export interface TailBoundary {
  readonly mode: Mode;
  readonly atLineStart: boolean;
  readonly afterCr: boolean;
  readonly credential: CredentialBoundary;
}

export const INITIAL_TAIL_BOUNDARY: TailBoundary = {
  mode: "ground",
  atLineStart: true,
  afterCr: false,
  credential: INITIAL_CREDENTIAL_BOUNDARY,
};

function controlMode(code: number): Mode {
  switch (code) {
    case 0x1b:
      return "escape";
    case 0x9b:
      return "csi";
    case 0x9d:
      return "osc";
    case 0x90:
    case 0x98:
    case 0x9e:
    case 0x9f:
      return "string";
    default:
      return "ground";
  }
}

export function scanTerminalTail(data: string, initial: TailBoundary, collect = false) {
  let { mode, atLineStart, afterCr } = initial;
  let lineBreaks = 0;
  const visible: string[] = [];

  let runStart = 0;
  for (let index = 0; index < data.length; index += 1) {
    const code = data.charCodeAt(index);
    if (mode === "ground" && (code === 9 || (code >= 0x20 && (code < 0x7f || code > 0x9f)))) {
      atLineStart = false;
      afterCr = false;
      continue;
    }

    if (runStart < index) visible.push(data.slice(runStart, index));
    runStart = index + 1;
    switch (mode) {
      case "ground":
        if (code === 0x0d || code === 0x0a) {
          if (code === 0x0d || !afterCr) {
            visible.push("\n");
            lineBreaks += 1;
          }
          atLineStart = true;
          afterCr = code === 0x0d;
        } else {
          mode = controlMode(code);
        }
        break;
      case "osc":
      case "oscEsc":
      case "string":
      case "stringEsc": {
        const osc = mode === "osc" || mode === "oscEsc";
        if (
          code === 0x9c ||
          code === 0x18 ||
          code === 0x1a ||
          (osc && code === 7) ||
          ((mode === "oscEsc" || mode === "stringEsc") && code === 0x5c)
        ) {
          mode = "ground";
        } else if (osc) {
          mode = code === 0x1b ? "oscEsc" : "osc";
        } else {
          mode = code === 0x1b ? "stringEsc" : "string";
        }
        break;
      }
      default:
        if (code === 0x18 || code === 0x1a) {
          mode = "ground";
        } else if (controlMode(code) !== "ground") {
          mode = controlMode(code);
        } else if (mode === "escape" && code >= 0x50 && code <= 0x5f) {
          mode = controlMode(code + 0x40);
        } else if (mode === "escape" && code >= 0x20 && code <= 0x2f) {
          mode = "intermediate";
        } else if (code >= (mode === "csi" ? 0x40 : 0x30) && code <= 0x7e) {
          mode = "ground";
        }
    }
  }
  if (runStart < data.length) visible.push(data.slice(runStart));
  const text = visible.join("");
  const credential = advanceCredentialBoundary(initial.credential, text);
  return {
    boundary: { mode, atLineStart, afterCr, credential },
    lineBreaks,
    text: collect ? text : "",
  };
}

export function terminalTailLineLimit(lines: number | undefined): number {
  return lines === undefined || !Number.isFinite(lines)
    ? 40
    : Math.min(200, Math.max(1, Math.trunc(lines)));
}

export function finishTerminalTail(
  visible: string,
  boundary: TailBoundary,
  lines: number,
  truncated: boolean,
): TerminalTail {
  let credential = boundary.credential;
  let start = 0;
  // A discarded line can close one credential and open another before the newline.
  if (!boundary.atLineStart || hasOpenCredentialState(credential)) {
    truncated = true;
    while (start < visible.length) {
      const newline = visible.indexOf("\n", start);
      const end = newline === -1 ? visible.length : newline + 1;
      credential = advanceCredentialBoundary(credential, visible.slice(start, end));
      start = end;
      if (!hasOpenCredentialState(credential)) break;
    }
  }

  const source = visible.slice(start).toWellFormed();
  const rawLines = source.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  // Masking preserves newlines, including inside quoted values.
  const maskedLines = redactCredentialText(source).split("\n");
  let first = rawLines.length;
  let bytes = 0;
  const selected: string[] = [];
  while (first > 0 && selected.length < lines) {
    const raw = rawLines[first - 1]!;
    const masked = maskedLines[first - 1]! + (raw.endsWith("\n") ? "\n" : "");
    bytes += Buffer.byteLength(masked);
    if (Buffer.byteLength(raw) > TERMINAL_TAIL_TEXT_BYTES || bytes > TERMINAL_TAIL_TEXT_BYTES)
      break;
    selected.push(masked);
    first -= 1;
  }
  return {
    text: selected.reverse().join(""),
    truncated: truncated || first > 0,
  };
}
