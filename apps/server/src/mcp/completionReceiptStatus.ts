import type { CompletionReceiptCheck, CompletionReceiptSummary } from "@egresscode/contracts";

const isFailingCheck = (check: CompletionReceiptCheck): boolean =>
  check.exitCode !== 0 || check.errorCount > 0;

export function deriveCompletionReceiptStatus(input: {
  readonly terminalStatus: string;
  readonly fileCount: number;
  readonly recorded: ReadonlyArray<{
    readonly check: CompletionReceiptCheck;
    readonly editEpoch: number;
  }>;
  readonly finalEditEpoch: number;
}): CompletionReceiptSummary["status"] {
  if (input.terminalStatus !== "completed") return "failed";
  const postFinalEdit = input.recorded.filter((entry) => entry.editEpoch >= input.finalEditEpoch);
  // Fall back to earlier checks when nothing ran at finalEditEpoch so unverified
  // edits still surface pre-edit failures.
  const pool = postFinalEdit.length > 0 ? postFinalEdit : input.recorded;
  const decisiveBySource = new Map<CompletionReceiptCheck["source"], CompletionReceiptCheck>();
  for (const entry of pool) {
    decisiveBySource.set(entry.check.source, entry.check);
  }
  for (const check of decisiveBySource.values()) {
    if (isFailingCheck(check)) return "failed";
  }
  return decisiveBySource.size > 0 || input.fileCount === 0 ? "passed" : "partial";
}
