import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ReviewVerifyDiffInput } from "./review.ts";

it("accepts single-line verifyCmd up to 2,000 characters and rejects 2,001 characters in ReviewVerifyDiffInput", () => {
  const decode = Schema.decodeUnknownSync(ReviewVerifyDiffInput);
  const atLimit = "v".repeat(2_000);
  expect(decode({ runId: "run-1", cwd: "/repo", verifyCmd: atLimit }).verifyCmd).toBe(atLimit);
  expect(() => decode({ runId: "run-1", cwd: "/repo", verifyCmd: "v".repeat(2_001) })).toThrow();
});
