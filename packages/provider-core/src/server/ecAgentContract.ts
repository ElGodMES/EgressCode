import {
  WORKSPACE_DEFAULT_READ_LINES,
  WORKSPACE_MAX_BATCH_READ_LINES,
  WORKSPACE_MAX_BATCH_READ_SLICES,
  WORKSPACE_MAX_READ_LINES,
  type AdaptiveCapability,
  type ProviderInteractionMode,
  type ResolvedExecutionMode,
} from "@egresscode/contracts";

export type EcAgentContractRole = "orchestrator" | "planner" | "coder" | "reviewer";

export interface EcAgentContractCapabilities {
  readonly isInspector?: boolean | undefined;
  readonly isIndependentReviewer?: boolean | undefined;
  readonly isReadOnlySpecialist?: boolean | undefined;
  readonly resolvedExecutionMode?: ResolvedExecutionMode | undefined;
  readonly activatedCapabilities?: ReadonlyArray<AdaptiveCapability> | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly allowToolSearch?: boolean | undefined;
  readonly allowDelegation?: boolean | undefined;
  readonly allowFileEdits?: boolean | undefined;
}

const REVIEWER_CONTRACT_ROLES: ReadonlySet<string> = new Set([
  "reviewer",
  "review",
  "security-reviewer",
  "test",
  "test-engineer",
]);

const PLANNER_CONTRACT_ROLES: ReadonlySet<string> = new Set([
  "planner",
  "inspector",
  "research",
  "researcher",
  "architect",
  "performance-specialist",
]);

const READ_ONLY_SPECIALIST_ROLES: ReadonlySet<string> = new Set([
  "research",
  "researcher",
  "architect",
  "performance-specialist",
]);

export function resolveEcAgentContractRole(
  delegatedRole?: string,
  isIndependentReviewer?: boolean,
): EcAgentContractRole {
  if (isIndependentReviewer === true) return "reviewer";
  const normalized = delegatedRole?.trim().toLowerCase();
  if (normalized === undefined || normalized.length === 0 || normalized === "orchestrator") {
    return "orchestrator";
  }
  if (REVIEWER_CONTRACT_ROLES.has(normalized)) return "reviewer";
  if (PLANNER_CONTRACT_ROLES.has(normalized)) return "planner";
  return "coder";
}

const COMMON_TOOL_CONTRACT_LINES = [
  "## Egress Code tool contract",
  "- Use only advertised and authorized tools; never widen access.",
  `- \`ec_ws_*\` (text-only): \`ec_ws_search\` (\`literal:true\`, \`files_only:true\`, \`limit<=50\`, \`cursor:string\`), \`ec_ws_read\` (\`reads<=${WORKSPACE_MAX_BATCH_READ_SLICES}\`, \`max_lines<=${WORKSPACE_MAX_READ_LINES}\`/${WORKSPACE_DEFAULT_READ_LINES} def/${WORKSPACE_MAX_BATCH_READ_LINES} batch, \`{path,symbol}\`, \`force:true\`), \`ec_ws_symbols\`, \`ec_ws_map\`; prefer larger coherent ranges or batched \`reads\`.`,
  "- No image/binary read or edit via `ec_ws_*`; if unsupported, fail fast (`status`, `operation`, `reason`, `needed`) not OCR, `findstr`, `Get-ChildItem`, dep walks, or raw shell.",
  "- Use harness tools, `ec_verify`, and scoped `verifyCmd` (`ec_verify_diff`) first, not `cmd.exe`/`powershell.exe`/`git ls-files`; keep strict file allowlists and stop on evidenced pass. Non-git/manifest-free dirs: direct native test/syntax cmds where authorized instead of `ec_diff`/`vp` `ec_verify`.",
] as const;

