import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import {
  SettingsSecretUnresolvedError,
  SourceControlProviderKind,
  type PullRequestReaction,
} from "@egresscode/contracts";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as SourceControlRateLimit from "@egresscode/source-control-core/server/SourceControlRateLimit";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import type {
  GitHubPullRequestCore,
  GitHubPullRequestSearchItem,
} from "./gitHubPullRequestJson.ts";
import { gitHubViewerPermissions, loginAvatarUrl, make } from "./GitHubPullRequestProvider.ts";
import type { GitHubReviewThreadComments } from "./gitHubPullRequestJson.ts";

const coreFields = {
  maintainerCanModify: true,
  canEditMaintainerEdits: false,
  reviewRequestTeams: [],
  checksTruncated: false,
  comparison: { behindBy: 0, viewerCanUpdate: true },
  viewerAccess: {
    canWrite: true,
    canTriage: true,
    canUpdate: true,
    didAuthor: false,
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    autoMergeAllowed: true,
  },
};

it.effect("maps credential verification failures without relabeling operation failures", () =>
  Effect.gen(function* () {
    let verificationFails = true;
    let operations = 0;
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          withVerifiedCredential: (_input, use) =>
            verificationFails
              ? Effect.fail(
                  new GitHubPullRequestApi.GitHubViewerLoginUnavailableError({
                    cwd: "/w",
                  }),
                )
              : use({ accountId: "123", viewer: "viewer", credentialFingerprint: "fingerprint" }),
        }),
      ),
    );
    const verify = provider.withVerifiedCredential;
    if (verify === undefined)
      return yield* Effect.die("credential verification was not implemented");
    const input = { cwd: "/w", host: "github.com" };
    const operation = () =>
      Effect.sync(() => {
        operations++;
      }).pipe(Effect.andThen(Effect.fail("operation-failed")));
    expect(yield* verify(input, operation).pipe(Effect.flip)).toMatchObject({
      _tag: "PullRequestProviderError",
      operation: "routeIdentity",
    });
    expect(operations).toBe(0);
    verificationFails = false;
    expect(yield* verify(input, operation).pipe(Effect.flip)).toBe("operation-failed");
    expect(operations).toBe(1);
  }),
);

it.effect.each([
  { status: 403, githubErrorTypes: [], reason: "forbidden" },
  { status: 503, githubErrorTypes: [], reason: "failed" },
  { status: 200, githubErrorTypes: ["FORBIDDEN"], reason: "forbidden" },
  { status: 200, githubErrorTypes: ["INTERNAL"], reason: "failed" },
  { status: 200, githubErrorTypes: ["FORBIDDEN", "NOT_FOUND"], reason: "forbidden" },
  { status: 200, githubErrorTypes: ["FORBIDDEN", "INTERNAL"], reason: "failed" },
  { status: 200, githubErrorTypes: ["FORBIDDEN", null], reason: "failed" },
])("classifies GitHub response $status as $reason", ({ status, githubErrorTypes, reason }) =>
  Effect.gen(function* () {
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host: "github.com",
                operation: "detail",
                status,
                githubErrorTypes,
              }),
            ),
        }),
      ),
    );
    const error = yield* provider
      .getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      })
      .pipe(Effect.flip);
    expect(error.reason).toBe(reason);
  }),
);

it.effect("advertises standalone branch deletion for source repository writers", () =>
  Effect.gen(function* () {
    let action: string | undefined;
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          runPullRequestAction: (input) =>
            Effect.sync(() => {
              action = input.action;
            }),
        }),
      ),
    );
    expect(provider.capabilities.deleteBranch).toBe(true);
    expect(provider.capabilities.actions).toContain("delete-branch");
    yield* provider.runAction({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
      action: "delete-branch",
    });
    expect(action).toBe("delete-branch");
    const access = {
      canWrite: false,
      canTriage: false,
      canUpdate: false,
      didAuthor: false,
      canDeleteBranch: true,
      autoMergeAllowed: true,
    };
    expect(gitHubViewerPermissions(access).actions).toContain("delete-branch");
    expect(
      gitHubViewerPermissions({
        ...access,
        canWrite: true,
        didAuthor: true,
        canDeleteBranch: false,
      }).actions,
    ).not.toContain("delete-branch");
  }),
);

describe("gitHubViewerPermissions", () => {
  it("offers everything to a viewer who can write to the repository", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: true,
        canDeleteBranch: true,
        canTriage: true,
        canUpdate: true,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [
        "delete-branch",
        "merge",
        "enable-auto-merge",
        "disable-auto-merge",
        "revert",
        "approve-workflows",
        "ready",
        "draft",
        "close",
        "reopen",
      ],
      comment: true,
      resolve: true,
      stackRebase: true,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: true,
      labels: true,
    });
  });

  it("leaves a passer-by on a repository they can only read nothing but the review", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: false,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [],
      comment: true,
      resolve: false,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: false,
      labels: false,
    });
  });

  it("lets a triager label without letting them merge or ask for a review", () => {
    const permissions = gitHubViewerPermissions({
      canWrite: false,
      canTriage: true,
      canUpdate: false,
      didAuthor: false,
      autoMergeAllowed: true,
    });
    expect(permissions.labels).toBe(true);
    expect(permissions.requestReviewers).toBe(false);
    expect(permissions.actions).toEqual([]);
  });

  it("keeps an author's own pull request theirs to close, with read access and no more", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: true,
        didAuthor: true,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: ["ready", "draft", "close", "reopen"],
      comment: true,
      resolve: true,
      verdicts: ["comment"],
      requestReviewers: false,
      labels: false,
    });
  });

  it.effect("uses the permissions carried by the core read without a second request", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(detail.viewerPermissions).toEqual({
        maintainerEdits: false,
        actions: ["ready", "draft", "close", "reopen"],
        comment: true,
        resolve: false,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: false,
        labels: false,
      });
      expect(detail.workflowApprovalsRequired).toBeUndefined();
      expect(detail.checks).toContainEqual({
        name: "Workflow approval status",
        status: "action-required",
        description: "GitHub could not determine whether workflows are awaiting approval.",
        url: null,
        placeholder: true,
      });
      for (const fingerprint of ["broad", "restricted", "broad"]) {
        const scoped = yield* provider
          .getChangeRequest({
            cwd: "/w",
            repository: "acme/web",
            host: "github.com",
            number: 7,
          })
          .pipe(
            Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
              host: "github.com",
              token: Redacted.make("credential"),
              credentialFingerprint: fingerprint,
            }),
          );
        expect(scoped.mergeCapabilities.squash).toBe(fingerprint !== "restricted");
      }
    }).pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...coreFields,
              comparison: null,
              viewerAccess: { ...coreFields.viewerAccess, canWrite: false, canTriage: false },
              number: 7,
              title: "Pull request 7",
              url: "https://github.com/acme/web/pull/7",
              author: null,
              isCrossRepository: true,
              headRepositoryOwner: null,
              headBranch: "feat/page",
              baseBranch: "main",
              state: "open" as const,
              isDraft: false,
              mergeability: "mergeable" as const,
              reviewDecision: null,
              additions: 1,
              deletions: 1,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-02T00:00:00Z",
              reviewRequestLogins: [],
              hasTeamReviewRequest: false,
              checksState: null,
              labels: [],
              body: "",
              changedFiles: 1,
              mergedAt: null,
              closedAt: null,
              checks: [],
              comments: [],
              commits: [],
            }).pipe(
              Effect.flatMap((detail) =>
                GitHubRequestPolicy.PinnedGitHubCredential.pipe(
                  Effect.map((credential) => ({
                    ...detail,
                    viewerAccess: {
                      ...detail.viewerAccess,
                      mergeCapabilities: {
                        ...detail.viewerAccess.mergeCapabilities,
                        squash: credential?.credentialFingerprint !== "restricted",
                      },
                    },
                  })),
                ),
              ),
            ),
        }),
      ),
    ),
  );

  it.effect("keeps fork workflows awaiting approval out of the passing state", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      const readChecks = provider.getChangeRequestChecks;
      if (readChecks === undefined) return yield* Effect.die("checks read missing");
      expect(
        yield* readChecks({ cwd: "/w", repository: "acme/web", host: "github.com", number: 7 }),
      ).toEqual({ state: detail.state, checks: detail.checks });
      expect(detail.workflowApprovalsRequired).toBe(1);
      expect(detail.checks).toEqual([
        {
          name: "manual gate",
          status: "action-required",
          description: null,
          url: "https://example.com/manual-gate",
        },
        {
          name: "build",
          status: "success",
          description: null,
          url: null,
        },
        {
          name: "contributor tests",
          status: "action-required",
          description: "A maintainer must approve this workflow before it can run.",
          url: "https://github.com/acme/web/actions/runs/123",
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...coreFields,
              number: 7,
              title: "Pull request 7",
              url: "https://github.com/acme/web/pull/7",
              author: null,
              isCrossRepository: true,
              headRepositoryOwner: "octocat",
              headSha: "abc123",
              headBranch: "feat/page",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              mergeability: "mergeable",
              reviewDecision: null,
              additions: 1,
              deletions: 1,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-02T00:00:00Z",
              reviewRequestLogins: [],
              hasTeamReviewRequest: false,
              checksState: "passing",
              labels: [],
              body: "",
              changedFiles: 1,
              mergedAt: null,
              closedAt: null,
              checks: [
                {
                  name: "manual gate",
                  status: "action-required",
                  description: null,
                  url: "https://example.com/manual-gate",
                },
                { name: "build", status: "success", description: null, url: null },
              ],
              comments: [],
              commits: [],
            }),
          listUnfinishedWorkflowRuns: () => Effect.succeed([]),
          listWorkflowRunsRequiringApproval: () =>
            Effect.succeed([
              {
                id: 123,
                name: "contributor tests",
                url: "https://github.com/acme/web/actions/runs/123",
              },
            ]),
          getViewerAccess: () =>
            Effect.succeed({
              canWrite: true,
              canTriage: true,
              canUpdate: true,
              didAuthor: false,
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              autoMergeAllowed: true,
            }),
        }),
      ),
    ),
  );
});

