import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as SourceControlRateLimit from "@egresscode/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@egresscode/source-control-testing/TestSourceControlHost";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";

const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
  enabled: false,
  token: () => Effect.succeedNone,
  invalidate: () => Effect.void,
});

it.effect("keeps branch deletion on the credential that passed source repository permissions", () =>
  Effect.gen(function* () {
    let activeToken = "account-a";
    const requests: Array<{ operation: string; authorization: string | undefined }> = [];
    const credentials = Layer.succeed(
      GitHubCredentials.GitHubCredentials,
      GitHubCredentials.GitHubCredentials.of({
        get: (host) =>
          Effect.sync(() => ({
            host,
            token: Redacted.make(activeToken),
            source: "gh" as const,
            fingerprint: `${host}:${activeToken}`,
          })),
        saved: () => Effect.succeedNone,
        fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
        invalidate: () => Effect.void,
      }),
    );
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const operation = request.url.endsWith("/user")
            ? "user"
            : request.body._tag === "Uint8Array"
              ? new TextDecoder().decode(request.body.body)
              : "";
          requests.push({ operation, authorization: request.headers["authorization"] });
          let body;
          if (operation === "user") {
            body = { id: activeToken === "account-a" ? 101 : 202, login: activeToken };
          } else if (operation.includes("query PullRequestBranchToDelete")) {
            body = {
              data: {
                repository: {
                  pullRequest: {
                    state: "MERGED",
                    headRefName: "feature",
                    baseRefName: "main",
                    headRefOid: "abc123",
                    headRepository: { id: "FORK_REPO" },
                  },
                },
              },
            };
          } else if (operation.includes("query PullRequestSourceBranch")) {
            body = {
              data: {
                node: {
                  __typename: "Repository",
                  defaultBranchRef: { name: "main" },
                  ref: { target: { __typename: "Commit", oid: "abc123" } },
                },
              },
            };
          } else if (operation.includes("updateRefs(")) {
            body = { data: { updateRefs: { clientMutationId: null } } };
          } else {
            // The credential rotates the moment the permission read is answered.
            activeToken = "account-b";
            body = {
              data: {
                repository: {
                  mergeCommitAllowed: true,
                  squashMergeAllowed: true,
                  rebaseMergeAllowed: true,
                  autoMergeAllowed: true,
                  viewerPermission: "READ",
                  pullRequest: {
                    viewerCanUpdate: false,
                    viewerDidAuthor: false,
                    headRepository: { viewerPermission: "WRITE" },
                  },
                },
              },
            };
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    );
    const provider = yield* GitHubPullRequestProvider.make.pipe(
      Effect.provide(
        GitHubPullRequestApi.layer.pipe(
          Layer.provideMerge(GitHubAppAccess.layer),
          // GraphQL reads go over `http` too, through the same credential and quota as REST.
          Layer.provide(
            GitHubRest.layer.pipe(
              Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedOut)),
              Layer.provideMerge(GitHubQuota.layer),
              Layer.provideMerge(SourceControlRateLimit.layer),
            ),
          ),
          Layer.provide(TestSourceControlHost.layer()),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
    const reference = { cwd: "/a", repository: "acme/web", host: "github.com", number: 1 };
    assert.isDefined(provider.withVerifiedCredential);
    yield* provider.withVerifiedCredential!({ cwd: "/a", host: "github.com" }, () =>
      Effect.gen(function* () {
        const permissions = yield* provider.getViewerPermissions({
          ...reference,
          includeUpdateBranch: false,
        });
        assert.include(permissions.actions, "delete-branch");
        yield* provider.runAction({ ...reference, action: "delete-branch" });
      }),
    );

    assert.strictEqual(activeToken, "account-b");
    assert.strictEqual(
      requests.filter(({ operation }) => operation.includes("updateRefs(")).length,
      1,
    );
    assert.deepStrictEqual(
      requests.map(({ authorization }) => authorization),
      [
        "Bearer account-a",
        "Bearer account-a",
        "Bearer account-a",
        "Bearer account-a",
        "Bearer account-a",
      ],
    );
  }),
);

it.effect(
  "resolves viewer and routing identity per repository and keeps pinned credentials without installation probes",
  () =>
    Effect.gen(function* () {
      let installationReads = 0;
      const auths: Array<{ path: string; authorization: string | undefined }> = [];
      const rules = new Set(["org-b/ruled"]);
      const credentials = Layer.succeed(
        GitHubCredentials.GitHubCredentials,
        GitHubCredentials.GitHubCredentials.of({
          get: (host, repository) =>
            Effect.succeed(
              repository === "org-b/ruled"
                ? {
                    host,
                    token: Redacted.make("syn-bob"),
                    source: "gh" as const,
                    fingerprint: "fp:bob",
                    ruled: true,
                  }
                : {
                    host,
                    token: Redacted.make("syn-alice"),
                    source: "gh" as const,
                    fingerprint: "fp:alice",
                  },
            ),
          saved: () => Effect.succeedNone,
          hasRule: (_host, repository) =>
            Effect.succeed(repository != null && rules.has(repository)),
          fingerprint: (_host, token) => Effect.succeed(`fp:${token}`),
          invalidate: () => Effect.void,
        }),
      );
      const appSignedIn = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
        enabled: true,
        token: () => Effect.succeedSome("syn-app"),
        invalidate: () => Effect.void,
      });
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            auths.push({
              path: new URL(request.url).pathname,
              authorization: request.headers["authorization"],
            });
            if (request.url.includes("/user/installations")) {
              installationReads++;
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    installations: [
                      {
                        id: 1,
                        repository_selection: "all",
                        account: { login: "org-a" },
                      },
                    ],
                  }),
                  { headers: { "content-type": "application/json" } },
                ),
              );
            }
            const auth = request.headers["authorization"];
            const body =
              auth === "Bearer syn-bob"
                ? { id: 202, login: "bob" }
                : auth === "Bearer syn-alice"
                  ? { id: 101, login: "alice" }
                  : { id: 303, login: "app-bot" };
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(body), {
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        ),
      );
      const provider = yield* GitHubPullRequestProvider.make.pipe(
        Effect.provide(
          GitHubPullRequestApi.layer.pipe(
            Layer.provideMerge(GitHubAppAccess.layer),
            Layer.provide(
              GitHubRest.layer.pipe(
                Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedIn)),
                Layer.provideMerge(GitHubQuota.layer),
                Layer.provideMerge(SourceControlRateLimit.layer),
              ),
            ),
            Layer.provide(TestSourceControlHost.layer()),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );

      assert.strictEqual(
        yield* provider.getViewer({ cwd: "/a", host: "github.com", repository: "org-b/ruled" }),
        "bob",
      );
      assert.deepStrictEqual(
        yield* provider.getRoutingIdentity!({
          cwd: "/a",
          host: "github.com",
          repository: "org-x/private",
        }),
        { accountId: "101", viewer: "alice" },
      );
      assert.strictEqual(
        yield* provider.getViewer({ cwd: "/a", host: "github.com", repository: "org-x/private" }),
        "alice",
      );
      assert.strictEqual(
        yield* provider.getViewer({ cwd: "/a", host: "github.com", repository: "org-a/covered" }),
        "app-bot",
      );
      assert.strictEqual(installationReads, 1);

      const pinnedReads = yield* provider.withVerifiedCredential!(
        { cwd: "/a", host: "github.com", repository: "org-b/ruled" },
        () => provider.getViewer({ cwd: "/a", host: "github.com", repository: "org-x/private" }),
      );
      assert.strictEqual(pinnedReads, "bob");
      assert.strictEqual(installationReads, 1);
    }),
);

