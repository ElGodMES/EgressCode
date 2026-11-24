import type { UsageProviderKind } from "@egresscode/contracts";
import type { TranscriptUsageFormat } from "@egresscode/provider-core/server/usage";
import { piUsageFormat } from "@egresscode/provider-pi/server/usage";
import { grokUsageFormat } from "@egresscode/provider-grok/server/usage";
import { museUsageFormat } from "@egresscode/provider-muse/server/usage";

import { claudeUsageFormat } from "../provider/Drivers/claudeUsage.ts";
import { codexUsageFormat } from "../provider/Drivers/codexUsage.ts";

const makeEmptyUsageFormat = (): TranscriptUsageFormat<unknown> => ({
  selectFields: {},
  usageMarkers: ["usage"],
  parseLine: () => [],
  parseProjected: () => [],
});

export const TEST_FORMATS: Record<
  "claude" | "codex" | "grok" | "pi" | "muse" | "kiro" | "fx" | "acpRegistry",
  TranscriptUsageFormat<unknown>
> = {
  claude: claudeUsageFormat,
  codex: codexUsageFormat,
  grok: grokUsageFormat,
  pi: piUsageFormat,
  muse: museUsageFormat,
  kiro: makeEmptyUsageFormat(),
  fx: makeEmptyUsageFormat(),
  acpRegistry: makeEmptyUsageFormat(),
};

export const TEST_FORMAT_MAP = new Map<UsageProviderKind, TranscriptUsageFormat<unknown>>(
  Object.entries(TEST_FORMATS) as Array<[UsageProviderKind, TranscriptUsageFormat<unknown>]>,
);