const openDetail = {
  ...coreFields,
  number: 7,
  title: "Pull request 7",
  url: "https://github.com/acme/web/pull/7",
  author: null,
  isCrossRepository: true,
  headRepositoryOwner: "acme",
  headSha: "abc123",
  headBranch: "feat/page",
  baseBranch: "main",
  state: "open" as const,
  isDraft: false,
  mergeability: "mergeable" as const,
  reviewDecision: null,
  additions: 1,
  deletions: 1,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  reviewRequestLogins: [],
  hasTeamReviewRequest: false,
  checksState: null,
  labels: [],
  body: "",
  changedFiles: 1,
  mergedAt: null,
  closedAt: null,
  checks: [],
  comments: [],
  commits: [],
};

const sameRepositoryChecks = [
  { name: "CodeRabbit", status: "skipped" as const, description: null, url: null },
  {
    name: "lint",
    status: "pending" as const,
    description: null,
    url: "https://github.com/acme/web/actions/runs/201/job/1",
  },
];

it.effect("adds unstarted same-repository workflow runs as pending, not as approvals", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const detail = yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });

    expect(detail.workflowApprovalsRequired).toBe(0);
    expect(detail.checks).toEqual([
      ...sameRepositoryChecks,
      {
        name: "CI",
        status: "pending",
        description: "This workflow run has not finished.",
        url: "https://github.com/acme/web/actions/runs/202",
      },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
        revalidateChecks: (_input, read) => read,
        getPullRequestDetail: () =>
          Effect.succeed({ ...openDetail, isCrossRepository: false, checks: sameRepositoryChecks }),
        // Run 201 is represented by its running job; run 202 is queued before any job exists.
        listUnfinishedWorkflowRuns: () =>
          Effect.succeed([
            { id: 201, name: "Lint", url: "https://github.com/acme/web/actions/runs/201" },
            { id: 202, name: "CI", url: "https://github.com/acme/web/actions/runs/202" },
          ]),
        listWorkflowRunsRequiringApproval: () =>
          Effect.die("same-repository pull requests must not probe fork workflow approvals"),
        getViewerAccess: () =>
          Effect.succeed({
            canWrite: true,
            canTriage: true,
            canUpdate: true,
            didAuthor: false,
            mergeCapabilities: { merge: true, squash: true, rebase: true },
            autoMergeAllowed: true,
          }),
      }),
    ),
  ),
);

it.effect("keeps an unsafe workflow approval scope visible as unknown", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const detail = yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });

    expect(detail.workflowApprovalsRequired).toBeUndefined();
    expect(detail.checks).toEqual([
      {
        name: "Workflow approval status",
        status: "action-required",
        description: "GitHub could not determine whether workflows are awaiting approval.",
        url: null,
        placeholder: true,
      },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
        revalidateChecks: (_input, read) => read,
        getPullRequestDetail: () => Effect.succeed(openDetail),
        listUnfinishedWorkflowRuns: () => Effect.succeed([]),
        listWorkflowRunsRequiringApproval: () =>
          Effect.fail(
            new GitHubPullRequestApi.GitHubWorkflowApprovalRefusedError({
              cwd: "/w",
              number: 7,
              reason: "head-not-unique",
              observedCount: 2,
              limit: 1_000,
            }),
          ),
        getViewerAccess: () =>
          Effect.succeed({
            canWrite: true,
            canTriage: true,
            canUpdate: true,
            didAuthor: false,
            mergeCapabilities: { merge: true, squash: true, rebase: true },
            autoMergeAllowed: true,
          }),
      }),
    ),
  ),
);

describe("getViewerPermissions", () => {
  const access = {
    canWrite: true,
    canTriage: true,
    canUpdate: true,
    didAuthor: false,
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    autoMergeAllowed: true,
  };

  const layerWithDetail = (
    detail: Effect.Effect<GitHubPullRequestCore, GitHubPullRequestApi.GitHubPullRequestApiError>,
    onDetail: (allowReserve: boolean) => void = () => {},
  ) =>
    Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
      revalidateChecks: (_input, read) => read,
      getPullRequestDetail: () =>
        SourceControlRateLimit.Interactive.pipe(
          Effect.tap((allowReserve) => Effect.sync(() => onDetail(allowReserve))),
          Effect.flatMap(() => detail),
        ),
      getViewerAccess: () => Effect.die("Unexpected access read"),
    });

  it.effect("answers access and update-branch from the one detail read", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(permissions.actions).toContain("merge");
      expect(permissions.actions).toContain("update-branch");
      expect(permissions.updateMethods).toEqual(["merge", "rebase"]);
    }).pipe(
      Effect.provide(
        layerWithDetail(
          Effect.succeed({ ...openDetail, comparison: { behindBy: 3, viewerCanUpdate: true } }),
        ),
      ),
    ),
  );

  it.effect("still answers from the light access read when the detail read fails", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });
      expect(permissions.actions).toContain("merge");
      expect(permissions.actions).not.toContain("update-branch");
    }).pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.fail(
              new GitHubPullRequestApi.GitHubPullRequestReadError({
                cwd: "/w",
                operation: "getPullRequestDetail",
                cause: new Error("head changed"),
              }),
            ),
          getViewerAccess: () => Effect.succeed(access),
        }),
      ),
    ),
  );

  it.effect("withholds update-branch where GitHub could not compare the branch", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(permissions.actions).not.toContain("update-branch");
      expect(permissions.updateMethods).toBeUndefined();
      expect(permissions.actions).toContain("merge");
    }).pipe(Effect.provide(layerWithDetail(Effect.succeed({ ...openDetail, comparison: null })))),
  );
});

