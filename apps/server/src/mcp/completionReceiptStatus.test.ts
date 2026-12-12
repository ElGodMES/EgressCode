import { describe, expect, it } from "@effect/vitest";
import type { CompletionReceiptCheck } from "@egresscode/contracts";

import { deriveCompletionReceiptStatus } from "./completionReceiptStatus.ts";

const run = (
  source: CompletionReceiptCheck["source"],
  exitCode: number,
  editEpoch: number,
  errorCount = exitCode === 0 ? 0 : 1,
) => ({
  check: { source, exitCode, errorCount, warningCount: 0 },
  editEpoch,
});

describe("deriveCompletionReceiptStatus", () => {
  it("passes when a shell-syntax red is rerun green from the same source after the final edit", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("verify_cmd", 2, 1), run("verify_cmd", 0, 1)],
        finalEditEpoch: 1,
      }),
    ).toBe("passed");
  });

  it("passes a TDD red test before the final edit followed by a green verify_cmd after it", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 2,
        recorded: [run("test", 1, 1), run("verify_cmd", 0, 2)],
        finalEditEpoch: 2,
      }),
    ).toBe("passed");
  });

  it("fails when the same source goes green then red after the final edit", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("test", 0, 1), run("test", 1, 1)],
        finalEditEpoch: 1,
      }),
    ).toBe("failed");
  });

  it("fails a red typecheck even when a different source is green in the final epoch", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("typecheck", 2, 1), run("test", 0, 1)],
        finalEditEpoch: 1,
      }),
    ).toBe("failed");
  });

  it("fails when the latest check exits 0 but reports an error", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("lint", 1, 1), run("lint", 0, 1, 1)],
        finalEditEpoch: 1,
      }),
    ).toBe("failed");
  });

  it("fails a non-completed task even when every check is green", () => {
    for (const terminalStatus of ["failed", "cancelled", "interrupted"]) {
      expect(
        deriveCompletionReceiptStatus({
          terminalStatus,
          fileCount: 1,
          recorded: [run("test", 0, 1)],
          finalEditEpoch: 1,
        }),
      ).toBe("failed");
    }
  });

  it("passes with no checks and no changed files, and is partial with changed files", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 0,
        recorded: [],
        finalEditEpoch: 0,
      }),
    ).toBe("passed");
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 2,
        recorded: [],
        finalEditEpoch: 3,
      }),
    ).toBe("partial");
  });

  it("retains pre-edit failures and leaves pre-edit greens partial without a final check", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("test", 0, 1), run("test", 1, 1)],
        finalEditEpoch: 2,
      }),
    ).toBe("failed");
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("test", 1, 1), run("test", 0, 1)],
        finalEditEpoch: 2,
      }),
    ).toBe("partial");
  });

  it("fails a red cargo check even when a test is green in the final epoch", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("cargo", 101, 1), run("test", 0, 1)],
        finalEditEpoch: 1,
      }),
    ).toBe("failed");
  });

  it("passes same-epoch red then green on a non-verify_cmd source regardless of command text", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("test", 1, 1), run("test", 0, 1)],
        finalEditEpoch: 1,
      }),
    ).toBe("passed");
    const retriedWithDifferentSyntax = [
      { ...run("test", 1, 1), command: "cd apps/server && vp test run" },
      { ...run("test", 0, 1), command: "cmd /c vp test run" },
    ];
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: retriedWithDifferentSyntax,
        finalEditEpoch: 1,
      }),
    ).toBe("passed");
  });

  it("fails a red check in the final epoch even when a later verify_cmd is green", () => {
    for (const source of ["typecheck", "lint", "cargo", "test"] as const) {
      expect(
        deriveCompletionReceiptStatus({
          terminalStatus: "completed",
          fileCount: 1,
          recorded: [run(source, 2, 1), run("verify_cmd", 0, 1)],
          finalEditEpoch: 1,
        }),
      ).toBe("failed");
    }
  });

  it("passes a pre-final-edit red check when a post-final-edit non-verify_cmd check is green", () => {
    expect(
      deriveCompletionReceiptStatus({
        terminalStatus: "completed",
        fileCount: 1,
        recorded: [run("typecheck", 2, 1), run("test", 0, 2)],
        finalEditEpoch: 2,
      }),
    ).toBe("passed");
  });
});