function renderOrchestratorRoleLine(capabilities: EcAgentContractCapabilities): string {
  const mode = capabilities.resolvedExecutionMode;
  const caps = capabilities.activatedCapabilities;
  const hasCap = (cap: AdaptiveCapability): boolean => caps === undefined || caps.includes(cap);
  const readOnly = capabilities.allowFileEdits === false || capabilities.interactionMode === "plan";
  const soloMode =
    capabilities.allowDelegation === false ||
    mode === "native" ||
    mode === "augmented" ||
    (mode === "hybrid" && !(caps?.includes("team") ?? false));
  const noToolSearch = capabilities.allowToolSearch === false;
  const eager = [
    "`ec_ws_search`",
    "`ec_ws_read`",
    ...(readOnly
      ? []
      : [
          "`ec_ws_replace` (empty `old` creates only w/ existing parent; no echo `ec_ws_read`/`ec_diff`; final scope `ec_diff(statOnly:true)`)",
        ]),
    "`ec_diff` (`paths`, `cursor:string`, `receiptId`)",
    "`ec_verify`",
    "`ec_verify_diff`",
    ...(hasCap("scratchpad") ? ["`ec_scratchpad`"] : []),
    ...(hasCap("checklist") ? ["`ec_checklist`"] : []),
    "`send_to_user`",
    ...(soloMode ? [] : ["`delegate_task`/`task_status`/`task_cancel`"]),
  ].join(", ");
  const toolSearch = noToolSearch
    ? "none"
    : "`ec_ws_map`, `ec_ws_symbols`, `ec_ws_recent`, `ec_build_hint`, `ec_lesson_*`, `ec_candidate_evidence`";
  const restricted = [
    ...(readOnly ? ["read-only (no edits)"] : ["Plan mode read-only"]),
    ...(soloMode ? ["solo mode: no delegation"] : ["delegate only when authorized"]),
    ...(noToolSearch ? ["no tool search"] : []),
  ].join("; ");
  return `- Orchestrator: eager ${eager}; tool_search: ${toolSearch}; restricted: ${restricted}.`;
}

function renderOrchestratorCoreToolsCheatSheet(capabilities: EcAgentContractCapabilities): string {
  const readOnly = capabilities.allowFileEdits === false || capabilities.interactionMode === "plan";
  const caps = capabilities.activatedCapabilities;
  const hasChecklist = caps === undefined || caps.includes("checklist");
  return [
    "### Core eccode tools",
    "- ec_ws_search: locate text/files",
    "- ec_ws_read: read files/symbols",
    ...(readOnly ? [] : ["- ec_ws_replace: edit/create file"]),
    "- ec_diff: inspect scoped diff",
    "- ec_verify: run tests/types/lint",
    "- ec_verify_diff: check changed",
    ...(hasChecklist ? ["- ec_checklist: track task items"] : []),
  ].join("\n");
}

