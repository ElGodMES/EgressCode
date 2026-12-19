import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SourceControlRateLimit from "@egresscode/source-control-core/server/SourceControlRateLimit";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";

describe("GitHubRequestPolicy credential routing", () => {
  const makeLayer = (input: {
    readonly saved?: string;
    readonly app?: string;
    readonly rules?: Readonly<Record<string, { readonly token: string; readonly ruled?: boolean }>>;
    readonly defaultToken?: string;
  }) => {
    const ghCalls: Array<string | undefined> = [];
    const layer = GitHubRequestPolicy.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(GitHubCredentials.GitHubCredentials)({
            saved: (host) =>
              input.saved === undefined
                ? Effect.succeedNone
                : Effect.succeedSome({
                    host,
                    token: Redacted.make(input.saved),
                    fingerprint: `fp:${input.saved}`,
                    source: "settings" as const,
                  }),
            hasRule: (_host, repository) =>
              Effect.succeed(repository != null && repository in (input.rules ?? {})),
            get: (host, repository) =>
              Effect.sync(() => {
                ghCalls.push(repository ?? undefined);
                const rule = repository == null ? undefined : input.rules?.[repository];
                const token = rule?.token ?? input.defaultToken ?? "syn-default";
                return {
                  host,
                  token: Redacted.make(token),
                  fingerprint: `fp:${token}`,
                  source: "gh" as const,
                  ...(rule?.ruled === true ? { ruled: true } : {}),
                };
              }),
            fingerprint: (host, token) => Effect.succeed(`fp:${host}:${token}`),
            invalidate: () => Effect.void,
          }),
          Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
            enabled: input.app !== undefined,
            token: () =>
              input.app === undefined ? Effect.succeedNone : Effect.succeedSome(input.app),
            invalidate: () => Effect.void,
          }),
          GitHubQuota.layer,
          SourceControlRateLimit.layer,
        ),
      ),
    );
    return { layer, ghCalls };
  };

  it.effect("orders saved token above rules, rules above app, and unruled repos to app", () =>
    Effect.gen(function* () {
      const savedEnv = makeLayer({
        saved: "syn-saved",
        app: "syn-app",
        rules: { "org-b/repo-b": { token: "syn-bob", ruled: true } },
      });
      const savedCred = yield* GitHubRequestPolicy.GitHubRequestPolicy.pipe(
        Effect.flatMap((policy) => policy.credential("github.com", { repository: "org-b/repo-b" })),
        Effect.provide(savedEnv.layer),
      );
      expect(savedCred.fingerprint).toBe("fp:syn-saved");
      expect(savedEnv.ghCalls).toEqual([]);

      const appAndRule = makeLayer({
        app: "syn-app",
        rules: {
          "org-b/repo-b": { token: "syn-bob", ruled: true },
          "org-stale/repo": { token: "syn-default", ruled: false },
        },
      });
      const resolved = yield* GitHubRequestPolicy.GitHubRequestPolicy.pipe(
        Effect.flatMap((policy) =>
          Effect.all([
            policy.credential("github.com", { repository: "org-a/repo-a" }),
            policy.credential("github.com", { repository: "org-b/repo-b" }),
            policy.credential("github.com", { repository: "org-stale/repo" }),
            policy.appCredential("github.com"),
          ]),
        ),
        Effect.provide(appAndRule.layer),
      );
      expect(resolved[0].source).toBe("app");
      expect(resolved[1].fingerprint).toBe("fp:syn-bob");
      expect(resolved[2].source).toBe("app");
      expect(Option.isSome(resolved[3])).toBe(true);
      expect(appAndRule.ghCalls).toEqual(["org-b/repo-b", "org-stale/repo"]);
    }),
  );

  it.effect("uses GitHubRepositoryScope to isolate request auth and rate-limit scopes", () => {
    const auths: Array<string | undefined> = [];
    const env = makeLayer({
      rules: {
        "org-a/repo-a": { token: "syn-alice", ruled: true },
        "org-b/repo-b": { token: "syn-bob", ruled: true },
      },
    });
    return GitHubRequestPolicy.GitHubRequestPolicy.pipe(
      Effect.flatMap((policy) => {
        const call = (repository: string) =>
          policy
            .request(
              {
                host: "github.com",
                operation: "op",
                resource: "core",
                allowReserve: true,
              },
              (headers) =>
                Effect.sync(() => {
                  auths.push(headers.authorization);
                  return { _tag: "Ok" as const, value: "ok", status: 200, headers: {} };
                }),
            )
            .pipe(
              Effect.provideService(GitHubRequestPolicy.GitHubRepositoryScope, {
                host: "github.com",
                repository,
              }),
            );
        return Effect.all([call("org-a/repo-a"), call("org-b/repo-b")]);
      }),
      Effect.provide(env.layer),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(auths).toEqual(["Bearer syn-alice", "Bearer syn-bob"]);
        }),
      ),
    );
  });
});
