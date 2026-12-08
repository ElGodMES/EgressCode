import type {
  AdaptiveExecutionDecision,
  OrchestrationV2ThreadScratchpadItem,
} from "@egresscode/contracts";
import {
  isAbsolutePath,
  isNetworkPath,
  isWindowsDrivePath,
  normalizeProjectPathForComparison,
  workspaceRelativeFilePath,
} from "@egresscode/shared/path";
import { utf8ByteLength } from "@egresscode/shared/scratchpad";

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_ORIENTATION_OWNED_FILES = 12;

function hasSoloOrientationCapability(
  activatedCapabilities: AdaptiveExecutionDecision["activatedCapabilities"],
): boolean {
  return activatedCapabilities.some(
    (cap) => cap === "scratchpad" || cap === "checklist" || cap === "review",
  );
}

export function isSoloOrientationEligible(
  decision: Pick<AdaptiveExecutionDecision, "resolvedMode" | "activatedCapabilities">,
): boolean {
  return (
    (decision.resolvedMode === "augmented" || decision.resolvedMode === "hybrid") &&
    hasSoloOrientationCapability(decision.activatedCapabilities)
  );
}

function truncateUtf8ToByteBudget(
  text: string,
  maxBytes: number,
  truncationMarker = "\n[...truncated for adaptive budget]",
): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  const markerBytes = utf8ByteLength(truncationMarker);
  if (maxBytes <= markerBytes) {
    let acc = "";
    for (const char of text) {
      if (utf8ByteLength(`${acc}${char}`) > maxBytes) break;
      acc += char;
    }
    return acc;
  }
  const contentBudget = maxBytes - markerBytes;
  const keptLines: Array<string> = [];
  let usedBytes = 0;
  for (const line of text.split("\n")) {
    const separatorBytes = keptLines.length === 0 ? 0 : 1;
    const lineBytes = utf8ByteLength(line);
    if (usedBytes + separatorBytes + lineBytes > contentBudget) {
      if (keptLines.length === 0) {
        let partial = "";
        for (const char of line) {
          if (utf8ByteLength(`${partial}${char}`) > contentBudget) break;
          partial += char;
        }
        if (partial.length > 0) keptLines.push(partial);
      }
      break;
    }
    keptLines.push(line);
    usedBytes += separatorBytes + lineBytes;
  }
  return `${keptLines.join("\n")}${truncationMarker}`;
}

function sanitizeBriefField(value: string, maxChars: number): string {
  const normalized = value
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 3) return normalized.slice(0, maxChars);
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

/** Derives strict relative subdirectories inside `root` for internal state/secrets dirs without FS I/O. */
export function computePrivateRelativePrefixes(
  root: string | undefined,
  internalDirs: ReadonlyArray<string | null | undefined>,
): ReadonlyArray<string> {
  const trimmedRoot = root?.trim();
  if (!trimmedRoot) return [];
  const prefixes: Array<string> = [];
  for (const dir of internalDirs) {
    if (typeof dir !== "string" || dir.trim().length === 0) continue;
    const rel = workspaceRelativeFilePath(dir.trim(), trimmedRoot);
    if (rel !== null && rel !== ".") {
      const normalized = rel.replaceAll("\\", "/").replace(/\/+$/, "");
      if (normalized.length > 0) prefixes.push(normalized);
    }
  }
  return prefixes;
}

/**
 * Pure lexical validator for workspace-relative paths. Rejects absolute, network, root-relative,
 * drive-relative, home, dot-segment escape, mixed-separator, and private state/internal forms.
 */
export function sanitizeWorkspaceRelativePath(
  rawPath: string,
  privateRelativePrefixes?: ReadonlyArray<string>,
): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || /[\0-\x1f\x7f]/.test(trimmed)) return null;
  if (trimmed.includes("/") && trimmed.includes("\\")) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.startsWith("~")) return null;
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.includes(":")) return null;
  if (/[*?<>|"'#?]/.test(trimmed)) return null;

  const slashNormalized = trimmed.replaceAll("\\", "/");
  const normalized = slashNormalized.startsWith("./") ? slashNormalized.slice(2) : slashNormalized;
  if (normalized.length === 0 || normalized.endsWith("/")) return null;

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return null;
    const lower = segment.toLowerCase();
    if (lower === ".ec" || lower === ".git") return null;
    if (lower === ".env" || lower.startsWith(".env.")) return null;
    const stem = lower.split(".")[0] ?? "";
    if (WINDOWS_RESERVED_NAME.test(stem)) return null;
  }

  if (privateRelativePrefixes && privateRelativePrefixes.length > 0) {
    const lowerNormalized = normalized.toLowerCase();
    for (const prefix of privateRelativePrefixes) {
      const lowerPrefix = prefix.toLowerCase();
      if (lowerNormalized === lowerPrefix || lowerNormalized.startsWith(`${lowerPrefix}/`)) {
        return null;
      }
    }
  }

  return normalized;
}

