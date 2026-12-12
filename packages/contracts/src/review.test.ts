import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ReviewVerifyDiffInput, ReviewVerifyDiffResult } from "./review.ts";

const decodeVerifyDiffResult = Schema.decodeUnknownSync(ReviewVerifyDiffResult);

it("keeps integrated checkout evidence separate from candidate evidence", () => {
  const checkoutEvidence = {
    runId: "run-1",
    root: "/repo",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    digest: "c".repeat(64),
    recordedAt: "2026-12-11T00:00:00.000Z",
    outcome: "passed",
    freshness: "current",
  };
  const result = decodeVerifyDiffResult({
    runId: "run-1",
    cwd: checkoutEvidence.root,
    status: "passed",
    startedAt: checkoutEvidence.recordedAt,
    completedAt: checkoutEvidence.recordedAt,
    checks: [],
    diagnostics: [],
    truncated: false,
    checkoutEvidence,
  });
  expect(result).toHaveProperty("checkoutEvidence", checkoutEvidence);
  expect(result).not.toHaveProperty("candidateReceipt");
});

it("enforces the direct verification command boundary in ReviewVerifyDiffInput", () => {
  const decode = Schema.decodeUnknownSync(ReviewVerifyDiffInput);
  const input = { runId: "run-1", cwd: "/repo" };
  const atLimit = "v".repeat(5_999) + "!";
  expect(() => decode({ ...input, verifyCmd: atLimit + "!" })).toThrow();
  expect(() => decode({ ...input, verifyCmd: "   " })).toThrow();
  expect(decode(input)).not.toHaveProperty("verifyCmd");
  expect(decode({ ...input, verifyCmd: atLimit }).verifyCmd).toBe(atLimit);
});