describe("getChangeRequest commits", () => {
  const baseDetail = {
    number: 7,
    title: "Pull request 7",
    url: "https://github.com/acme/web/pull/7",
    author: null,
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 1,
    deletions: 1,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    reviewRequestLogins: [],
    hasTeamReviewRequest: false,
    checksState: null,
    labels: [],
    body: "",
    changedFiles: 1,
    mergedAt: null,
    closedAt: null,
    checks: [],
    comments: [],
  };

  const baseThreadComments = {
    comments: [],
    dismissalsByReviewId: new Map<string, string>(),
    reviewThreads: [],
    commentCount: 0,
    truncated: false,
    reviewThreadsTruncated: false,
    reactions: [],
    reactionsById: new Map<string, ReadonlyArray<PullRequestReaction>>(),
    editedAtById: new Map<string, string>(),
    reviewers: [],
    avatarsByLogin: new Map<string, string>(),
    botLogins: new Set<string>(),
    viewer: { canUpdate: true, didAuthor: false },
  };

  const layerWith = (commits: GitHubReviewThreadComments["commits"]) =>
    Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
      revalidateChecks: (_input, read) => read,
      getPullRequestActivity: () =>
        Effect.succeed({
          author: baseDetail.author,
          comments: baseDetail.comments,
          commits: [
            {
              oid: "graphql-newest",
              messageHeadline: "Activity metadata",
              committedDate: "2026-07-06T00:00:00Z",
              additions: 18,
              deletions: 7,
              authors: [],
            },
            {
              oid: "view-oldest",
              messageHeadline: "gh pr view's oldest commit",
              committedDate: "2026-01-01T00:00:00Z",
              authors: [],
            },
          ],
          truncated: false,
        }),
      listReviewThreadComments: () => Effect.succeed({ ...baseThreadComments, commits }),
    });

  it.effect("prefers the GraphQL commits, which are the newest, over the gh view list", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequestActivity({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(detail.commits.map((commit) => commit.oid)).toEqual(["graphql-newest"]);
      expect(detail.commits[0]).toMatchObject({
        messageHeadline: "the newest commit gh pr view drops",
        additions: 18,
        deletions: 7,
      });
    }).pipe(
      Effect.provide(
        layerWith([
          {
            oid: "graphql-newest",
            messageHeadline: "the newest commit gh pr view drops",
            committedDate: "2026-07-06T00:00:00Z",
            authors: [],
          },
        ]),
      ),
    ),
  );

  it.effect("falls back to the gh view list when the GraphQL read has no commits", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequestActivity({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(detail.commits.map((commit) => commit.oid)).toEqual(["graphql-newest", "view-oldest"]);
    }).pipe(Effect.provide(layerWith([]))),
  );
});

describe("getChangeRequestActivity", () => {
  const dismissedReview = (body: string) => ({
    id: "PRR_1",
    kind: "review" as const,
    author: { login: "macroscopeapp", name: null, avatarUrl: null },
    body,
    createdAt: "2026-07-03T00:00:00Z",
    url: null,
    path: null,
    reviewState: "DISMISSED",
  });
  const threadComments: GitHubReviewThreadComments = {
    comments: [],
    dismissalsByReviewId: new Map([["PRR_1", "Dismissing prior approval to re-evaluate 9b66581"]]),
    reviewThreads: [],
    commentCount: 0,
    truncated: false,
    reviewThreadsTruncated: false,
    reactions: [],
    reactionsById: new Map(),
    editedAtById: new Map([["PRR_1", "2026-07-04T00:00:00Z"]]),
    reviewers: [],
    avatarsByLogin: new Map(),
    botLogins: new Set(["macroscopeapp"]),
    commits: [],
    viewer: { canUpdate: true, didAuthor: false },
  };
  const layerFor = (body: string) =>
    Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
      revalidateChecks: (_input, read) => read,
      getPullRequestActivity: () =>
        Effect.succeed({
          author: null,
          comments: [dismissedReview(body)],
          commits: [],
          truncated: false,
        }),
      listReviewThreadComments: () => Effect.succeed(threadComments),
    });
  const readActivity = Effect.gen(function* () {
    const provider = yield* make;
    return yield* provider.getChangeRequestActivity({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });
  });

  it.effect("fills a marker-only dismissed review with the timeline's reason", () =>
    readActivity.pipe(
      Effect.map((activity) => {
        expect(activity.comments[0]?.body).toBe("Dismissing prior approval to re-evaluate 9b66581");
        expect(activity.comments[0]?.author?.isBot).toBe(true);
        expect(activity.comments[0]?.editedAt).toBe("2026-07-04T00:00:00Z");
      }),
      Effect.provide(layerFor("<!-- Macroscope (Approvability) review body marker -->")),
    ),
  );

  const failingThreadRead = (error: GitHubPullRequestApi.GitHubPullRequestApiError) =>
    Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
      getPullRequestActivity: () =>
        Effect.succeed({ author: null, comments: [], commits: [], truncated: false }),
      listReviewThreadComments: () => Effect.fail(error),
    });
  const retryAt = 1_900_000_000_000;

  it.effect.each([
    {
      name: "rate limit",
      error: new GitHubRequestPolicy.GitHubApiRateLimitError({
        host: "github.com",
        operation: "listReviewThreadComments",
        retryAt,
      }),
    },
    {
      name: "rate-limit pause",
      error: new SourceControlRateLimit.SourceControlRateLimitPausedError({
        provider: SourceControlProviderKind.make("github"),
        host: "github.com",
        retryAt,
      }),
    },
  ])("fails rate-limited when the review-thread read hits a $name", ({ error }) =>
    readActivity.pipe(
      Effect.flip,
      Effect.map((failure) => expect(failure).toMatchObject({ reason: "rate-limited", retryAt })),
      Effect.provide(failingThreadRead(error)),
    ),
  );

  it.effect(
    "keeps activity with truncated threads when the review-thread read fails otherwise",
    () =>
      readActivity.pipe(
        Effect.map((activity) => {
          expect(activity.reviewThreads).toEqual([]);
          expect(activity.reviewThreadsTruncated).toBe(true);
        }),
        Effect.provide(
          failingThreadRead(
            new GitHubRequestPolicy.GitHubApiResponseError({
              host: "github.com",
              operation: "listReviewThreadComments",
              status: 500,
            }),
          ),
        ),
      ),
  );
});

describe("loginAvatarUrl", () => {
  it("refuses anything that is not a login, rather than building a URL out of it", () => {
    for (const login of ["../../etc", "a b", "-leading", "x".repeat(40), ""]) {
      expect(loginAvatarUrl(login, "github.com")).toBeNull();
    }
  });
});