export function renderEcAgentContract(
  role: EcAgentContractRole | string | undefined,
  capabilities: EcAgentContractCapabilities = {},
): string {
  const normalizedRaw = typeof role === "string" ? role.trim().toLowerCase() : undefined;
  const contractRole = resolveEcAgentContractRole(role, capabilities.isIndependentReviewer);
  const isInspector = capabilities.isInspector === true || normalizedRaw === "inspector";
  const isReadOnlySpecialist =
    !isInspector &&
    (capabilities.isReadOnlySpecialist === true ||
      (normalizedRaw !== undefined && READ_ONLY_SPECIALIST_ROLES.has(normalizedRaw)));
  const caps = capabilities.activatedCapabilities;
  const hasChecklist = caps === undefined || caps.includes("checklist");
  const hasScratchpad = caps === undefined || caps.includes("scratchpad");

  let roleLine: string;
  if (isInspector) {
    const readOnlyState = [
      ...(hasScratchpad ? ["`ec_scratchpad`"] : []),
      ...(hasChecklist ? ["`ec_checklist`"] : []),
    ].join("/");
    const readOnlyStatePart = readOnlyState.length > 0 ? `, ${readOnlyState} (\`read\`)` : "";
    roleLine = `- Inspector (read-only): eager \`ec_ws_map\`, \`ec_ws_search\`, \`ec_ws_symbols\`, \`ec_ws_read\`, \`ec_ws_recent\`, \`ec_lesson_read\`/\`search\`${readOnlyStatePart}; tool_search: none; restricted: leaf read-only (no tool search, delegation, edits, diff/verify, build hints, or writes).`;
  } else if (isReadOnlySpecialist && contractRole === "planner") {
    const readOnlyState = [
      ...(hasScratchpad ? ["`ec_scratchpad`"] : []),
      ...(hasChecklist ? ["`ec_checklist`"] : []),
    ].join("/");
    const readOnlyStatePart = readOnlyState.length > 0 ? `, ${readOnlyState} (\`read\`)` : "";
    roleLine = `- Read-only specialist: eager \`ec_ws_map\`, \`ec_ws_search\`, \`ec_ws_symbols\`, \`ec_ws_read\`, \`ec_ws_recent\`, \`ec_lesson_read\`/\`search\`${readOnlyStatePart}; tool_search: read-only tools only; restricted: no edits, delegation, builds, or writes.`;
  } else {
    switch (contractRole) {
      case "orchestrator":
        roleLine = renderOrchestratorRoleLine(capabilities);
        break;
      case "planner": {
        const plannerEager = [
          "`ec_ws_map`",
          "`ec_ws_search`",
          "`ec_ws_symbols`",
          "`ec_ws_read`",
          "`ec_lesson_read`/`search`",
          ...(hasScratchpad ? ["`ec_scratchpad` (`read`/`append`)"] : []),
          ...(hasChecklist ? ["`ec_checklist`"] : []),
          "`ec_build_hint` (`check`)",
          "`delegate_task` (local inspector only)",
          "`task_status`",
        ].join(", ");
        roleLine = `- Planner (read-only): eager ${plannerEager}; tool_search: \`ec_ws_recent\`, \`ec_diff\`, \`task_cancel\`; restricted: read-only (no edits, verify, lesson writes, builds, or worktree delegation).`;
        break;
      }
      case "coder": {
        const readOnly =
          capabilities.allowFileEdits === false || capabilities.interactionMode === "plan";
        const coderEager = [
          "`ec_ws_search`",
          "`ec_ws_symbols`",
          "`ec_ws_read`",
          ...(readOnly
            ? []
            : [
                "`ec_ws_replace` (multi-line, omit `<line>| `, empty `old` creates only with existing parent; no echo `ec_ws_read`/`ec_diff`; final scope `ec_diff(statOnly:true)`)",
              ]),
          "`ec_diff`",
          "`ec_verify`(`files`)",
          "`ec_verify_diff`(`paths`)",
          ...(hasScratchpad ? ["`ec_scratchpad` (`append`)"] : []),
          ...(hasChecklist ? ["`ec_checklist`"] : []),
          "`ec_lesson_read`/`search`/`add`",
        ].join(", ");
        const coderRestricted = readOnly
          ? "read-only (no edits); no unauthorized builds, delegation, or out-of-scope edits"
          : "no unauthorized builds, delegation, or out-of-scope edits";
        roleLine = `- Coder: eager ${coderEager}; tool_search: \`ec_build_hint\` (abs \`path\` + rel \`files\`), \`ec_ws_map\`, \`ec_ws_recent\`; restricted: ${coderRestricted}.`;
        break;
      }
      case "reviewer": {
        const reviewerEager = [
          "`ec_ws_search`",
          "`ec_ws_symbols`",
          "`ec_ws_read`",
          "`ec_diff` (`paths`, `cursor:string`, `receiptId`)",
          "`ec_verify`",
          "`ec_verify_diff`",
          ...(hasChecklist ? ["`ec_checklist` (`read`)"] : []),
          "`ec_lesson_read`/`search`",
          "`ec_build_hint` (`check`)",
          "`preview_status`/`preview_snapshot` (no `save`)",
        ].join(", ");
        roleLine = `- Reviewer (read-only): eager ${reviewerEager}; tool_search: \`ec_candidate_evidence\`, \`ec_ws_map\`, \`ec_ws_recent\`; restricted: read-only and zero-chat-context (no edits, team notes, thread search, delegation, lesson writes, or builds).`;
        break;
      }
    }
  }

  const sections = [...COMMON_TOOL_CONTRACT_LINES, roleLine];
  if (!isInspector && !isReadOnlySpecialist && contractRole === "orchestrator") {
    sections.push("", renderOrchestratorCoreToolsCheatSheet(capabilities));
  }
  return sections.join("\n");
}

