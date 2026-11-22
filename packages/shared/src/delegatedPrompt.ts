export const LEAF_INSPECTOR_PROMPT_MARKER = "[[egresscode:leaf-inspector:v1]]";

export const PLANNER_PROMPT_MARKER = "[[egresscode:planner:v1]]";

const DELEGATED_ROLE_PREFIX = /^Act as the (.+?) sub-agent for this task\.(?:\r?\n|$)/i;
const LEADING_DELEGATED_MARKER_PREFIX =
  /^(?:\s*Ultrathink:\r?\n)?\s*(?:\[\[egresscode:[^\][\r\n]+\]\]\s*)+/;

export function promptStart(message: string | null | undefined): string {
  return (
    message
      ?.trimStart()
      .replace(/^Ultrathink:\r?\n/, "")
      .trimStart() ?? ""
  );
}

function hasLeadingMarker(prompt: string, marker: string): boolean {
  const firstLine = prompt.split(/\r?\n/, 1)[0];
  return firstLine === marker;
}

export function isLeafInspectorPrompt(prompt: string): boolean {
  return hasLeadingMarker(promptStart(prompt), LEAF_INSPECTOR_PROMPT_MARKER);
}

export function isPlannerPrompt(prompt: string): boolean {
  return hasLeadingMarker(promptStart(prompt), PLANNER_PROMPT_MARKER);
}

export function delegatedRoleFromPrompt(message: string | null | undefined): string | undefined {
  const prompt = promptStart(message);
  return hasLeadingMarker(prompt, LEAF_INSPECTOR_PROMPT_MARKER)
    ? "inspector"
    : hasLeadingMarker(prompt, PLANNER_PROMPT_MARKER)
      ? "planner"
      : DELEGATED_ROLE_PREFIX.exec(prompt)?.[1]?.toLowerCase();
}

export function normalizeDelegatedRole(role: string | undefined): string | undefined {
  switch (role) {
    case "implementation":
      return "coder";
    case "design":
      return "designer";
    case "review":
      return "reviewer";
    case "inspector leaf":
      return "inspector";
    default: {
      const trimmed = role?.trim();
      return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
    }
  }
}

export function stripDelegatedPromptMarker(value: string): string {
  return LEADING_DELEGATED_MARKER_PREFIX.test(value)
    ? value.replace(LEADING_DELEGATED_MARKER_PREFIX, "")
    : value;
}
