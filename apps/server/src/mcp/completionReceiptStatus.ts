import type { CompletionReceiptCheck, CompletionReceiptSummary } from "@egresscode/contracts";

const isFailingCheck = (check: CompletionReceiptCheck): boolean =>
  check.exitCode !== 0 || check.errorCount > 0;

/**
 * A red check needs a later matching check after an edit, the same command, or a
 * comprehensive verify at the final edit epoch. Same-epoch unrelated checks do not
 * supersede each other.
 */
export function deriveCompletionReceiptStatus(input: {
  readonly terminalStatus: string;
  readonly fileCount: number;
  readonly recorded: ReadonlyArray<{
    readonly check: CompletionReceiptCheck;
    readonly editEpoch: number;
    readonly command?: string | undefined;
  }>;
  readonly finalEditEpoch: number;
}): CompletionReceiptSummary["status"] {
  if (input.terminalStatus !== "completed") return "failed";
  for (const [index, entry] of input.recorded.entries()) {
    if (!isFailingCheck(entry.check)) continue;
    const superseded = input.recorded.slice(index + 1).some((later) => {
      if (isFailingCheck(later.check)) return false;
      if (later.check.source === "verify_cmd" && later.editEpoch >= input.finalEditEpoch) {
        return true;
      }
      if (later.check.source !== entry.check.source) return false;
      if (later.editEpoch > entry.editEpoch) return true;
      return later.command === entry.command;
    });
    if (!superseded) return "failed";
  }
  return input.recorded.length > 0 || input.fileCount === 0 ? "passed" : "partial";
}