export const EC_AGENT_TOOL_CONTRACTS: Readonly<Record<EcAgentContractRole, string>> = {
  orchestrator: renderEcAgentContract("orchestrator"),
  planner: renderEcAgentContract("planner"),
  coder: renderEcAgentContract("coder"),
  reviewer: renderEcAgentContract("reviewer"),
};

export function ecAgentToolContractSection(
  delegatedRole?: string,
  isIndependentReviewer?: boolean,
): string {
  const normalized = delegatedRole?.trim().toLowerCase();
  if (normalized === "inspector") {
    return renderEcAgentContract("inspector", { isInspector: true });
  }
  return EC_AGENT_TOOL_CONTRACTS[resolveEcAgentContractRole(delegatedRole, isIndependentReviewer)];
}

const utf8Encoder = new TextEncoder();

function utf8Length(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function sanitizeAttrValue(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").trim();
}

function escapeXmlAttr(value: string): string {
  return sanitizeAttrValue(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function normalizeSessionCheckoutBranch(raw: string | null | undefined): string {
  const trimmed = sanitizeAttrValue(raw ?? "");
  if (trimmed.length === 0) return "unknown";
  if (trimmed === "HEAD") return "detached";
  return trimmed;
}

export function normalizeSessionCheckoutHead(raw: string | null | undefined): string {
  const trimmed = sanitizeAttrValue(raw ?? "");
  if (trimmed.length === 0 || trimmed === "HEAD") return "unknown";
  return trimmed.slice(0, 40);
}

export interface SessionCheckoutLineInput {
  readonly cwd: string;
  readonly branch: string | null | undefined;
  readonly worktree?: string | null | undefined;
  readonly head?: string | null | undefined;
  readonly shell?: string | null | undefined;
  readonly interactionMode?: string | null | undefined;
  readonly runtimeMode?: string | null | undefined;
  readonly assignedFiles?: ReadonlyArray<string> | undefined;
  readonly maxBytes?: number | undefined;
}

export const SESSION_CHECKOUT_DEFAULT_MAX_BYTES = 768;

function formatBoundedScopeAttr(
  assignedFiles: ReadonlyArray<string> | undefined,
  maxScopeBytes = 240,
): string | undefined {
  if (assignedFiles === undefined || assignedFiles.length === 0 || maxScopeBytes <= 0) {
    return undefined;
  }
  const unique: Array<string> = [];
  const seen = new Set<string>();
  for (const entry of assignedFiles) {
    const cleaned = sanitizeAttrValue(entry);
    if (cleaned.length === 0 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    unique.push(cleaned);
  }
  if (unique.length === 0) return undefined;
  const selected: Array<string> = [];
  let omitted = 0;
  let usedBytes = 0;
  for (let i = 0; i < unique.length; i += 1) {
    const item = unique[i]!;
    if (selected.length >= 8) {
      omitted += unique.length - i;
      break;
    }
    const itemBytes = utf8Length(escapeXmlAttr(item));
    const sepBytes = selected.length > 0 ? 1 : 0;
    const remainingAfter = unique.length - (i + 1);
    const maxFutureOmitted = omitted + remainingAfter;
    const suffixReserve = maxFutureOmitted > 0 ? utf8Length(`,+${maxFutureOmitted}`) : 0;
    if (usedBytes + sepBytes + itemBytes + suffixReserve > maxScopeBytes) {
      omitted += 1;
      continue;
    }
    selected.push(item);
    usedBytes += sepBytes + itemBytes;
  }
  if (selected.length === 0) return undefined;
  if (omitted > 0) {
    const suffix = `+${omitted}`;
    const candidate = [...selected, suffix].join(",");
    if (utf8Length(escapeXmlAttr(candidate)) <= maxScopeBytes) {
      selected.push(suffix);
    }
  }
  return selected.join(",");
}

function buildCheckoutTag(attrs: ReadonlyArray<readonly [string, string]>): string {
  const rendered = attrs.map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`).join(" ");
  return `<session_checkout ${rendered} />`;
}

export function formatSessionCheckoutLine(input: SessionCheckoutLineInput): string {
  const hardMaxBytes =
    input.maxBytes === undefined
      ? SESSION_CHECKOUT_DEFAULT_MAX_BYTES
      : Math.max(0, Math.floor(input.maxBytes));
  if (hardMaxBytes <= 0) return "";

  const cwd = sanitizeAttrValue(input.cwd);
  const branch = normalizeSessionCheckoutBranch(input.branch);
  const worktree =
    input.worktree === undefined ? undefined : sanitizeAttrValue(input.worktree ?? "") || "none";
  const head = input.head === undefined ? undefined : normalizeSessionCheckoutHead(input.head);
  const shell =
    input.shell === undefined || input.shell === null
      ? undefined
      : sanitizeAttrValue(input.shell).slice(0, 64) || undefined;
  const interaction =
    input.interactionMode === undefined || input.interactionMode === null
      ? undefined
      : sanitizeAttrValue(input.interactionMode) || undefined;
  const runtime =
    input.runtimeMode === undefined || input.runtimeMode === null
      ? undefined
      : sanitizeAttrValue(input.runtimeMode) || undefined;

  const build = (options: {
    readonly scopeBytes?: number | undefined;
    readonly includeShell: boolean;
    readonly includeWorktree: boolean;
    readonly includeModes: boolean;
    readonly includeHead: boolean;
  }): string => {
    const attrs: Array<readonly [string, string]> = [["cwd", cwd]];
    if (options.includeWorktree && worktree !== undefined) {
      attrs.push(["worktree", worktree]);
    }
    attrs.push(["branch", branch]);
    if (options.includeHead && head !== undefined) {
      attrs.push(["head", head]);
    }
    if (options.includeShell && shell !== undefined) {
      attrs.push(["shell", shell]);
    }
    if (options.includeModes) {
      if (interaction !== undefined) attrs.push(["interaction", interaction]);
      if (runtime !== undefined) attrs.push(["runtime", runtime]);
    }
    if (options.scopeBytes !== undefined) {
      const scope = formatBoundedScopeAttr(input.assignedFiles, options.scopeBytes);
      if (scope !== undefined) attrs.push(["scope", scope]);
    }
    return buildCheckoutTag(attrs);
  };

  const full = build({
    scopeBytes: 240,
    includeShell: true,
    includeWorktree: true,
    includeModes: true,
    includeHead: true,
  });
  if (utf8Length(full) <= hardMaxBytes) {
    return full;
  }

  const fallbacks = [
    build({
      scopeBytes: 96,
      includeShell: true,
      includeWorktree: true,
      includeModes: true,
      includeHead: true,
    }),
    build({
      scopeBytes: undefined,
      includeShell: true,
      includeWorktree: true,
      includeModes: true,
      includeHead: true,
    }),
    build({
      scopeBytes: undefined,
      includeShell: true,
      includeWorktree: false,
      includeModes: true,
      includeHead: true,
    }),
    build({
      scopeBytes: undefined,
      includeShell: false,
      includeWorktree: false,
      includeModes: true,
      includeHead: true,
    }),
    build({
      scopeBytes: undefined,
      includeShell: false,
      includeWorktree: false,
      includeModes: false,
      includeHead: true,
    }),
    build({
      scopeBytes: undefined,
      includeShell: false,
      includeWorktree: false,
      includeModes: false,
      includeHead: false,
    }),
  ];
  for (const candidate of fallbacks) {
    if (utf8Length(candidate) <= hardMaxBytes) {
      return candidate;
    }
  }
  return "";
}

const SESSION_CHECKOUT_TAG_RE = /^<session_checkout\b[^>]*\/>/m;

export function hasSessionCheckoutTag(text: string): boolean {
  return SESSION_CHECKOUT_TAG_RE.test(text);
}
