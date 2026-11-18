import { assert, it } from "@effect/vitest";

import {
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it.each([
  ["git@github.com:T3Tools/eccode.git", "T3Tools/eccode"],
  ["github.com:T3Tools/eccode.git", "T3Tools/eccode"],
  ["gitlab.com:T3Tools/platform/eccode", "T3Tools/platform/eccode"],
  ["https://github.com/T3Tools/eccode.git", "T3Tools/eccode"],
  ["https://github.com/T3Tools/eccode.git?view=compact", "T3Tools/eccode"],
  ["https://github.com/T3Tools/eccode.git#section", "T3Tools/eccode"],
  ["C:/repos/eccode", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
