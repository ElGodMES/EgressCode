import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ReviewVerifyDiffInput } from "./review.ts";

it("enforces the direct verification command boundary in ReviewVerifyDiffInput", () => {
  const decode = Schema.decodeUnknownSync(ReviewVerifyDiffInput);
  const input = { runId: "run-1", cwd: "/repo" };
  const atLimit = "v".repeat(5_999) + "!";
  expect(() => decode({ ...input, verifyCmd: atLimit + "!" })).toThrow();
  expect(() => decode({ ...input, verifyCmd: "   " })).toThrow();
  expect(decode(input)).not.toHaveProperty("verifyCmd");
  expect(decode({ ...input, verifyCmd: atLimit }).verifyCmd).toBe(atLimit);
});