/** Pure lexical validator for a legitimately bound project, worktree, or run workspace root. */
export function sanitizeBoundWorkspaceRoot(
  rawRoot: string | null | undefined,
  options?: {
    readonly worktreesDir?: string | null | undefined;
    readonly privateRoots?: ReadonlyArray<string | null | undefined>;
  },
): string | undefined {
  if (typeof rawRoot !== "string") return undefined;
  const trimmed = rawRoot.trim();
  if (trimmed.length === 0 || /[\0-\x1f\x7f<>|"*?#]/.test(trimmed)) return undefined;
  if (trimmed.includes("/") && trimmed.includes("\\")) return undefined;
  if (!isAbsolutePath(trimmed) || isNetworkPath(trimmed)) return undefined;
  if (isWindowsDrivePath(trimmed)) {
    if (!/^[A-Za-z]:[/\\]/.test(trimmed) || trimmed.slice(2).includes(":")) return undefined;
  } else if (trimmed.includes(":")) {
    return undefined;
  }

  const worktreesDirTrimmed =
    typeof options?.worktreesDir === "string" ? options.worktreesDir.trim() : "";
  const isManagedWorktree =
    worktreesDirTrimmed.length > 0 &&
    (() => {
      const rel = workspaceRelativeFilePath(trimmed, worktreesDirTrimmed);
      return rel !== null && rel !== ".";
    })();

  const segments = trimmed.replaceAll("\\", "/").split("/");
  for (const segment of segments) {
    if (segment === "." || segment === "..") return undefined;
    const lower = segment.toLowerCase();
    if (lower === ".git" || lower === ".env" || lower.startsWith(".env.")) return undefined;
  }

  if (options?.privateRoots) {
    for (const priv of options.privateRoots) {
      if (typeof priv !== "string") continue;
      const trimmedPriv = priv.trim();
      if (!trimmedPriv) continue;
      const rel = workspaceRelativeFilePath(trimmed, trimmedPriv);
      if (rel === ".") return undefined;
      if (rel !== null && !isManagedWorktree) return undefined;
    }
  }

  return trimmed;
}

/**
 * Resolves a legitimately bound workspace root strictly from structured thread/run/project
 * bindings (`worktreePath` -> earliest bound root run -> `projectWorkspaceRoot`).
 * Never inspects request text, additional roots, or home fallback, and never probes the filesystem.
 */
export function resolveBoundSoloWorkspaceRoot(input: {
  readonly worktreePath?: string | null | undefined;
  readonly boundRunRoot?: string | null | undefined;
  readonly projectWorkspaceRoot?: string | null | undefined;
  readonly worktreesDir?: string | null | undefined;
  readonly privateRoots?: ReadonlyArray<string | null | undefined>;
}): string | undefined {
  const sanitizeOptions = {
    ...(input.worktreesDir !== undefined ? { worktreesDir: input.worktreesDir } : {}),
    ...(input.privateRoots !== undefined ? { privateRoots: input.privateRoots } : {}),
  };
  const worktreeTrimmed = input.worktreePath?.trim();
  if (worktreeTrimmed && worktreeTrimmed.length > 0) {
    return sanitizeBoundWorkspaceRoot(worktreeTrimmed, sanitizeOptions);
  }
  if (input.boundRunRoot === null) return undefined;
  const boundTrimmed = input.boundRunRoot?.trim();
  if (boundTrimmed && boundTrimmed.length > 0) {
    return sanitizeBoundWorkspaceRoot(boundTrimmed, sanitizeOptions);
  }
  const projectTrimmed = input.projectWorkspaceRoot?.trim();
  if (projectTrimmed && projectTrimmed.length > 0) {
    return sanitizeBoundWorkspaceRoot(projectTrimmed, sanitizeOptions);
  }
  return undefined;
}

function isChecklistItemInTrustedScope(
  item: OrchestrationV2ThreadScratchpadItem,
  normalizedBoundRoot: string | undefined,
): boolean {
  if (item.status === "completed") return false;
  if (item.root !== undefined) {
    if (normalizedBoundRoot === undefined) return false;
    const trimmedItemRoot = item.root.trim();
    if (trimmedItemRoot.length === 0) return false;
    return normalizeProjectPathForComparison(trimmedItemRoot) === normalizedBoundRoot;
  }
  return true;
}

/**
 * Selects a single unambiguous active in-scope checklist item from structured thread state only.
 * Returns `undefined` when multiple equivalent active items exist so no item details are guessed.
 */
export function selectUniqueActiveChecklistItem(
  checklistItems: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>,
  boundWorkspaceRoot?: string,
): OrchestrationV2ThreadScratchpadItem | undefined {
  const safeBoundRoot = sanitizeBoundWorkspaceRoot(boundWorkspaceRoot);
  const normalizedBoundRoot =
    safeBoundRoot !== undefined ? normalizeProjectPathForComparison(safeBoundRoot) : undefined;
  const inScopeActive = checklistItems.filter((item) =>
    isChecklistItemInTrustedScope(item, normalizedBoundRoot),
  );
  if (inScopeActive.length === 0) return undefined;

  const engaged = inScopeActive.filter(
    (item) =>
      item.status === "in_progress" || item.status === "blocked" || item.status === "failed",
  );
  if (engaged.length === 1) return engaged[0];
  if (engaged.length > 1) return undefined;

  return inScopeActive.length === 1 ? inScopeActive[0] : undefined;
}

function formatActiveChecklistContextLines(
  item: OrchestrationV2ThreadScratchpadItem,
  privateRelativePrefixes?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const safeOwnedFiles = (item.files ?? [])
    .map((file) => sanitizeWorkspaceRelativePath(file, privateRelativePrefixes))
    .filter((file): file is string => file !== null)
    .slice(0, MAX_ORIENTATION_OWNED_FILES);
  const acceptance = item.acceptanceCriteria?.trim()
    ? sanitizeBriefField(item.acceptanceCriteria, 280)
    : "";
  const expectedCheck = item.verifyCmd?.trim() ? sanitizeBriefField(item.verifyCmd, 200) : "";
  const latestEvidence =
    item.verificationEvidence && item.verificationEvidence.length > 0
      ? item.verificationEvidence
          .slice(-2)
          .map(
            (ev) =>
              `${ev.kind}=${ev.passed ? "passed" : "failed"}${ev.summary ? ` (${sanitizeBriefField(ev.summary, 100)})` : ""}`,
          )
          .join("; ")
      : "";
  const rawBlocker =
    item.status === "blocked" || item.status === "failed"
      ? (item.failureReason ?? item.blockedReason)?.trim()
      : undefined;
  const blocker = rawBlocker ? sanitizeBriefField(rawBlocker, 180) : "";

  if (
    safeOwnedFiles.length === 0 &&
    acceptance.length === 0 &&
    expectedCheck.length === 0 &&
    latestEvidence.length === 0 &&
    blocker.length === 0
  ) {
    return [];
  }

  const itemId = sanitizeBriefField(item.id, 64);
  const lines = [
    `- Active checklist context (not an inferred turn assignment): ${itemId ? `${itemId} ` : ""}[${item.status}]`,
  ];
  if (safeOwnedFiles.length > 0) {
    lines.push(
      `- Owned files: ${safeOwnedFiles.map((f) => sanitizeBriefField(f, 160)).join(", ")}`,
    );
  }
  if (acceptance.length > 0) {
    lines.push(`- Acceptance criteria: ${acceptance}`);
  }
  if (expectedCheck.length > 0) {
    lines.push(`- Expected check (not evidence): ${expectedCheck}`);
  }
  if (latestEvidence.length > 0) {
    lines.push(`- Recorded evidence: ${latestEvidence}`);
  }
  if (blocker.length > 0) {
    lines.push(`- Blocker: ${blocker}`);
  }
  return lines;
}

export function formatSelectiveAdaptiveTeamState(input: {
  readonly mode: AdaptiveExecutionDecision["resolvedMode"];
  readonly activatedCapabilities: AdaptiveExecutionDecision["activatedCapabilities"];
  readonly checklistItems?: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>;
  readonly scratchpadNotes?: string;
  readonly maxBytes: number;
  readonly workspaceRoot?: string;
  readonly privateRelativePrefixes?: ReadonlyArray<string>;
}): string | undefined {
  if (input.maxBytes <= 0) return undefined;
  const wantsChecklist = input.activatedCapabilities.includes("checklist");
  const wantsScratchpad = input.activatedCapabilities.includes("scratchpad");
  const wantsSoloOrientation = isSoloOrientationEligible({
    resolvedMode: input.mode,
    activatedCapabilities: input.activatedCapabilities,
  });
  if (!wantsChecklist && !wantsScratchpad && !wantsSoloOrientation) return undefined;

  const capsAttr = input.activatedCapabilities.join(",");
  const openTag = `<preinjected_team_state mode="${input.mode}" capabilities="${capsAttr}">\n`;
  const closeTag = "\n</preinjected_team_state>";
  const bodyBudget = input.maxBytes - (utf8ByteLength(openTag) + utf8ByteLength(closeTag));
  if (bodyBudget <= 32) return undefined;

  const checklistLines =
    wantsChecklist && input.checklistItems !== undefined && input.checklistItems.length > 0
      ? input.checklistItems.map(
          (item) =>
            `- [${item.status}] ${sanitizeBriefField(item.id, 64)}${item.owner ? ` (${sanitizeBriefField(item.owner, 48)})` : ""} ${sanitizeBriefField(item.text, 500)}`,
        )
      : [];
  const trimmedScratchpad =
    wantsScratchpad && input.scratchpadNotes !== undefined
      ? input.scratchpadNotes
          .trim()
          .replace(/<\/preinjected_team_state/gi, "&lt;/preinjected_team_state")
      : "";

  const orientationLines: Array<string> = [];
  if (wantsSoloOrientation) {
    const safeWorkspaceRoot = sanitizeBoundWorkspaceRoot(input.workspaceRoot);
    if (safeWorkspaceRoot !== undefined) {
      orientationLines.push(`- Bound workspace: ${sanitizeBriefField(safeWorkspaceRoot, 240)}`);
    }
    const activeItem =
      wantsChecklist && input.checklistItems !== undefined && input.checklistItems.length > 0
        ? selectUniqueActiveChecklistItem(input.checklistItems, safeWorkspaceRoot)
        : undefined;
    if (activeItem !== undefined) {
      orientationLines.push(
        ...formatActiveChecklistContextLines(activeItem, input.privateRelativePrefixes),
      );
    }
  }

  if (
    orientationLines.length === 0 &&
    checklistLines.length === 0 &&
    trimmedScratchpad.length === 0
  ) {
    return undefined;
  }

  const sections: Array<string> = [];
  let remainingBodyBudget = bodyBudget;
  const hasTeamSections = checklistLines.length > 0 || trimmedScratchpad.length > 0;
  if (orientationLines.length > 0) {
    const orientationText = `Current thread context:\n${orientationLines.join("\n")}`;
    const orientationCap = hasTeamSections
      ? Math.max(96, Math.floor(bodyBudget * 0.45))
      : bodyBudget;
    const boundedOrientation = truncateUtf8ToByteBudget(
      orientationText,
      orientationCap,
      "\n[...truncated orientation brief]",
    );
    sections.push(boundedOrientation);
    remainingBodyBudget = Math.max(0, bodyBudget - utf8ByteLength(boundedOrientation) - 2);
  }

  if (hasTeamSections && remainingBodyBudget >= 64) {
    if (checklistLines.length > 0 && trimmedScratchpad.length > 0) {
      const halfBudget = Math.floor((remainingBodyBudget - 2) / 2);
      const checklistSection = truncateUtf8ToByteBudget(
        `Checklist:\n${checklistLines.join("\n")}`,
        halfBudget,
        "\n[...more checklist items via ec_checklist]",
      );
      sections.push(checklistSection);
      const remaining = Math.max(64, remainingBodyBudget - utf8ByteLength(checklistSection) - 2);
      sections.push(
        truncateUtf8ToByteBudget(
          `Scratchpad:\n${trimmedScratchpad}`,
          remaining,
          "\n[...more scratchpad notes via ec_scratchpad]",
        ),
      );
    } else if (checklistLines.length > 0) {
      sections.push(
        truncateUtf8ToByteBudget(
          `Checklist:\n${checklistLines.join("\n")}`,
          remainingBodyBudget,
          "\n[...more checklist items via ec_checklist]",
        ),
      );
    } else {
      sections.push(
        truncateUtf8ToByteBudget(
          `Scratchpad:\n${trimmedScratchpad}`,
          remainingBodyBudget,
          "\n[...more scratchpad notes via ec_scratchpad]",
        ),
      );
    }
  }

  const body = truncateUtf8ToByteBudget(
    sections.join("\n\n"),
    bodyBudget,
    "\n[...truncated for adaptive budget]",
  );
  return `${openTag}${body}${closeTag}`;
}
