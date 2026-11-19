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
  ["git@github.com:EgressCode/eccode.git", "EgressCode/eccode"],
  ["github.com:EgressCode/eccode.git", "EgressCode/eccode"],
  ["gitlab.com:EgressCode/platform/eccode", "EgressCode/platform/eccode"],
  ["https://github.com/EgressCode/eccode.git", "EgressCode/eccode"],
  ["https://github.com/EgressCode/eccode.git?view=compact", "EgressCode/eccode"],
  ["https://github.com/EgressCode/eccode.git#section", "EgressCode/eccode"],
  ["C:/repos/eccode", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