describe("listChangeRequestsAcross", () => {
  const searched = (repository: string): GitHubPullRequestSearchItem => ({
    repository,
    number: 1,
    title: "Change",
    url: `https://github.com/${repository}/pull/1`,
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 0,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    reviewRequestLogins: [],
    hasTeamReviewRequest: false,
    labels: [],
    reviewDecision: null,
    checksState: null,
  });
  const across = {
    cwd: "/w",
    host: "github.com",
    repositories: ["acme/web", "acme/docs"],
    state: "open" as const,
    involvement: "all" as const,
    viewer: "viewer",
    limit: 50,
  };
  type Search = Parameters<
    GitHubPullRequestApi.GitHubPullRequestApi["Service"]["searchPullRequests"]
  >[0];
  // Pages answer in turn; a one-repository check for any pull request answers from `covered`.
  const providerAnswering = (input: {
    readonly pages: Array<GitHubPullRequestApi.GitHubPullRequestSearchBatch>;
    readonly covered?: (repository: string) => boolean;
    readonly checks?: Array<string>;
  }) =>
    make.pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          searchPullRequests: (search: Search) => {
            if (search.state !== "all") return Effect.succeed(input.pages.shift()!);
            const repository = search.repositories[0]!;
            input.checks?.push(repository);
            return input.covered === undefined
              ? Effect.fail(
                  new GitHubPullRequestApi.GitHubViewerLoginUnavailableError({ cwd: search.cwd }),
                )
              : Effect.succeed({
                  items: input.covered(repository) ? [searched(repository)] : [],
                  truncated: false,
                });
          },
        }),
      ),
      Effect.map((provider) => provider.listChangeRequestsAcross!),
    );

  it.effect("believes silence about a repository search covers, and checks it once", () =>
    Effect.gen(function* () {
      const checks: Array<string> = [];
      const read = yield* providerAnswering({
        pages: [
          { items: [searched("acme/web")], truncated: false },
          { items: [searched("acme/web")], truncated: false },
        ],
        covered: () => true,
        checks,
      });
      expect((yield* read(across)).unresolved).toEqual([]);
      expect((yield* read(across)).unresolved).toEqual([]);
      expect(checks).toEqual(["acme/docs"]);
    }),
  );

  it.effect("leaves a repository search does not cover to be read on its own", () =>
    Effect.gen(function* () {
      const read = yield* providerAnswering({
        pages: [{ items: [searched("acme/web")], truncated: false }],
        covered: (repository) => repository !== "acme/docs",
      });
      expect((yield* read(across)).unresolved).toEqual(["acme/docs"]);
    }),
  );

  it.effect("does not check a repository a page had rows for", () =>
    Effect.gen(function* () {
      const checks: Array<string> = [];
      const read = yield* providerAnswering({
        pages: [
          { items: [searched("acme/web"), searched("acme/docs")], truncated: false },
          { items: [searched("acme/web")], truncated: false },
        ],
        covered: () => true,
        checks,
      });
      yield* read(across);
      expect((yield* read(across)).unresolved).toEqual([]);
      expect(checks).toEqual([]);
    }),
  );

  it.effect("vouches for no silent repository in a truncated first slice", () =>
    Effect.gen(function* () {
      const read = yield* providerAnswering({
        pages: [{ items: [searched("acme/web")], truncated: true }],
        covered: () => true,
      });
      expect((yield* read(across)).unresolved).toEqual(["acme/docs"]);
    }),
  );

  it.effect("past the first slice, believes a covered repository and not an uncovered one", () =>
    Effect.gen(function* () {
      const read = yield* providerAnswering({
        pages: [
          { items: [searched("acme/web")], truncated: true },
          { items: [searched("acme/web")], truncated: true },
        ],
        covered: (repository) => repository !== "acme/renamed",
      });
      const later = { ...across, cursor: { updatedBefore: "2026-07-02T00:00:00Z", delivered: 1 } };
      expect((yield* read(later)).unresolved).toEqual([]);
      expect(
        (yield* read({ ...later, repositories: ["acme/web", "acme/renamed"] })).unresolved,
      ).toEqual(["acme/renamed"]);
    }),
  );

  it.effect("asks again after a failed check, and after coverage has had time to change", () =>
    Effect.gen(function* () {
      const checks: Array<string> = [];
      const failing = yield* providerAnswering({
        pages: [
          { items: [searched("acme/web")], truncated: false },
          { items: [searched("acme/web")], truncated: false },
        ],
        checks,
      });
      expect((yield* failing(across)).unresolved).toEqual(["acme/docs"]);
      expect((yield* failing(across)).unresolved).toEqual(["acme/docs"]);
      expect(checks).toEqual(["acme/docs", "acme/docs"]);

      checks.length = 0;
      const read = yield* providerAnswering({
        pages: [
          { items: [searched("acme/web")], truncated: false },
          { items: [searched("acme/web")], truncated: false },
        ],
        covered: () => true,
        checks,
      });
      yield* read(across);
      yield* TestClock.adjust("61 minutes");
      yield* read(across);
      expect(checks).toEqual(["acme/docs", "acme/docs"]);
    }),
  );

  it.effect(
    "batches by repository credential, resolves each group viewer, isolates coverage, and prefers rules over app",
    () =>
      Effect.gen(function* () {
        const searchCalls: Array<{
          repos: ReadonlyArray<string>;
          viewer: string;
          pinned: string | null;
          state: string;
        }> = [];
        const viewerPins: Array<string | null> = [];
        const ghLookups: Array<string | undefined> = [];
        const rules = new Set(["org-b/repo-b", "org-c/repo-c"]);
        const credsByRepo: Record<string, GitHubCredentials.GitHubCredential> = {
          "org-b/repo-b": {
            host: "github.com",
            token: Redacted.make("syn-bob"),
            fingerprint: "fp:bob",
            source: "gh",
            account: "bob",
            ruled: true,
          },
          "org-c/repo-c": {
            host: "github.com",
            token: Redacted.make("syn-carol"),
            fingerprint: "fp:carol",
            source: "gh",
            account: "carol",
            ruled: true,
          },
        };
        const layer = Layer.mergeAll(
          Layer.mock(GitHubCredentials.GitHubCredentials)({
            saved: () => Effect.succeedNone,
            hasRule: (_host, repo) => Effect.succeed(repo != null && rules.has(repo)),
            get: (_host, repo) =>
              Effect.sync(() => {
                ghLookups.push(repo ?? undefined);
                return (
                  credsByRepo[repo ?? ""] ?? {
                    host: "github.com",
                    token: Redacted.make("syn-default"),
                    fingerprint: "fp:default",
                    source: "gh" as const,
                  }
                );
              }),
          }),
          Layer.mock(GitHubRequestPolicy.GitHubRequestPolicy)({
            appCredential: () =>
              Effect.succeedSome({
                token: Redacted.make("syn-app"),
                fingerprint: "fp:app",
                source: "app" as const,
              }),
          }),
          Layer.mock(GitHubAppAccess.GitHubAppAccess)({
            credentialFor: (host, repository) =>
              Effect.gen(function* () {
                if (rules.has(repository)) {
                  const held = yield* GitHubCredentials.GitHubCredentials.pipe(
                    Effect.flatMap((service) => service.get(host, repository)),
                  );
                  if (held.ruled === true) {
                    return {
                      token: held.token,
                      fingerprint: held.fingerprint,
                      ...(held.source === undefined ? {} : { source: held.source }),
                    };
                  }
                }
                return {
                  token: Redacted.make("syn-app"),
                  fingerprint: "fp:app",
                  source: "app" as const,
                };
              }).pipe(
                Effect.provide(
                  Layer.mock(GitHubCredentials.GitHubCredentials)({
                    get: (_h, repo) =>
                      Effect.sync(() => {
                        ghLookups.push(repo ?? undefined);
                        return (
                          credsByRepo[repo ?? ""] ?? {
                            host: "github.com",
                            token: Redacted.make("syn-default"),
                            fingerprint: "fp:default",
                            source: "gh" as const,
                          }
                        );
                      }),
                  }),
                ),
              ),
          }),
          Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
            getViewerLogin: () =>
              GitHubRequestPolicy.PinnedGitHubCredential.pipe(
                Effect.map((pinned) => {
                  const fp = pinned?.credentialFingerprint ?? null;
                  viewerPins.push(fp);
                  return fp === "fp:bob" ? "bob" : fp === "fp:carol" ? "carol" : "app-bot";
                }),
              ),
            searchPullRequests: (search: Search) =>
              GitHubRequestPolicy.PinnedGitHubCredential.pipe(
                Effect.map((pinned) => {
                  searchCalls.push({
                    repos: search.repositories,
                    viewer: search.viewer,
                    pinned: pinned?.credentialFingerprint ?? null,
                    state: search.state,
                  });
                  return {
                    items: search.repositories.map((repository) => searched(repository)),
                    truncated: false,
                  };
                }),
              ),
          }),
        );
        const provider = yield* make.pipe(Effect.provide(layer));
        const page = yield* provider.listChangeRequestsAcross!({
          ...across,
          repositories: ["org-a/repo-a", "org-b/repo-b", "org-c/repo-c"],
          viewer: "app-bot",
        });

        expect(ghLookups).toEqual(["org-b/repo-b", "org-c/repo-c"]);
        expect(viewerPins).toEqual(["fp:app", "fp:bob", "fp:carol"]);
        expect(searchCalls).toEqual([
          { repos: ["org-a/repo-a"], viewer: "app-bot", pinned: "fp:app", state: "open" },
          { repos: ["org-b/repo-b"], viewer: "bob", pinned: "fp:bob", state: "open" },
          { repos: ["org-c/repo-c"], viewer: "carol", pinned: "fp:carol", state: "open" },
        ]);
        expect(page.items.map((item) => [item.repository, item.viewer])).toEqual([
          ["org-a/repo-a", "app-bot"],
          ["org-b/repo-b", "bob"],
          ["org-c/repo-c", "carol"],
        ]);
      }),
  );

  it.effect(
    "resolves and returns the repository viewer when listChangeRequests runs for a ruled repo",
    () =>
      Effect.gen(function* () {
        const seen: Array<{ viewer: string; pinned: string | null }> = [];
        const layer = Layer.mergeAll(
          Layer.mock(GitHubCredentials.GitHubCredentials)({
            saved: () => Effect.succeedNone,
            hasRule: (_host, repo) => Effect.succeed(repo === "org-b/repo-b"),
            get: (_host, repo) =>
              Effect.succeed(
                repo === "org-b/repo-b"
                  ? {
                      host: "github.com",
                      token: Redacted.make("syn-bob"),
                      fingerprint: "fp:bob",
                      source: "gh" as const,
                      account: "bob",
                      ruled: true,
                    }
                  : {
                      host: "github.com",
                      token: Redacted.make("syn-alice"),
                      fingerprint: "fp:alice",
                      source: "gh" as const,
                    },
              ),
          }),
          Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
            getViewerLogin: () =>
              GitHubRequestPolicy.PinnedGitHubCredential.pipe(
                Effect.map((pinned) =>
                  pinned?.credentialFingerprint === "fp:bob" ? "bob" : "alice",
                ),
              ),
            listPullRequests: (input) =>
              GitHubRequestPolicy.PinnedGitHubCredential.pipe(
                Effect.map((pinned) => {
                  seen.push({
                    viewer: input.viewer,
                    pinned: pinned?.credentialFingerprint ?? null,
                  });
                  return { items: [], truncated: false, continues: true };
                }),
              ),
          }),
        );
        const provider = yield* make.pipe(Effect.provide(layer));
        const ruledPage = yield* provider.listChangeRequests({
          cwd: "/w",
          host: "github.com",
          repository: "org-b/repo-b",
          state: "open",
          involvement: "authored",
          viewer: "alice",
          limit: 50,
        });
        const unruledPage = yield* provider.listChangeRequests({
          cwd: "/w",
          host: "github.com",
          repository: "org-a/repo-a",
          state: "open",
          involvement: "authored",
          viewer: "alice",
          limit: 50,
        });
        expect(ruledPage.viewer).toBe("bob");
        expect(unruledPage.viewer).toBeUndefined();
        expect(seen).toEqual([
          { viewer: "bob", pinned: "fp:bob" },
          { viewer: "alice", pinned: null },
        ]);
      }),
  );

  it.effect(
    "pins viewer and page to personal fallback when a stale rule is outside app coverage while preserving app coverage, saved precedence, verified pins, and no-rule fast path",
    () =>
      Effect.gen(function* () {
        let installationReads = 0;
        let savedToken: string | undefined;
        let hasRuleCalls = 0;
        const ghLookups: Array<string | undefined> = [];
        const viewerCalls: Array<string | null> = [];
        const listCalls: Array<{
          repository: string;
          viewer: string;
          pinned: string | null;
        }> = [];
        const rules = new Set(["org-a/stale-covered", "org-b/ruled", "org-stale/uncovered"]);
        const credsByRepo: Record<string, GitHubCredentials.GitHubCredential> = {
          "org-a/stale-covered": {
            host: "github.com",
            token: Redacted.make("syn-alice"),
            fingerprint: "fp:alice",
            source: "gh",
            account: "alice",
            ruled: false,
          },
          "org-b/ruled": {
            host: "github.com",
            token: Redacted.make("syn-bob"),
            fingerprint: "fp:bob",
            source: "gh",
            account: "bob",
            ruled: true,
          },
          "org-stale/uncovered": {
            host: "github.com",
            token: Redacted.make("syn-alice"),
            fingerprint: "fp:alice",
            source: "gh",
            account: "alice",
            ruled: false,
          },
        };
        const http = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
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
              return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
            }),
          ),
        );
        const credentials = Layer.succeed(
          GitHubCredentials.GitHubCredentials,
          GitHubCredentials.GitHubCredentials.of({
            saved: (host) =>
              savedToken === undefined
                ? Effect.succeedNone
                : Effect.succeedSome({
                    host,
                    token: Redacted.make(savedToken),
                    fingerprint: `fp:${savedToken}`,
                    source: "settings",
                  }),
            hasRule: (_host, repository) =>
              Effect.sync(() => {
                hasRuleCalls++;
                return repository != null && rules.has(repository);
              }),
            get: (host, repository) =>
              Effect.sync(() => {
                if (savedToken !== undefined) {
                  return {
                    host,
                    token: Redacted.make(savedToken),
                    fingerprint: `fp:${savedToken}`,
                    source: "settings" as const,
                  };
                }
                ghLookups.push(repository ?? undefined);
                return (
                  credsByRepo[repository ?? ""] ?? {
                    host,
                    token: Redacted.make("syn-alice"),
                    fingerprint: "fp:alice",
                    source: "gh" as const,
                    account: "alice",
                  }
                );
              }),
            fingerprint: (_host, token) => Effect.succeed(`fp:${token}`),
            invalidate: () => Effect.void,
          }),
        );
        const appSignIn = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: true,
          token: () => Effect.succeedSome("syn-app"),
          invalidate: () => Effect.void,
        });
        const restLayer = GitHubRest.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(credentials, http, appSignIn)),
          Layer.provideMerge(GitHubQuota.layer),
          Layer.provideMerge(SourceControlRateLimit.layer),
        );
        const appAccessLayer = GitHubAppAccess.layer.pipe(Layer.provide(restLayer));
        const apiLayer = Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          getViewerLogin: () =>
            GitHubRequestPolicy.PinnedGitHubCredential.pipe(
              Effect.map((pinned) => {
                const fp = pinned?.credentialFingerprint ?? null;
                viewerCalls.push(fp);
                return fp === "fp:bob" ? "bob" : fp === "fp:alice" ? "alice" : "app-bot";
              }),
            ),
          listPullRequests: (input) =>
            GitHubRequestPolicy.PinnedGitHubCredential.pipe(
              Effect.map((pinned) => {
                listCalls.push({
                  repository: input.repository,
                  viewer: input.viewer,
                  pinned: pinned?.credentialFingerprint ?? null,
                });
                return { items: [], truncated: false, continues: true };
              }),
            ),
        });
        const provider = yield* make.pipe(
          Effect.provide(Layer.mergeAll(apiLayer, restLayer, appAccessLayer)),
        );
        const request = {
          cwd: "/w",
          host: "github.com",
          state: "open" as const,
          involvement: "authored" as const,
          viewer: "app-bot",
          limit: 50,
        };

        const staleUncovered = yield* provider.listChangeRequests({
          ...request,
          repository: "org-stale/uncovered",
        });
        const unruled = yield* provider.listChangeRequests({
          ...request,
          repository: "org-a/covered",
        });
        const staleCovered = yield* provider.listChangeRequests({
          ...request,
          repository: "org-a/stale-covered",
        });
        const ruled = yield* provider.listChangeRequests({
          ...request,
          repository: "org-b/ruled",
        });

        expect(staleUncovered.viewer).toBe("alice");
        expect(unruled.viewer).toBeUndefined();
        expect(staleCovered.viewer).toBeUndefined();
        expect(ruled.viewer).toBe("bob");
        expect(installationReads).toBe(1);
        expect(viewerCalls).toEqual(["fp:alice", "fp:bob"]);
        expect(ghLookups).toEqual(["org-stale/uncovered", "org-a/stale-covered", "org-b/ruled"]);
        expect(listCalls).toEqual([
          { repository: "org-stale/uncovered", viewer: "alice", pinned: "fp:alice" },
          { repository: "org-a/covered", viewer: "app-bot", pinned: null },
          { repository: "org-a/stale-covered", viewer: "app-bot", pinned: "fp:syn-app" },
          { repository: "org-b/ruled", viewer: "bob", pinned: "fp:bob" },
        ]);

        savedToken = "syn-saved";
        const ghLookupsBeforeSaved = ghLookups.length;
        const viewerCallsBeforeSaved = viewerCalls.length;
        const savedPage = yield* provider.listChangeRequests({
          ...request,
          repository: "org-stale/uncovered",
          viewer: "saved-user",
        });
        expect(savedPage.viewer).toBeUndefined();
        expect(installationReads).toBe(1);
        expect(ghLookups.length).toBe(ghLookupsBeforeSaved);
        expect(viewerCalls.length).toBe(viewerCallsBeforeSaved);

        savedToken = undefined;
        const hasRuleCallsBeforePin = hasRuleCalls;
        const ghLookupsBeforePin = ghLookups.length;
        const viewerCallsBeforePin = viewerCalls.length;
        const pinnedPage = yield* provider
          .listChangeRequests({
            ...request,
            repository: "org-stale/uncovered",
            viewer: "pinned-user",
          })
          .pipe(
            Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
              host: "github.com",
              token: Redacted.make("syn-pin"),
              credentialFingerprint: "fp:pin",
              source: "gh",
            }),
          );
        expect(pinnedPage.viewer).toBeUndefined();
        expect(installationReads).toBe(1);
        expect(hasRuleCalls).toBe(hasRuleCallsBeforePin);
        expect(ghLookups.length).toBe(ghLookupsBeforePin);
        expect(viewerCalls.length).toBe(viewerCallsBeforePin);
        expect(listCalls.slice(4)).toEqual([
          { repository: "org-stale/uncovered", viewer: "saved-user", pinned: null },
          { repository: "org-stale/uncovered", viewer: "pinned-user", pinned: "fp:pin" },
        ]);
      }),
  );

  it.effect(
    "checks app installation coverage once per host for mixed search and stats batches and falls back to personal for uncovered repos",
    () =>
      Effect.gen(function* () {
        let installationReads = 0;
        let savedToken: string | undefined;
        const ghLookups: Array<string | undefined> = [];
        const searchCalls: Array<{
          repos: ReadonlyArray<string>;
          viewer: string;
          pinned: string | null;
        }> = [];
        const statsCalls: Array<{
          repos: ReadonlyArray<string>;
          pinned: string | null;
        }> = [];
        const rules = new Set(["org-b/ruled", "org-stale/uncovered"]);
        const credsByRepo: Record<string, GitHubCredentials.GitHubCredential> = {
          "org-b/ruled": {
            host: "github.com",
            token: Redacted.make("syn-bob"),
            fingerprint: "fp:bob",
            source: "gh",
            account: "bob",
            ruled: true,
          },
          "org-stale/uncovered": {
            host: "github.com",
            token: Redacted.make("syn-alice"),
            fingerprint: "fp:alice",
            source: "gh",
            account: "alice",
            ruled: false,
          },
        };
        const http = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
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
              return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
            }),
          ),
        );
        const credentials = Layer.succeed(
          GitHubCredentials.GitHubCredentials,
          GitHubCredentials.GitHubCredentials.of({
            saved: (host) =>
              savedToken === undefined
                ? Effect.succeedNone
                : Effect.succeedSome({
                    host,
                    token: Redacted.make(savedToken),
                    fingerprint: `fp:${savedToken}`,
                    source: "settings",
                  }),
            hasRule: (_host, repository) =>
              Effect.succeed(repository != null && rules.has(repository)),
            get: (host, repository) =>
              Effect.sync(() => {
                ghLookups.push(repository ?? undefined);
                return (
                  credsByRepo[repository ?? ""] ?? {
                    host,
                    token: Redacted.make("syn-alice"),
                    fingerprint: "fp:alice",
                    source: "gh" as const,
                    account: "alice",
                  }
                );
              }),
            fingerprint: (_host, token) => Effect.succeed(`fp:${token}`),
            invalidate: () => Effect.void,
          }),
        );
        const appSignIn = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: true,
          token: () => Effect.succeedSome("syn-app"),
          invalidate: () => Effect.void,
        });
        const restLayer = GitHubRest.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(credentials, http, appSignIn)),
          Layer.provideMerge(GitHubQuota.layer),
          Layer.provideMerge(SourceControlRateLimit.layer),
        );
        const appAccessLayer = GitHubAppAccess.layer.pipe(Layer.provide(restLayer));
        const apiLayer = Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          getViewerLogin: () =>
            GitHubRequestPolicy.PinnedGitHubCredential.pipe(
              Effect.map((pinned) =>
                pinned?.credentialFingerprint === "fp:bob"
                  ? "bob"
                  : pinned?.credentialFingerprint === "fp:alice"
                    ? "alice"
                    : "app-bot",
              ),
            ),
          searchPullRequests: (search: Search) =>
            GitHubRequestPolicy.PinnedGitHubCredential.pipe(
              Effect.map((pinned) => {
                searchCalls.push({
                  repos: search.repositories,
                  viewer: search.viewer,
                  pinned: pinned?.credentialFingerprint ?? null,
                });
                return {
                  items: search.repositories.map((repository) => searched(repository)),
                  truncated: false,
                };
              }),
            ),
          listPullRequestStats: (input) =>
            GitHubRequestPolicy.PinnedGitHubCredential.pipe(
              Effect.map((pinned) => {
                statsCalls.push({
                  repos: input.changeRequests.map((entry) => entry.repository),
                  pinned: pinned?.credentialFingerprint ?? null,
                });
                return input.changeRequests.map((entry) => ({
                  ...entry,
                  additions: 1,
                  deletions: 0,
                }));
              }),
            ),
        });
        const provider = yield* make.pipe(
          Effect.provide(Layer.mergeAll(apiLayer, restLayer, appAccessLayer)),
        );

        const page = yield* provider.listChangeRequestsAcross!({
          ...across,
          repositories: ["org-a/covered", "org-x/private", "org-b/ruled", "org-stale/uncovered"],
          viewer: "app-bot",
        });
        const stats = yield* provider.listChangeRequestStats!({
          cwd: "/w",
          host: "github.com",
          changeRequests: [
            { repository: "org-a/covered", number: 1 },
            { repository: "org-a/covered", number: 2 },
            { repository: "org-x/private", number: 3 },
            { repository: "org-x/private", number: 4 },
            { repository: "org-b/ruled", number: 5 },
            { repository: "org-stale/uncovered", number: 6 },
          ],
        });

        expect(installationReads).toBe(1);
        expect(searchCalls).toEqual([
          { repos: ["org-a/covered"], viewer: "app-bot", pinned: "fp:syn-app" },
          {
            repos: ["org-x/private", "org-stale/uncovered"],
            viewer: "alice",
            pinned: "fp:alice",
          },
          { repos: ["org-b/ruled"], viewer: "bob", pinned: "fp:bob" },
        ]);
        expect(page.items.map((item) => [item.repository, item.viewer])).toEqual([
          ["org-a/covered", "app-bot"],
          ["org-b/ruled", "bob"],
          ["org-stale/uncovered", "alice"],
          ["org-x/private", "alice"],
        ]);
        expect(statsCalls).toEqual([
          { repos: ["org-a/covered", "org-a/covered"], pinned: "fp:syn-app" },
          {
            repos: ["org-x/private", "org-x/private", "org-stale/uncovered"],
            pinned: "fp:alice",
          },
          { repos: ["org-b/ruled"], pinned: "fp:bob" },
        ]);
        expect(stats).toHaveLength(6);

        savedToken = "syn-saved";
        const ghLookupsBeforeSaved = ghLookups.length;
        searchCalls.length = 0;
        yield* provider.listChangeRequestsAcross!({
          ...across,
          repositories: ["org-a/covered", "org-x/private", "org-b/ruled"],
          viewer: "saved-user",
        });
        expect(searchCalls).toEqual([
          {
            repos: ["org-a/covered", "org-x/private", "org-b/ruled"],
            viewer: "saved-user",
            pinned: null,
          },
        ]);
        expect(installationReads).toBe(1);
        expect(ghLookups.length).toBe(ghLookupsBeforeSaved);
      }),
  );

  it.effect(
    "resolves actual pinned viewer when a stale rule falls back to host personal login without an app",
    () =>
      Effect.gen(function* () {
        let savedToken: string | undefined;
        let failViewer = false;
        const ghLookups: Array<string | undefined> = [];
        const viewerPins: Array<string | null> = [];
        const listCalls: Array<{
          repository: string;
          viewer: string;
          pinned: string | null;
        }> = [];
        const searchCalls: Array<{
          repos: ReadonlyArray<string>;
          viewer: string;
          pinned: string | null;
        }> = [];
        const rules = new Set(["org-stale/repo"]);
        const credentials = Layer.mock(GitHubCredentials.GitHubCredentials)({
          saved: (host) =>
            savedToken === undefined
              ? Effect.succeedNone
              : Effect.succeedSome({
                  host,
                  token: Redacted.make(savedToken),
                  fingerprint: `fp:${savedToken}`,
                  source: "settings",
                }),
          hasRule: (_host, repository) =>
            Effect.succeed(repository != null && rules.has(repository)),
          get: (host, repository) =>
            Effect.sync(() => {
              if (savedToken !== undefined) {
                return {
                  host,
                  token: Redacted.make(savedToken),
                  fingerprint: `fp:${savedToken}`,
                  source: "settings" as const,
                };
              }
              ghLookups.push(repository ?? undefined);
              return {
                host,
                token: Redacted.make("syn-bob"),
                fingerprint: "fp:bob",
                source: "gh" as const,
                account: "bob",
                ruled: false,
              };
            }),
        });
        const api = Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          getViewerLogin: () =>
            GitHubRequestPolicy.PinnedGitHubCredential.pipe(
              Effect.flatMap((pinned) => {
                viewerPins.push(pinned?.credentialFingerprint ?? null);
                if (failViewer) {
                  return Effect.fail(
                    new GitHubPullRequestApi.GitHubViewerLoginUnavailableError({ cwd: "/w" }),
                  );
                }
                return Effect.succeed(pinned?.credentialFingerprint === "fp:bob" ? "bob" : "alice");
              }),
            ),
          listPullRequests: (input) =>
            GitHubRequestPolicy.PinnedGitHubCredential.pipe(
              Effect.map((pinned) => {
                listCalls.push({
                  repository: input.repository,
                  viewer: input.viewer,
                  pinned: pinned?.credentialFingerprint ?? null,
                });
                return { items: [], truncated: false, continues: true };
              }),
            ),
          searchPullRequests: (search: Search) =>
            GitHubRequestPolicy.PinnedGitHubCredential.pipe(
              Effect.map((pinned) => {
                searchCalls.push({
                  repos: search.repositories,
                  viewer: search.viewer,
                  pinned: pinned?.credentialFingerprint ?? null,
                });
                return {
                  items: search.repositories.map((repository) => searched(repository)),
                  truncated: false,
                };
              }),
            ),
        });
        const provider = yield* make.pipe(Effect.provide(Layer.mergeAll(credentials, api)));
        const staleList = yield* provider.listChangeRequests({
          cwd: "/w",
          host: "github.com",
          repository: "org-stale/repo",
          state: "open",
          involvement: "authored",
          viewer: "alice",
          limit: 50,
        });
        const staleBatch = yield* provider.listChangeRequestsAcross!({
          ...across,
          repositories: ["org-stale/repo", "org-unruled/repo"],
          viewer: "alice",
        });

        expect(staleList.viewer).toBe("bob");
        expect(listCalls).toEqual([
          { repository: "org-stale/repo", viewer: "bob", pinned: "fp:bob" },
        ]);
        expect(searchCalls).toEqual([
          { repos: ["org-stale/repo", "org-unruled/repo"], viewer: "bob", pinned: "fp:bob" },
        ]);
        expect(staleBatch.items.map((item) => [item.repository, item.viewer])).toEqual([
          ["org-stale/repo", "bob"],
          ["org-unruled/repo", "bob"],
        ]);
        expect(viewerPins).toEqual(["fp:bob", "fp:bob"]);

        const ghBeforeFastPath = ghLookups.length;
        const viewersBeforeFastPath = viewerPins.length;
        const unruledList = yield* provider.listChangeRequests({
          cwd: "/w",
          host: "github.com",
          repository: "org-unruled/repo",
          state: "open",
          involvement: "authored",
          viewer: "alice",
          limit: 50,
        });
        const unruledBatch = yield* provider.listChangeRequestsAcross!({
          ...across,
          repositories: ["org-unruled/repo"],
          viewer: "alice",
        });
        expect(unruledList.viewer).toBeUndefined();
        expect(ghLookups.length).toBe(ghBeforeFastPath);
        expect(viewerPins.length).toBe(viewersBeforeFastPath);
        expect(listCalls[1]).toEqual({
          repository: "org-unruled/repo",
          viewer: "alice",
          pinned: null,
        });
        expect(searchCalls[1]).toEqual({
          repos: ["org-unruled/repo"],
          viewer: "alice",
          pinned: null,
        });
        expect(unruledBatch.items[0]?.viewer).toBeUndefined();

        savedToken = "syn-saved";
        const savedList = yield* provider.listChangeRequests({
          cwd: "/w",
          host: "github.com",
          repository: "org-stale/repo",
          state: "open",
          involvement: "authored",
          viewer: "saved-user",
          limit: 50,
        });
        expect(savedList.viewer).toBeUndefined();
        expect(ghLookups.length).toBe(ghBeforeFastPath);
        expect(viewerPins.length).toBe(viewersBeforeFastPath);
        expect(listCalls[2]).toEqual({
          repository: "org-stale/repo",
          viewer: "saved-user",
          pinned: null,
        });

        savedToken = undefined;
        failViewer = true;
        const listFailure = yield* provider
          .listChangeRequests({
            cwd: "/w",
            host: "github.com",
            repository: "org-stale/repo",
            state: "open",
            involvement: "authored",
            viewer: "alice",
            limit: 50,
          })
          .pipe(Effect.flip);
        expect(listFailure.operation).toBe("getViewer");
        const batchFailure = yield* provider.listChangeRequestsAcross!({
          ...across,
          repositories: ["org-stale/repo", "org-unruled/repo"],
          viewer: "alice",
        }).pipe(Effect.flip);
        expect(batchFailure.operation).toBe("getViewer");
      }),
  );

  it.effect("forwards optional repository to getViewerLogin and omits it when absent", () =>
    Effect.gen(function* () {
      const seen: Array<{ cwd: string; host: string; repository?: string }> = [];
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
            getViewerLogin: (input) => {
              seen.push(input);
              return Effect.succeed(input.repository === "org-b/repo-b" ? "bob" : "alice");
            },
          }),
        ),
      );
      expect(yield* provider.getViewer({ cwd: "/w", host: "github.com" })).toBe("alice");
      expect(
        yield* provider.getViewer({
          cwd: "/w",
          host: "github.com",
          repository: "org-b/repo-b",
        }),
      ).toBe("bob");
      expect(seen).toEqual([
        { cwd: "/w", host: "github.com" },
        { cwd: "/w", host: "github.com", repository: "org-b/repo-b" },
      ]);
    }),
  );

  it.effect(
    "resolves viewer when a single mixed batch group falls back to personal credentials under app sign-in",
    () =>
      Effect.gen(function* () {
        let viewerCalls = 0;
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(GitHubCredentials.GitHubCredentials)({
                saved: () => Effect.succeedNone,
                hasRule: (_host, repo) => Effect.succeed(repo === "org-b/ruled"),
              }),
              Layer.mock(GitHubRequestPolicy.GitHubRequestPolicy)({
                appCredential: () =>
                  Effect.succeedSome({
                    token: Redacted.make("syn-app"),
                    fingerprint: "fp:syn-app",
                    source: "app" as const,
                  }),
              }),
              Layer.mock(GitHubAppAccess.GitHubAppAccess)({
                credentialFor: () =>
                  Effect.succeed({
                    token: Redacted.make("syn-bob"),
                    fingerprint: "fp:bob",
                    source: "gh" as const,
                  }),
              }),
              Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
                getViewerLogin: () => {
                  viewerCalls++;
                  return Effect.succeed("bob");
                },
                searchPullRequests: (search: Search) =>
                  Effect.succeed({
                    items: search.repositories.map((repository) => searched(repository)),
                    truncated: false,
                  }),
              }),
            ),
          ),
        );

        const page = yield* provider.listChangeRequestsAcross!({
          ...across,
          repositories: ["org-x/private", "org-b/ruled"],
          viewer: "app-bot",
        });
        expect(viewerCalls).toBe(1);
        expect(page.items.map((item) => [item.repository, item.viewer])).toEqual([
          ["org-b/ruled", "bob"],
          ["org-x/private", "bob"],
        ]);
      }),
  );

  it.effect.each([
    {
      name: "app credentialFor fails on a ruled repo",
      mode: "app-credentialFor-failure" as const,
      expectedReason: "failed" as const,
      expectedDetail: "GitHub CLI",
    },
    {
      name: "personal credentials.get fails on a ruled repo",
      mode: "personal-get-failure" as const,
      expectedReason: "failed" as const,
      expectedDetail: "GitHub CLI",
    },
    {
      name: "app installation coverage service is unavailable",
      mode: "coverage-service-unavailable" as const,
      expectedReason: "failed" as const,
      expectedDetail: "coverage is unavailable",
    },
    {
      name: "saved host credential secret is unresolved",
      mode: "saved-secret-unresolved" as const,
      expectedReason: "unauthenticated" as const,
      expectedDetail: "vault",
    },
  ])(
    "fails closed without unscoped search or stats when $name",
    ({ mode, expectedReason, expectedDetail }) =>
      Effect.gen(function* () {
        const syntheticSecret = "synthetic-secret-token-value";
        let viewerCalls = 0;
        let listCalls = 0;
        let searchCalls = 0;
        let statsCalls = 0;
        const cliFailure = new GitHubCredentials.GitHubCliFailedError({
          host: "github.com",
          cause: new Error(syntheticSecret),
        });
        const baseCredentials = Layer.mock(GitHubCredentials.GitHubCredentials)({
          saved: () =>
            mode === "saved-secret-unresolved"
              ? Effect.fail(new SettingsSecretUnresolvedError({ provider: "vault" }))
              : Effect.succeedNone,
          hasRule: (_host, repo) => Effect.succeed(repo === "org-b/ruled"),
          get: (host, repo) =>
            mode === "personal-get-failure" && repo === "org-b/ruled"
              ? Effect.fail(cliFailure)
              : Effect.succeed({
                  host,
                  token: Redacted.make("syn-alice"),
                  fingerprint: "fp:alice",
                  source: "gh" as const,
                  account: "alice",
                }),
        });
        const appPolicy = Layer.mock(GitHubRequestPolicy.GitHubRequestPolicy)({
          appCredential: () =>
            Effect.succeedSome({
              token: Redacted.make("syn-app"),
              fingerprint: "fp:app",
              source: "app" as const,
            }),
        });
        const appAccessLayer = Layer.mock(GitHubAppAccess.GitHubAppAccess)({
          credentialFor: (_host, repo) =>
            repo === "org-b/ruled"
              ? Effect.fail(cliFailure)
              : Effect.succeed({
                  token: Redacted.make("syn-app"),
                  fingerprint: "fp:app",
                  source: "app" as const,
                }),
        });
        const apiLayer = Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          getViewerLogin: () =>
            Effect.sync(() => {
              viewerCalls++;
              return "viewer";
            }),
          listPullRequests: () =>
            Effect.sync(() => {
              listCalls++;
              return { items: [], truncated: false, continues: true };
            }),
          searchPullRequests: (search: Search) =>
            Effect.sync(() => {
              searchCalls++;
              return {
                items: search.repositories.map((repository) => searched(repository)),
                truncated: false,
              };
            }),
          listPullRequestStats: (input) =>
            Effect.sync(() => {
              statsCalls++;
              return input.changeRequests.map((entry) => ({
                ...entry,
                additions: 1,
                deletions: 0,
              }));
            }),
        });
        const layer =
          mode === "app-credentialFor-failure"
            ? Layer.mergeAll(apiLayer, baseCredentials, appPolicy, appAccessLayer)
            : mode === "coverage-service-unavailable"
              ? Layer.mergeAll(apiLayer, baseCredentials, appPolicy)
              : Layer.mergeAll(apiLayer, baseCredentials);
        const provider = yield* make.pipe(Effect.provide(layer));

        const listError = yield* provider
          .listChangeRequests({
            cwd: "/w",
            host: "github.com",
            repository: "org-b/ruled",
            state: "open",
            involvement: "authored",
            viewer: "viewer",
            limit: 50,
          })
          .pipe(Effect.flip);
        const searchError = yield* provider.listChangeRequestsAcross!({
          ...across,
          repositories: ["org-a/unruled", "org-b/ruled"],
          viewer: "viewer",
        }).pipe(Effect.flip);
        const statsError = yield* provider.listChangeRequestStats!({
          cwd: "/w",
          host: "github.com",
          changeRequests: [
            { repository: "org-a/unruled", number: 1 },
            { repository: "org-b/ruled", number: 2 },
          ],
        }).pipe(Effect.flip);

        expect(listError).toMatchObject({
          _tag: "PullRequestProviderError",
          provider: SourceControlProviderKind.make("github"),
          operation: "listChangeRequests",
          reason: expectedReason,
        });
        expect(listError.detail).toContain(expectedDetail);
        expect(listError.detail).not.toContain(syntheticSecret);
        expect(searchError).toMatchObject({
          _tag: "PullRequestProviderError",
          provider: SourceControlProviderKind.make("github"),
          operation: "listChangeRequestsAcross",
          reason: expectedReason,
        });
        expect(searchError.detail).toContain(expectedDetail);
        expect(searchError.detail).not.toContain(syntheticSecret);
        expect(statsError).toMatchObject({
          _tag: "PullRequestProviderError",
          provider: SourceControlProviderKind.make("github"),
          operation: "listChangeRequestStats",
          reason: expectedReason,
        });
        expect(statsError.detail).toContain(expectedDetail);
        expect(statsError.detail).not.toContain(syntheticSecret);
        expect(viewerCalls).toBe(0);
        expect(listCalls).toBe(0);
        expect(searchCalls).toBe(0);
        expect(statsCalls).toBe(0);
      }),
  );
});
