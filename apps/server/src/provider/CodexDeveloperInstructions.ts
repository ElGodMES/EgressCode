import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@egresscode/provider-core/server/runtimeInstructions";

import {
  type AdaptiveInstructionOptions,
  EC_CODE_BROWSER_TOOL_INSTRUCTIONS,
  EC_CODE_DEVICE_TOOL_INSTRUCTIONS,
  EC_CODE_ORCHESTRATION_SECTIONS,
  EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER,
  ecCodeOrchestrationSections,
  ecOrchestrationSystemPrompt,
} from "@egresscode/provider-core/server/orchestrationInstructions";

export type { AdaptiveInstructionOptions };

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface EcCodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
}

export interface CodexAdaptiveInstructionOptions extends AdaptiveInstructionOptions {
  readonly delegatedRole?: string | undefined;
}

const normalizeAvailability = (
  availability: boolean | EcCodeToolAvailability,
): EcCodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (availability: boolean | EcCodeToolAvailability): string => {
  const tools = normalizeAvailability(availability);
  return [
    tools.browser ? EC_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? EC_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");
};

const hasCodexAdaptiveOptions = (
  adaptive: CodexAdaptiveInstructionOptions | undefined,
): adaptive is CodexAdaptiveInstructionOptions =>
  adaptive !== undefined &&
  (adaptive.resolvedExecutionMode !== undefined ||
    adaptive.activatedCapabilities !== undefined ||
    adaptive.recommendedRoles !== undefined ||
    adaptive.isIndependentReviewer === true ||
    adaptive.delegatedRole !== undefined);

const isLeanNativeAdaptive = (adaptive: AdaptiveInstructionOptions | undefined): boolean =>
  adaptive?.resolvedExecutionMode === "native" &&
  (adaptive.activatedCapabilities === undefined || adaptive.activatedCapabilities.length === 0);

function splitSectionForCodexCap(
  section: string,
  maxBytes = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
): ReadonlyArray<string> {
  if (Buffer.byteLength(section, "utf8") <= maxBytes) {
    return [section];
  }
  const chunks: Array<string> = [];
  let current = "";
  for (const line of section.split("\n")) {
    const candidate = current === "" ? line : `${current}\n${line}`;
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      current = candidate;
      continue;
    }
    if (current !== "") {
      chunks.push(current);
      current = "";
    }
    if (Buffer.byteLength(line, "utf8") <= maxBytes) {
      current = line;
      continue;
    }
    // Hard split single overlong line on UTF-8 character boundaries.
    let slice = "";
    for (const char of line) {
      if (Buffer.byteLength(`${slice}${char}`, "utf8") > maxBytes) {
        if (slice !== "") chunks.push(slice);
        slice = char;
      } else {
        slice += char;
      }
    }
    current = slice;
  }
  if (current !== "") {
    chunks.push(current);
  }
  return chunks;
}

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

export function buildCodexDeveloperInstructionsPrompt(input: {
  readonly hasEcMcp: boolean;
  readonly hasDeviceTools?: boolean;
  readonly rosterResolved?: boolean;
  readonly adaptive?: AdaptiveInstructionOptions;
}): string | undefined {
  return ecOrchestrationSystemPrompt(
    input.hasEcMcp,
    input.hasDeviceTools === true,
    input.rosterResolved === true,
    input.adaptive,
  );
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | EcCodeToolAvailability = true,
  rosterResolved = false,
  adaptive?: CodexAdaptiveInstructionOptions,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const useAdaptive = hasCodexAdaptiveOptions(adaptive);
  const leanNative = useAdaptive && isLeanNativeAdaptive(adaptive);
  const tools = leanNative ? "" : toolInstructions(toolsAvailable);
  const rawSections = useAdaptive
    ? ecCodeOrchestrationSections(rosterResolved, adaptive.delegatedRole, adaptive)
    : rosterResolved
      ? EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER
      : EC_CODE_ORCHESTRATION_SECTIONS;
  const orchestrationSections = rawSections.flatMap((section) => splitSectionForCodexCap(section));
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      orchestrationSections.map((section, index) => [
        `ec_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    ec_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { ec_code_tools: { kind: "application", value: tools } } : {}),
  };
}