it.effect.each([
  { name: "absent", installationsStatus: 200, withHasRule: true },
  { name: "unknown", installationsStatus: 500, withHasRule: true },
  { name: "absent without hasRule", installationsStatus: 200, withHasRule: false },
])(
  "keeps unruled repo viewer, involvement filters, and search on the same credential when app coverage is $name",
  ({ installationsStatus, withHasRule }) =>
    Effect.gen(function* () {
      let installationReads = 0;
      let savedToken: string | undefined;
      const ghLookups: Array<string | undefined> = [];
      const graphqlCalls: Array<{
        authorization: string | undefined;
        query: string;
      }> = [];
      const credentials = Layer.succeed(
        GitHubCredentials.GitHubCredentials,
        GitHubCredentials.GitHubCredentials.of({
          get: (host, repository) =>
            Effect.sync(() => {
              if (savedToken !== undefined) {
                return {
                  host,
                  token: Redacted.make(savedToken),
                  source: "settings" as const,
                  fingerprint: `fp:${savedToken}`,
                };
              }
              ghLookups.push(repository ?? undefined);
              return {
                host,
                token: Redacted.make("syn-alice"),
                source: "gh" as const,
                fingerprint: "fp:alice",
                account: "alice",
              };
            }),
          saved: (host) =>
            savedToken === undefined
              ? Effect.succeedNone
              : Effect.succeedSome({
                  host,
                  token: Redacted.make(savedToken),
                  source: "settings" as const,
                  fingerprint: `fp:${savedToken}`,
                }),
          ...(withHasRule ? { hasRule: () => Effect.succeed(false) } : {}),
          fingerprint: (_host, token) => Effect.succeed(`fp:${token}`),
          invalidate: () => Effect.void,
        }),
      );
      const appSignedIn = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
        enabled: true,
        token: () => Effect.succeedSome("syn-app"),
        invalidate: () => Effect.void,
      });
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const auth = request.headers["authorization"];
            const url = new URL(request.url);
            if (url.pathname === "/user/installations") {
              installationReads++;
              if (installationsStatus !== 200) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ message: "error" }), {
                    status: installationsStatus,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    installations: [
                      {
                        id: 1,
                        repository_selection: "all",
                        account: { login: "org-a" },
                      },
                    ],
                  }),
                  { headers: { "content-type": "application/json" } },
                ),
              );
            }
            if (url.pathname === "/user") {
              const user =
                auth === "Bearer syn-alice"
                  ? { id: 101, login: "alice" }
                  : auth === "Bearer syn-saved"
                    ? { id: 404, login: "saved-user" }
                    : { id: 303, login: "app-bot" };
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(user), {
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            const payload =
              request.body._tag === "Uint8Array"
                ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                    query?: string;
                    variables?: { q?: string };
                  })
                : {};
            const operation = payload.query ?? "";
            const searchQuery = payload.variables?.q ?? "";
            if (operation.includes("PullRequestSearch")) {
              graphqlCalls.push({ authorization: auth, query: searchQuery });
              const repos = [...searchQuery.matchAll(/repo:([^\s]+)/g)].map((match) => match[1]!);
              const nodes = repos.map((repo, index) => ({
                number: index + 1,
                title: `PR ${index + 1}`,
                url: `https://github.com/${repo}/pull/${index + 1}`,
                author: {
                  __typename: "User",
                  login: "octocat",
                  avatarUrl: "https://avatars/octocat",
                  name: null,
                },
                headRefName: "feat/test",
                baseRefName: "main",
                state: "OPEN",
                isDraft: false,
                mergeable: "UNKNOWN",
                reviewDecision: null,
                latestReviews: { nodes: [] },
                createdAt: "2026-07-01T00:00:00Z",
                updatedAt: `2026-07-0${index + 2}T00:00:00Z`,
                mergedAt: null,
                repository: { nameWithOwner: repo },
                reviewRequests: { nodes: [] },
                labels: { nodes: [] },
                commits: { nodes: [] },
              }));
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
                  }),
                  { headers: { "content-type": "application/json" } },
                ),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ data: { repository: { pullRequest: null } } }), {
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        ),
      );
      const provider = yield* GitHubPullRequestProvider.make.pipe(
        Effect.provide(
          GitHubPullRequestApi.layer.pipe(
            Layer.provideMerge(GitHubAppAccess.layer),
            Layer.provideMerge(
              GitHubRest.layer.pipe(
                Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedIn)),
                Layer.provideMerge(GitHubQuota.layer),
                Layer.provideMerge(SourceControlRateLimit.layer),
              ),
            ),
            Layer.provide(TestSourceControlHost.layer()),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );

      const viewer = yield* provider.getViewer({
        cwd: "/a",
        host: "github.com",
        repository: "org-x/private",
      });
      assert.strictEqual(viewer, "alice");

      const singleList = yield* provider.listChangeRequests({
        cwd: "/a",
        host: "github.com",
        repository: "org-x/private",
        state: "open",
        involvement: "authored",
        viewer,
        limit: 20,
      });
      assert.strictEqual(graphqlCalls.at(-1)?.authorization, "Bearer syn-alice");
      assert.strictEqual(singleList.viewer, "alice");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "author:alice");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "repo:org-x/private");

      const singleBatch = yield* provider.listChangeRequestsAcross!({
        cwd: "/a",
        host: "github.com",
        repositories: ["org-x/private"],
        state: "open",
        involvement: "reviewing",
        viewer,
        limit: 20,
      });
      assert.strictEqual(graphqlCalls.at(-1)?.authorization, "Bearer syn-alice");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "review-requested:alice");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "repo:org-x/private");
      assert.deepStrictEqual(
        singleBatch.items.map((item) => [item.repository, item.viewer]),
        [["org-x/private", "alice"]],
      );

      const multiBatch = yield* provider.listChangeRequestsAcross!({
        cwd: "/a",
        host: "github.com",
        repositories: ["org-x/private", "org-y/other"],
        state: "open",
        involvement: "authored",
        viewer: "app-bot",
        limit: 20,
      });
      assert.strictEqual(graphqlCalls.at(-1)?.authorization, "Bearer syn-alice");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "author:alice");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "repo:org-x/private");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "repo:org-y/other");
      assert.deepStrictEqual(
        multiBatch.items.map((item) => [item.repository, item.viewer]),
        [
          ["org-y/other", "alice"],
          ["org-x/private", "alice"],
        ],
      );

      if (installationsStatus === 200) {
        const ghLookupsBeforeCovered = ghLookups.length;
        const coveredList = yield* provider.listChangeRequests({
          cwd: "/a",
          host: "github.com",
          repository: "org-a/covered",
          state: "open",
          involvement: "authored",
          viewer: "app-bot",
          limit: 20,
        });
        assert.isUndefined(coveredList.viewer);
        assert.strictEqual(graphqlCalls.at(-1)?.authorization, "Bearer syn-app");
        assert.include(graphqlCalls.at(-1)?.query ?? "", "author:app-bot");
        assert.include(graphqlCalls.at(-1)?.query ?? "", "repo:org-a/covered");
        assert.strictEqual(ghLookups.length, ghLookupsBeforeCovered);

        const mixedStart = graphqlCalls.length;
        const mixedBatch = yield* provider.listChangeRequestsAcross!({
          cwd: "/a",
          host: "github.com",
          repositories: ["org-a/covered", "org-x/private"],
          state: "open",
          involvement: "authored",
          viewer: "app-bot",
          limit: 20,
        });
        assert.deepStrictEqual(
          graphqlCalls.slice(mixedStart).map(({ authorization, query }) => ({
            authorization,
            author: query.match(/author:([^\s]+)/)?.[1],
            repos: [...query.matchAll(/repo:([^\s]+)/g)].map((match) => match[1]),
          })),
          [
            {
              authorization: "Bearer syn-app",
              author: "app-bot",
              repos: ["org-a/covered"],
            },
            {
              authorization: "Bearer syn-alice",
              author: "alice",
              repos: ["org-x/private"],
            },
          ],
        );
        assert.deepStrictEqual(
          mixedBatch.items.map((item) => [item.repository, item.viewer]),
          [
            ["org-a/covered", "app-bot"],
            ["org-x/private", "alice"],
          ],
        );
      }

      assert.strictEqual(installationReads, 1);

      savedToken = "syn-saved";
      const ghLookupsBeforeSaved = ghLookups.length;
      const savedList = yield* provider.listChangeRequests({
        cwd: "/a",
        host: "github.com",
        repository: "org-x/private",
        state: "open",
        involvement: "authored",
        viewer: "saved-user",
        limit: 20,
      });
      assert.isUndefined(savedList.viewer);
      assert.strictEqual(graphqlCalls.at(-1)?.authorization, "Bearer syn-saved");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "author:saved-user");
      assert.strictEqual(ghLookups.length, ghLookupsBeforeSaved);
      assert.strictEqual(installationReads, 1);

      savedToken = undefined;
      const pinnedList = yield* provider
        .listChangeRequests({
          cwd: "/a",
          host: "github.com",
          repository: "org-x/private",
          state: "open",
          involvement: "authored",
          viewer: "app-bot",
          limit: 20,
        })
        .pipe(
          Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
            host: "github.com",
            token: Redacted.make("syn-app"),
            credentialFingerprint: "fp:syn-app",
            source: "app",
          }),
        );
      assert.isUndefined(pinnedList.viewer);
      assert.strictEqual(graphqlCalls.at(-1)?.authorization, "Bearer syn-app");
      assert.include(graphqlCalls.at(-1)?.query ?? "", "author:app-bot");
      assert.strictEqual(ghLookups.length, ghLookupsBeforeSaved);
      assert.strictEqual(installationReads, 1);
    }),
);
