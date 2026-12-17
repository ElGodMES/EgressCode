import {
  WORKSPACE_DEFAULT_READ_LINES,
  WORKSPACE_MAX_BATCH_READ_LINES,
  WORKSPACE_MAX_BATCH_READ_SLICES,
  WORKSPACE_MAX_READ_LINES,
} from "@egresscode/contracts";

export type EcAgentContractRole = "orchestrator" | "planner" | "coder" | "reviewer";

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
  "- No image/binary via `ec_ws_*`; if unsupported, fail fast (`status`, `operation`, `reason`, `needed`) not OCR, `findstr`, `Get-ChildItem`, or dep walks.",
  "- Use harness tools, `ec_verify`, and scoped `verifyCmd` (`ec_verify_diff`) first, not `cmd.exe`/`powershell.exe`/`git ls-files`; keep strict file allowlists and stop on evidenced pass.",
] as const;

const ROLE_CONTRACT_LINE: Record<EcAgentContractRole, string> = {
  orchestrator:
    "- Orchestrator: advertised tools; `ec_diff` (`paths`, `cursor:string`, `receiptId`).",
  planner:
    "- Planner (read-only): survey via `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`; no edits/builds.",
  coder:
    "- Coder: edit via `ec_ws_replace` (multi-line, omit `<line>| `); check `ec_diff`/`ec_verify(files)`/`ec_verify_diff(paths)`; no builds without `ec_build_hint`.",
  reviewer:
    "- Reviewer (read-only): audit via `ec_diff` (`paths`, `cursor:string`, `receiptId`), `ec_ws_*`, `ec_verify`, `ec_verify_diff`; no edits/builds/team writes.",
};

export const EC_AGENT_TOOL_CONTRACTS: Readonly<Record<EcAgentContractRole, string>> = {
  orchestrator: [...COMMON_TOOL_CONTRACT_LINES, ROLE_CONTRACT_LINE.orchestrator].join("\n"),
  planner: [...COMMON_TOOL_CONTRACT_LINES, ROLE_CONTRACT_LINE.planner].join("\n"),
  coder: [...COMMON_TOOL_CONTRACT_LINES, ROLE_CONTRACT_LINE.coder].join("\n"),
  reviewer: [...COMMON_TOOL_CONTRACT_LINES, ROLE_CONTRACT_LINE.reviewer].join("\n"),
};

export function ecAgentToolContractSection(
  delegatedRole?: string,
  isIndependentReviewer?: boolean,
): string {
  return EC_AGENT_TOOL_CONTRACTS[resolveEcAgentContractRole(delegatedRole, isIndependentReviewer)];
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function normalizeSessionCheckoutBranch(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return "unknown";
  if (trimmed === "HEAD") return "detached";
  return trimmed;
}

export function formatSessionCheckoutLine(input: {
  readonly cwd: string;
  readonly branch: string | null | undefined;
}): string {
  const cwd = input.cwd.trim();
  const branch = normalizeSessionCheckoutBranch(input.branch);
  return `<session_checkout cwd="${escapeXmlAttr(cwd)}" branch="${escapeXmlAttr(branch)}" />`;
}

const SESSION_CHECKOUT_TAG_RE = /^<session_checkout\b[^>]*\/>/m;

export function hasSessionCheckoutTag(text: string): boolean {
  return SESSION_CHECKOUT_TAG_RE.test(text);
}
