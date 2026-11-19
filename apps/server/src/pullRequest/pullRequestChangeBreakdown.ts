import type { PullRequestChangeBreakdown } from "@egresscode/contracts";
import { summarizeChangedFiles } from "@egresscode/shared/changedFileKind";
import type { ProviderFileStats } from "@egresscode/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
