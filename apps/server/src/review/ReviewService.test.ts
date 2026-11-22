import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import {
  ProjectId,
  TrimmedNonEmptyString,
  type ReviewDiffPreviewInput,
} from "@egresscode/contracts";
import { symlinksSupported } from "@egresscode/shared/testing/symlinks";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ReviewService from "./ReviewService.ts";

function layer(input: {
  readonly workspaceRoot: string;
  readonly baseDir: string;
  readonly detectCalls?: Array<{ readonly cwd: string }>;
  readonly detectGitRepo?: boolean;
  readonly diffPreviewCalls?: Array<ReviewDiffPreviewInput>;
  readonly totalUnscopedFiles?: number;
  readonly worktreesDirectory?: string;
  readonly previousWorktreesDirectories?: ReadonlyArray<string>;
  readonly projectRoots?: ReadonlyArray<string> | "unavailable";
  readonly threadWorktrees?: ReadonlyArray<{ worktreePath: string; deleted?: boolean }>;
  readonly gitWorktrees?: ReadonlyArray<string>;
  readonly settingsOverrides?: Parameters<typeof ServerSettings.layerTest>[0];
}) {
  const projectRoots = input.projectRoots ?? [];
  return ReviewService.layer.pipe(
    Layer.provide(KnownWorkspaces.layer),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (const [index, thread] of (input.threadWorktrees ?? []).entries()) {
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                created_at, updated_at, deleted_at, payload_json
              ) VALUES (
                ${`thread-${index}`}, 'project-0', 'Thread', 'codex', 'full-access', 'default',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
                ${thread.deleted ? "2026-01-02T00:00:00.000Z" : null},
                ${JSON.stringify({ worktreePath: thread.worktreePath })}
              )
            `;
          }
        }),
      ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () =>
          projectRoots === "unavailable"
            ? Effect.fail(
                new ProjectStore.ProjectStoreV2Error({ operation: "list", cause: "offline" }),
              )
            : Effect.succeed(
                projectRoots.map((workspaceRoot, index) => ({
                  id: ProjectId.make(`project-${index}`),
                  title: `Project ${index}`,
                  workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                })),
              ),
      }),
    ),
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        get: () => Effect.die("unexpected VCS registry get"),
        resolve: () => Effect.die("unexpected VCS registry resolve"),
        detect: (request) =>
          Effect.gen(function* (): Effect.fn.Return<VcsDriverRegistry.VcsDriverHandle | null> {
            input.detectCalls?.push({ cwd: request.cwd });
            if (!input.detectGitRepo) return null;
            return {
              kind: "git",
              repository: {
                kind: "git",
                rootPath: TrimmedNonEmptyString.make(request.cwd),
                metadataPath: null,
                freshness: {
                  source: "live-local",
                  observedAt: yield* DateTime.now,
                  expiresAt: Option.none(),
                },
              },
              driver: {} as VcsDriver.VcsDriver["Service"],
            };
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        listWorktreePaths: () => Effect.succeed([...(input.gitWorktrees ?? [])]),
        getReviewDiffPreview: (previewInput) =>
          Effect.gen(function* () {
            input.diffPreviewCalls?.push(previewInput);
            return {
              cwd: previewInput.cwd,
              generatedAt: yield* DateTime.now,
              sources: [],
              ...(input.totalUnscopedFiles !== undefined
                ? { totalUnscopedFiles: input.totalUnscopedFiles }
                : {}),
            };
          }),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        worktreesDirectory: input.worktreesDirectory ?? "",
        previousWorktreesDirectories: [...(input.previousWorktreesDirectories ?? [])],
        ...input.settingsOverrides,
      }),
    ),
    Layer.provide(ServerConfig.layerTest(input.workspaceRoot, input.baseDir)),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("ReviewService", () => {
  it.effect("rejects diff preview cwd outside the configured workspace roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const error = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
      }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, detectCalls })));

      assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      assert.strictEqual(error.operation, "ReviewService.getDiffPreview");
      assert.match(
        "detail" in error ? error.detail : "",
        /must stay within the configured workspace root/,
      );
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows previous custom worktree locations but never a filesystem root", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const previous = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-old-worktrees-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });

      const result = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: previous });
      }).pipe(
        Effect.provide(
          layer({
            workspaceRoot,
            baseDir,
            worktreesDirectory: "/",
            previousWorktreesDirectories: [previous],
          }),
        ),
      );
      assert.strictEqual(result.cwd, previous);

      const worktreesDirectories = ["/"];
      if (symlinksSupported) {
        const rootLink = `${baseDir}/root-link`;
        yield* fs.symlink("/", rootLink);
        worktreesDirectories.push(rootLink);
      }
      for (const worktreesDirectory of worktreesDirectories) {
        const error = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, worktreesDirectory })));
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows registered project roots outside the server cwd", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const projectChild = `${projectRoot}/packages/app`;
      yield* fs.makeDirectory(projectChild, { recursive: true });
      const sibling = `${projectRoot}-sibling`;
      yield* fs.makeDirectory(sibling);
      yield* Effect.addFinalizer(() => fs.remove(sibling, { recursive: true }).pipe(Effect.ignore));

      const review = (cwd: string, projectRoots: ReadonlyArray<string> | "unavailable") =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, projectRoots })));

      assert.strictEqual((yield* review(projectRoot, [projectRoot])).cwd, projectRoot);
      assert.strictEqual((yield* review(projectChild, [projectRoot])).cwd, projectChild);
      const dottedChild = `${projectRoot}/..feature`;
      yield* fs.makeDirectory(dottedChild);
      assert.strictEqual((yield* review(dottedChild, [projectRoot])).cwd, dottedChild);
      for (const [cwd, projectRoots] of [
        [sibling, [projectRoot]],
        [projectRoot, []],
        [projectRoot, "unavailable"],
      ] as const) {
        const error = yield* review(cwd, projectRoots).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows the worktree a thread is bound to, and nothing else outside the project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const project = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const bound = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-bound-" });
      const deleted = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-deleted-" });
      const unbound = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-unbound-" });
      const claimed = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-claimed-" });
      yield* fs.makeDirectory(`${bound}/sub`);

      const review = (cwd: string) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              projectRoots: [project],
              gitWorktrees: [project, bound, deleted],
              threadWorktrees: [
                { worktreePath: bound },
                { worktreePath: claimed },
                { worktreePath: deleted, deleted: true },
                { worktreePath: "t3-review-relative" },
                { worktreePath: "/" },
              ],
            }),
          ),
        );

      for (const cwd of [bound, `${bound}/sub`]) {
        assert.strictEqual((yield* review(cwd)).cwd, cwd);
      }
      for (const cwd of [deleted, unbound, claimed, `${process.cwd()}/t3-review-relative`]) {
        const error = yield* review(cwd).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Windows without Developer Mode or elevation cannot create directory symlinks.
  it.effect.skipIf(!symlinksSupported)(
    "allows a thread's worktree linked from a managed folder to a checkout elsewhere",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
        const managed = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-worktrees-" }),
        );
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-checkout-" });
        yield* fs.symlink(checkout, `${managed}/feature`);

        const result = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: checkout });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              worktreesDirectory: managed,
              threadWorktrees: [{ worktreePath: `${managed}/feature` }],
            }),
          ),
        );
        assert.strictEqual(result.cwd, checkout);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows roots from the project's additionalWorkspaceRoots setting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const extraRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-extra-" });
      const envRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-envroot-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
      const extraChild = `${extraRoot}/packages/lib`;
      yield* fs.makeDirectory(extraChild, { recursive: true });

      const review = (
        cwd: string,
        settingsOverrides?: Parameters<typeof layer>[0]["settingsOverrides"],
      ) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              projectRoots: [projectRoot],
              settingsOverrides,
            }),
          ),
        );

      // A project override grants that project's extra root, children included.
      const projectRoots = {
        "project-0": { additionalWorkspaceRoots: [extraRoot] },
      };
      assert.strictEqual(
        (yield* review(extraRoot, { projectSettingsOverrides: projectRoots })).cwd,
        extraRoot,
      );
      assert.strictEqual(
        (yield* review(extraChild, { projectSettingsOverrides: projectRoots })).cwd,
        extraChild,
      );

      // The environment default grants it too, and unconfigured or relative entries do not.
      assert.strictEqual(
        (yield* review(envRoot, { additionalWorkspaceRoots: [envRoot, "relative/extra"] })).cwd,
        envRoot,
      );
      for (const settingsOverrides of [
        undefined,
        { additionalWorkspaceRoots: [envRoot] },
        { projectSettingsOverrides: projectRoots },
        { projectSettingsOverrides: { "project-0": { additionalWorkspaceRoots: ["relative"] } } },
      ] as const) {
        const error = yield* review(outsideRoot, settingsOverrides).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects unsafe scoped diff paths before running VCS detection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];
      const diffPreviewCalls: Array<ReviewDiffPreviewInput> = [];

      const unsafePaths = [
        "/etc/passwd",
        "C:\\Windows\\System32\\drivers\\etc\\hosts",
        "../outside.ts",
        "apps/server/../../secret.ts",
        "./whole-repo.ts",
        ".",
        "apps//double-slash.ts",
        "apps/trailing-slash/",
        ":(exclude)apps/server/src/index.ts",
        "apps/server/src/\0nul.ts",
        "apps/server/src/line\nbreak.ts",
      ];

      for (const badPath of unsafePaths) {
        const error = yield* Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service
            .getDiffPreview({
              cwd: workspaceRoot,
              paths: [badPath as typeof TrimmedNonEmptyString.Type],
            })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              detectCalls,
              detectGitRepo: true,
              diffPreviewCalls,
            }),
          ),
        );

        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
        assert.strictEqual(error.operation, "ReviewService.getDiffPreview");
      }

      assert.deepStrictEqual(detectCalls, []);
      assert.deepStrictEqual(diffPreviewCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("normalizes and deduplicates scoped diff paths before forwarding to GitVcsDriver", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const diffPreviewCalls: Array<ReviewDiffPreviewInput> = [];

      const result = yield* Effect.gen(function* () {
        const service = yield* ReviewService.ReviewService;
        return yield* service.getDiffPreview({
          cwd: workspaceRoot,
          paths: [
            TrimmedNonEmptyString.make("apps\\server\\src\\review\\ReviewService.ts"),
            TrimmedNonEmptyString.make("apps/server/src/review/ReviewService.ts"),
            TrimmedNonEmptyString.make("packages\\contracts\\src\\review.ts"),
          ],
        });
      }).pipe(
        Effect.provide(
          layer({
            workspaceRoot,
            baseDir,
            detectGitRepo: true,
            diffPreviewCalls,
            totalUnscopedFiles: 4,
          }),
        ),
      );

      assert.strictEqual(result.totalUnscopedFiles, 4);
      assert.strictEqual(diffPreviewCalls.length, 1);
      assert.deepStrictEqual(diffPreviewCalls[0]?.paths, [
        "apps/server/src/review/ReviewService.ts",
        "packages/contracts/src/review.ts",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
