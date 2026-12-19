import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { applyServerSettingsPatch } from "@egresscode/shared/serverSettings";
import * as TestSourceControlHost from "@egresscode/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { ChildProcessSpawner } from "effect/process";

import * as GitHubAgentEnvironment from "./gitHubAgentEnvironment.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";

const forCheckout = (input: {
  readonly remote: string;
  readonly hosts: Record<
    string,
    {
      readonly account?: string;
      readonly owners?: Record<string, string>;
      readonly repositories?: Record<string, string>;
    }
  >;
  readonly credential: Omit<GitHubCredentials.GitHubCredential, "host" | "fingerprint">;
}) =>
  Effect.gen(function* () {
    const make = yield* GitHubAgentEnvironment.make;
    const environment = yield* make("/repo");
    return Object.fromEntries(
      Object.entries(environment).map(([name, value]) => [name, Redacted.value(value)]),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                hosts: Object.fromEntries(
                  Object.entries(input.hosts).map(([host, choice]) => [
                    host,
                    { enabled: true, ...choice },
                  ]),
                ),
              },
            },
          }),
          process: {
            run: (run) =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: run.args[0] === "remote" ? `origin\t${input.remote} (fetch)\n` : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
        }),
        Layer.succeed(
          GitHubCredentials.GitHubCredentials,
          GitHubCredentials.GitHubCredentials.of({
            get: (host) => Effect.succeed({ host, fingerprint: "fp", ...input.credential }),
            saved: () => Effect.succeedNone,
            fingerprint: () => Effect.succeed("fp"),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {}),
  );

describe("GitHubAgentEnvironment", () => {
  it.effect("hands an agent the login Settings chose for the checkout's repository", () =>
    Effect.gen(function* () {
      const work = { token: Redacted.make("work-token"), source: "gh" as const, account: "work" };
      const docs = { token: Redacted.make("docs-token"), source: "gh" as const, account: "docs" };
      const owners = { "github.com": { owners: { acme: "work" } } };
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: work,
        }),
      ).toEqual({ GH_TOKEN: "work-token" });
      // GHE.com data residency hosts accept GH_TOKEN like github.com.
      expect(
        yield* forCheckout({
          remote: "https://acme.ghe.com/acme/web.git",
          hosts: { "acme.ghe.com": { owners: { acme: "work" } } },
          credential: work,
        }),
      ).toEqual({ GH_TOKEN: "work-token" });
      // A repository override selects its login over the owner rule.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/handbook.git",
          hosts: {
            "github.com": {
              owners: { acme: "work" },
              repositories: { "acme/handbook": "docs" },
            },
          },
          credential: docs,
        }),
      ).toEqual({ GH_TOKEN: "docs-token" });
      // Nothing chosen leaves the agent's own gh login alone.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: {},
          credential: work,
        }),
      ).toEqual({});
      // A chosen login gh no longer holds fell back to the active one, which gh uses anyway.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { ...work, account: "personal" },
        }),
      ).toEqual({});
      // Saved and environment tokens outrank the choice and are never handed to an agent.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { token: Redacted.make("saved"), source: "settings" },
        }),
      ).toEqual({});
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { token: Redacted.make("env-token"), source: "env" },
        }),
      ).toEqual({});
      // Enterprise Server keeps gh's own per-host login.
      expect(
        yield* forCheckout({
          remote: "https://ghe.example.test/acme/web.git",
          hosts: { "ghe.example.test": { owners: { acme: "work" } } },
          credential: work,
        }),
      ).toEqual({});
    }),
  );
});
