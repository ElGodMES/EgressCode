import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ProjectId, TrimmedNonEmptyString } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ReviewVerificationService from "./ReviewVerificationService.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type InspectableChildCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<unknown>;
  readonly options?: {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly extendEnv?: boolean;
    readonly shell?: boolean | string;
  };
};

interface RecordedSpawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: Record<string, string | undefined> | undefined;
  readonly extendEnv: boolean | undefined;
}

function inspectChildCommand(command: ChildProcess.StandardCommand): RecordedSpawn {
  const raw = command as unknown as InspectableChildCommand;
  return {
    command: raw.command,
    args: raw.args.map(String),
    cwd: raw.options?.cwd,
    env: raw.options?.env,
    extendEnv: raw.options?.extendEnv,
  };
}

function encodeUtf16LeWithBom(text: string): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes[0] = 0xff;
  bytes[1] = 0xfe;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    bytes[2 + index * 2] = code & 0xff;
    bytes[2 + index * 2 + 1] = code >> 8;
  }
  return bytes;
}

function makeStaticHandle(options: {
  readonly exitCode: number;
  readonly stdout?: string | Uint8Array;
  readonly stderr?: string | Uint8Array;
}) {
  const toStream = (payload: string | Uint8Array | undefined) => {
    if (payload === undefined) return Stream.empty;
    if (typeof payload === "string") return Stream.encodeText(Stream.make(payload));
    return Stream.make(payload);
  };
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(101),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(options.exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: toStream(options.stdout),
    stderr: toStream(options.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeTestLayer(input: {
  readonly workspaceRoot: string;
  readonly baseDir: string;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly changedFiles?: ReadonlyArray<string>;
  readonly worktreeRoot?: string | null;
  readonly hostEnv?: NodeJS.ProcessEnv;
}) {
  return ReviewVerificationService.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.Environment, input.hostEnv ?? { PATH: "/usr/bin" })),
    Layer.provide(KnownWorkspaces.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () =>
          Effect.succeed([
            {
              id: ProjectId.make("project-0"),
              title: "Project 0",
              workspaceRoot: input.workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ]),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        listWorktreePaths: () => Effect.succeed([input.workspaceRoot]),
        listReviewChangedPaths: () =>
          Effect.succeed({
            worktreeRoot:
              input.worktreeRoot === undefined ? input.workspaceRoot : input.worktreeRoot,
            files: input.changedFiles ?? [],
          }),
      }),
    ),
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.spawner)),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        worktreesDirectory: "",
        previousWorktreesDirectories: [],
      }),
    ),
    Layer.provide(ServerConfig.layerTest(input.workspaceRoot, input.baseDir)),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("ReviewVerificationService", () => {
  it.effect("rejects verification outside workspace roots and rejects unsafe paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-ws-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-outside-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-base-" });
      const spawns: Array<RecordedSpawn> = [];

      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          spawns.push(inspectChildCommand(command));
        }
        return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
      });

      const testLayer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner,
      });

      const outsideError = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* service
          .verifyDiff({
            runId: TrimmedNonEmptyString.make("run-outside"),
            cwd: TrimmedNonEmptyString.make(outsideRoot),
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(testLayer));

      assert.strictEqual(outsideError._tag, "ReviewVerificationError");
      assert.match(outsideError.detail, /must stay within the configured workspace root/);

      for (const badPath of [
        "/etc/passwd",
        "C:\\Windows\\win.ini",
        "../secret.ts",
        "apps/app/../../secret.ts",
        ":(exclude)apps/app/src/index.ts",
        "apps/app/src/\0bad.ts",
      ]) {
        const pathError = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service
            .verifyDiff({
              runId: TrimmedNonEmptyString.make("run-bad-path"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: [badPath as typeof TrimmedNonEmptyString.Type],
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(testLayer));

        assert.strictEqual(pathError._tag, "ReviewVerificationError");
        assert.match(pathError.detail, /Invalid scoped verification path/);
      }

      assert.deepStrictEqual(spawns, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "partitions out-of-scope baseline errors from pinned files and sanitizes spawned process env",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-scoped-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-base-" });

        const appSrcDir = path.join(workspaceRoot, "apps", "app", "src");
        yield* fs.makeDirectory(appSrcDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "package.json"),
          encodeJson({
            name: "@acme/app",
            scripts: { typecheck: "tsc --noEmit", test: "vitest run" },
          }),
        );
        yield* fs.writeFileString(path.join(appSrcDir, "inScope.ts"), "export const x = 1;\n");
        yield* fs.writeFileString(
          path.join(appSrcDir, "inScope.test.ts"),
          "export const testOk = true;\n",
        );
        yield* fs.writeFileString(
          path.join(appSrcDir, "baselineBroken.ts"),
          "export const broken: string = 123;\n",
        );

        const spawns: Array<RecordedSpawn> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
          }
          const inspected = inspectChildCommand(command);
          spawns.push(inspected);
          const joinedArgs = [inspected.command, ...inspected.args].join(" ");
          if (joinedArgs.includes("typecheck")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 2,
                stdout:
                  "src/baselineBroken.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.\n",
              }),
            );
          }
          if (joinedArgs.includes("lint")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 1,
                stdout: encodeJson({
                  diagnostics: [
                    {
                      filename: "apps/app/src/baselineBroken.ts",
                      severity: "error",
                      code: "eslint(no-unused-vars)",
                      message: "Baseline lint error outside scope",
                      labels: [{ span: { line: 1, column: 14 } }],
                    },
                    {
                      filename: "apps/app/src/inScope.ts",
                      severity: "warning",
                      code: "oxc(prefer-const)",
                      message: "In-scope lint warning",
                      labels: [{ span: { line: 1, column: 7 } }],
                    },
                  ],
                }),
              }),
            );
          }
          return Effect.succeed(
            makeStaticHandle({
              exitCode: 0,
              stdout: " ✓ apps/app/src/inScope.test.ts (1 test)\n",
            }),
          );
        });

        const result = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff({
            runId: TrimmedNonEmptyString.make("run-scoped-pass"),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            paths: [TrimmedNonEmptyString.make("apps\\app\\src\\inScope.ts")],
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot,
              baseDir,
              spawner,
              hostEnv: {
                PATH: "/usr/bin",
                OPENAI_API_KEY: "sk-test-secret-should-not-leak",
                ECCODE_AUTH_TOKEN: "ec-secret-token",
                T3_INTERNAL_SECRET: "t3-secret-token",
                GIT_INDEX_FILE: "/tmp/leaked-git-index",
                ELECTRON_RUN_AS_NODE: "1",
              },
            }),
          ),
        );

        assert.strictEqual(result.status, "passed");
        const typecheckGate = result.checks.find((check) => check.source === "typecheck")!;
        assert.strictEqual(typecheckGate.status, "passed");
        assert.strictEqual(typecheckGate.errorCount, 0);
        assert.strictEqual(typecheckGate.outOfScopeErrorCount, 1);

        const lintGate = result.checks.find((check) => check.source === "lint")!;
        assert.strictEqual(lintGate.status, "passed");
        assert.strictEqual(lintGate.errorCount, 0);
        assert.strictEqual(lintGate.warningCount, 1);
        assert.strictEqual(lintGate.outOfScopeErrorCount, 1);

        const testGate = result.checks.find((check) => check.source === "test")!;
        assert.strictEqual(testGate.status, "passed");
        assert.strictEqual(testGate.errorCount, 0);

        assert.strictEqual(result.diagnostics.length, 1);
        assert.strictEqual(result.diagnostics[0]?.file, "apps/app/src/inScope.ts");
        assert.strictEqual(result.diagnostics[0]?.severity, "warning");

        assert.isAbove(spawns.length, 0);
        for (const spawn of spawns) {
          assert.strictEqual(spawn.extendEnv, false);
          assert.isUndefined(spawn.env?.OPENAI_API_KEY);
          assert.isUndefined(spawn.env?.ECCODE_AUTH_TOKEN);
          assert.isUndefined(spawn.env?.T3_INTERNAL_SECRET);
          assert.isUndefined(spawn.env?.GIT_INDEX_FILE);
          assert.isUndefined(spawn.env?.ELECTRON_RUN_AS_NODE);
          assert.strictEqual(spawn.env?.PYTHONUTF8, "1");
          assert.strictEqual(spawn.env?.LC_ALL, "C.UTF-8");
          assert.strictEqual(spawn.env?.CI, "1");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves UTF-8 and UTF-16LE non-ASCII diagnostics across TypeScript, Vitest, Cargo, and verifyCmd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-utf8-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-base-" });

        const appSrcDir = path.join(workspaceRoot, "apps", "app", "src");
        const cargoSrcDir = path.join(workspaceRoot, "crates", "core", "src");
        yield* fs.makeDirectory(appSrcDir, { recursive: true });
        yield* fs.makeDirectory(cargoSrcDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "package.json"),
          encodeJson({
            name: "@acme/app",
            scripts: { typecheck: "tsc --noEmit", test: "vitest run" },
          }),
        );
        yield* fs.writeFileString(path.join(appSrcDir, "arrow.ts"), "export const v = 1;\n");
        yield* fs.writeFileString(path.join(appSrcDir, "arrow.test.ts"), "export const t = 1;\n");
        yield* fs.writeFileString(
          path.join(workspaceRoot, "crates", "core", "Cargo.toml"),
          '[package]\nname = "core"\nversion = "0.1.0"\n',
        );
        yield* fs.writeFileString(path.join(cargoSrcDir, "lib.rs"), "pub fn broken() {}\n");

        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
          }
          const inspected = inspectChildCommand(command);
          const joined = [inspected.command, ...inspected.args].join(" ");
          if (joined.includes("typecheck")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 2,
                stdout: encodeUtf16LeWithBom(
                  "src/arrow.ts(4,9): error TS2322: Expected “alpha” → “beta”\r\n",
                ),
              }),
            );
          }
          if (joined.includes("lint")) {
            return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" }));
          }
          if (joined.includes("test") && joined.includes("arrow.test.ts")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 1,
                stdout: [
                  " ✗ apps/app/src/arrow.test.ts > formats “alpha” → “beta”",
                  "   AssertionError: expected “alpha” → “gamma”",
                  "    ❯ apps/app/src/arrow.test.ts:12:7",
                ].join("\n"),
              }),
            );
          }
          if (joined.includes("cargo")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 101,
                stdout: encodeJson({
                  reason: "compiler-message",
                  message: {
                    level: "error",
                    code: { code: "E0308" },
                    message: "mismatched types: expected `u32`, found `&str` (“→”)",
                    spans: [
                      {
                        file_name: "src/lib.rs",
                        is_primary: true,
                        line_start: 3,
                        column_start: 12,
                      },
                    ],
                  },
                }),
              }),
            );
          }
          return Effect.succeed(
            makeStaticHandle({
              exitCode: 1,
              stderr: "Custom task gate failed on invariant “Δ → 0”\n",
            }),
          );
        });

        const result = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff({
            runId: TrimmedNonEmptyString.make("run-utf8-fail"),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            paths: [
              TrimmedNonEmptyString.make("apps/app/src/arrow.ts"),
              TrimmedNonEmptyString.make("crates/core/src/lib.rs"),
            ],
            verifyCmd: TrimmedNonEmptyString.make("echo custom-verify"),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot,
              baseDir,
              spawner,
            }),
          ),
        );

        assert.strictEqual(result.status, "failed");
        assert.deepStrictEqual(
          result.checks.map((check) => [check.source, check.status]),
          [
            ["typecheck", "failed"],
            ["lint", "passed"],
            ["test", "failed"],
            ["cargo", "failed"],
            ["verify_cmd", "failed"],
          ],
        );

        const tsDiag = result.diagnostics.find((diag) => diag.source === "typecheck")!;
        assert.strictEqual(tsDiag.file, "apps/app/src/arrow.ts");
        assert.strictEqual(tsDiag.line, 4);
        assert.strictEqual(tsDiag.column, 9);
        assert.strictEqual(tsDiag.code, "TS2322");
        assert.include(tsDiag.message, "Expected “alpha” → “beta”");

        const testDiag = result.diagnostics.find((diag) => diag.source === "test")!;
        assert.strictEqual(testDiag.file, "apps/app/src/arrow.test.ts");
        assert.strictEqual(testDiag.line, 12);
        assert.include(testDiag.message, "“alpha” → “beta”");

        const cargoDiag = result.diagnostics.find((diag) => diag.source === "cargo")!;
        assert.strictEqual(cargoDiag.file, "crates/core/src/lib.rs");
        assert.strictEqual(cargoDiag.code, "E0308");
        assert.include(cargoDiag.message, "“→”");

        const verifyCmdDiag = result.diagnostics.find((diag) => diag.source === "verify_cmd")!;
        assert.include(verifyCmdDiag.message, "“Δ → 0”");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "interrupts in-flight verification fibers and kills spawned child processes immediately on cancelVerifyDiff",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-cancel-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-base-" });

        const appSrcDir = path.join(workspaceRoot, "apps", "app", "src");
        yield* fs.makeDirectory(appSrcDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "package.json"),
          encodeJson({
            name: "@acme/app",
            scripts: { typecheck: "tsc --noEmit" },
          }),
        );
        yield* fs.writeFileString(path.join(appSrcDir, "cancelMe.ts"), "export const ok = 1;\n");

        const lintSpawned = yield* Deferred.make<void>();
        const neverExits = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const killObserved = yield* Deferred.make<void>();

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              return makeStaticHandle({ exitCode: 0 });
            }
            const inspected = inspectChildCommand(command);
            const joined = [inspected.command, ...inspected.args].join(" ");
            if (joined.includes("typecheck")) {
              return makeStaticHandle({ exitCode: 0 });
            }
            yield* Effect.addFinalizer(() => Deferred.succeed(killObserved, undefined));
            yield* Deferred.succeed(lintSpawned, undefined);
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999),
              exitCode: Deferred.await(neverExits),
              isRunning: Effect.succeed(true),
              kill: () => Deferred.succeed(killObserved, undefined).pipe(Effect.asVoid),
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.never,
              stderr: Stream.never,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const [verifyResult, firstCancel, secondCancel] = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const runId = TrimmedNonEmptyString.make("run-cancel-1");

          const verifyFiber = yield* Effect.forkChild(
            service.verifyDiff({
              runId,
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: [TrimmedNonEmptyString.make("apps/app/src/cancelMe.ts")],
            }),
          );

          yield* Deferred.await(lintSpawned);
          const cancelOutcome = yield* service.cancelVerifyDiff({ runId });
          yield* Deferred.await(killObserved);
          const finalVerify = yield* Fiber.join(verifyFiber);
          const repeatCancel = yield* service.cancelVerifyDiff({ runId });
          return [finalVerify, cancelOutcome, repeatCancel] as const;
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot,
              baseDir,
              spawner,
            }),
          ),
        );

        assert.deepStrictEqual(firstCancel, {
          runId: TrimmedNonEmptyString.make("run-cancel-1"),
          cancelled: true,
        });
        assert.deepStrictEqual(secondCancel, {
          runId: TrimmedNonEmptyString.make("run-cancel-1"),
          cancelled: false,
        });
        assert.strictEqual(verifyResult.status, "cancelled");
        assert.deepStrictEqual(
          verifyResult.checks.map((check) => [check.source, check.status]),
          [
            ["typecheck", "passed"],
            ["lint", "cancelled"],
          ],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
