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
import { ProjectId, ScopedVerifyMode, TrimmedNonEmptyString } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { SpawnExecutableResolution } from "@egresscode/shared/shell";

import { ACP_INLINE_CAP_BYTES } from "../mcp/acpCallers.ts";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ReviewVerificationService from "./ReviewVerificationService.ts";
import {
  paginateAndCapScopedVerifyResult,
  parseScopedCheckChangedOutput,
  parseScopedTypecheckOutput,
  parseScopedVitestOutput,
} from "./scopedVerify.ts";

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
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-ws-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-outside-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-base-" });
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
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-scoped-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-base-" });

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
                EC_INTERNAL_SECRET: "ec-secret-token",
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
          assert.isUndefined(spawn.env?.EC_INTERNAL_SECRET);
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
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-utf8-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-base-" });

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
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-cancel-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-base-" });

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

  it.effect(
    "verify mode=test captures verbatim test names, file:line, assertion diffs, counts, and sanitized env",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-scoped-verify-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-scoped-verify-base-" });
        const spawns: Array<RecordedSpawn> = [];

        const vitestOutput = [
          " × apps/server/src/math.test.ts > math > adds numbers 4ms",
          "   → expected 3 to be 4",
          "",
          "⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯",
          "",
          " FAIL  apps/server/src/math.test.ts > math > adds numbers",
          "AssertionError: expected 3 to be 4 // Object.is equality",
          "",
          "- Expected",
          "+ Received",
          "",
          "- 4",
          "+ 3",
          "",
          " ❯ apps/server/src/math.test.ts:12:15",
          "    10|   it('adds numbers', () => {",
          "    11|     expect(add(1, 2)).toBe(4);",
          "      |               ^",
          "    12|   });",
          "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯",
          "",
          " FAIL  |ec| apps/server/src/math.test.ts > math > formats object",
          "AssertionError: expected { a: 1 } to deeply equal { a: 2 }",
          "",
          "- Expected",
          "+ Received",
          "",
          "  {",
          '-   "a": 2,',
          '+   "a": 1,',
          "  }",
          "",
          " ❯ apps/server/src/math.test.ts:24:19",
          "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯",
          "",
          " Test Files  1 failed (1)",
          "      Tests  2 failed | 5 passed | 1 skipped (8)",
        ].join("\n");

        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            spawns.push(inspectChildCommand(command));
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 1, stdout: vitestOutput }));
        });

        const testHostEnv = {
          PATH: "/usr/bin",
          ECCODE_INTERNAL_SECRET: "strip-me",
          OPENAI_API_KEY: "strip-me-too",
          SAFE_FLAG: "keep-me",
        };
        const result = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify({
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/server/src/math.test.ts")],
            testName: TrimmedNonEmptyString.make("math"),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot,
              baseDir,
              spawner,
              hostEnv: testHostEnv,
            }),
          ),
          Effect.provideService(HostProcess.Environment, testHostEnv),
          Effect.provideService(HostProcess.Platform, "linux"),
        );

        assert.strictEqual(spawns.length, 1);
        assert.strictEqual(spawns[0]?.command, "vp");
        assert.deepStrictEqual(spawns[0]?.args, [
          "test",
          "run",
          "-t",
          "math",
          "apps/server/src/math.test.ts",
        ]);
        assert.strictEqual(spawns[0]?.extendEnv, false);
        assert.strictEqual(spawns[0]?.env?.ECCODE_INTERNAL_SECRET, undefined);
        assert.strictEqual(spawns[0]?.env?.OPENAI_API_KEY, undefined);
        assert.strictEqual(spawns[0]?.env?.SAFE_FLAG, "keep-me");

        assert.strictEqual(result.passed, false);
        assert.strictEqual(result.exitCode, 1);
        assert.strictEqual(result.truncated, false);
        assert.strictEqual(result.continuationHint, undefined);
        assert.deepStrictEqual(result.counts, {
          total: 8,
          passed: 5,
          failed: 2,
          skipped: 1,
          errors: 2,
          warnings: 0,
        });
        assert.strictEqual(result.failures.length, 2);
        assert.deepStrictEqual(result.failures[0], {
          testName: "math > adds numbers",
          file: "apps/server/src/math.test.ts",
          line: 12,
          column: 15,
          message: "AssertionError: expected 3 to be 4 // Object.is equality",
          assertionDiff: "- Expected\n+ Received\n\n- 4\n+ 3",
        });
        assert.deepStrictEqual(result.failures[1], {
          testName: "math > formats object",
          file: "apps/server/src/math.test.ts",
          line: 24,
          column: 19,
          message: "AssertionError: expected { a: 1 } to deeply equal { a: 2 }",
          assertionDiff: '- Expected\n+ Received\n\n  {\n-   "a": 2,\n+   "a": 1,\n  }',
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("verify resolves Windows node_modules/.bin/vp.cmd when vp is absent from PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-win-vp-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-win-vp-base-" });
      const spawns: Array<RecordedSpawn> = [];
      const expectedShim = `${workspaceRoot}\\node_modules\\.bin\\vp.cmd`;

      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          spawns.push(inspectChildCommand(command));
        }
        return Effect.succeed(
          makeStaticHandle({
            exitCode: 0,
            stdout: " Test Files  1 passed (1)\n      Tests  3 passed (3)\n",
          }),
        );
      });

      const result = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* service.verify({
          mode: "test",
          cwd: TrimmedNonEmptyString.make(workspaceRoot),
          files: [TrimmedNonEmptyString.make("apps/server/src/ok.test.ts")],
        });
      }).pipe(
        Effect.provide(
          makeTestLayer({
            workspaceRoot,
            baseDir,
            spawner,
            hostEnv: { PATH: "C:\\Windows\\System32" },
          }),
        ),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(SpawnExecutableResolution, (command) =>
          command.toLowerCase().endsWith("\\node_modules\\.bin\\vp.cmd") ? expectedShim : undefined,
        ),
      );

      assert.strictEqual(result.passed, true);
      assert.deepStrictEqual(result.counts, {
        total: 3,
        passed: 3,
        failed: 0,
        skipped: 0,
        errors: 0,
        warnings: 0,
      });
      assert.strictEqual(spawns.length, 1);
      assert.include(spawns[0]!.command, "vp.cmd");
      assert.include(spawns[0]!.command, "apps/server/src/ok.test.ts");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verify supports typecheck, lint, and check_changed modes with verbatim diagnostics",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-modes-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-modes-base-" });
        const appSrcDir = path.join(workspaceRoot, "apps", "app", "src");
        yield* fs.makeDirectory(appSrcDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "package.json"),
          encodeJson({ name: "@acme/app", scripts: { typecheck: "tsc --noEmit" } }),
        );
        yield* fs.writeFileString(path.join(appSrcDir, "a.ts"), "export const a: number = 'x';\n");

        const spawns: Array<RecordedSpawn> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
          }
          const inspected = inspectChildCommand(command);
          spawns.push(inspected);
          const joined = [inspected.command, ...inspected.args].join(" ");
          if (joined.includes("run typecheck")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 2,
                stdout:
                  "src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n",
              }),
            );
          }
          if (joined.includes("lint --format json")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 1,
                stdout: encodeJson({
                  diagnostics: [
                    {
                      filename: "apps/app/src/a.ts",
                      severity: "error",
                      code: "eslint(no-console)",
                      message: "Unexpected console statement.",
                      labels: [{ span: { line: 3, column: 2 } }],
                    },
                    {
                      filename: "apps/app/src/a.ts",
                      severity: "warning",
                      code: "eslint(no-unused-vars)",
                      message: "Unused var.",
                      labels: [{ span: { line: 4, column: 1 } }],
                    },
                  ],
                }),
              }),
            );
          }
          return Effect.succeed(
            makeStaticHandle({
              exitCode: 1,
              stderr: "Format check failed for apps/app/src/a.ts\n",
            }),
          );
        });

        const layer = makeTestLayer({ workspaceRoot, baseDir, spawner });
        const [tcResult, lintResult, changedResult] = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const tc = yield* service.verify({
            mode: "typecheck",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/app/src/a.ts")],
          });
          const lint = yield* service.verify({
            mode: "lint",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/app/src/a.ts")],
          });
          const changed = yield* service.verify({
            mode: "check_changed",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
          });
          return [tc, lint, changed] as const;
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(tcResult.passed, false);
        assert.strictEqual(tcResult.counts.errors, 1);
        assert.deepStrictEqual(tcResult.failures[0], {
          file: "apps/app/src/a.ts",
          line: 1,
          column: 14,
          code: "TS2322",
          message: "Type 'string' is not assignable to type 'number'.",
        });

        assert.strictEqual(lintResult.passed, false);
        assert.strictEqual(lintResult.counts.errors, 1);
        assert.strictEqual(lintResult.counts.warnings, 1);
        assert.deepStrictEqual(lintResult.failures[0], {
          file: "apps/app/src/a.ts",
          line: 3,
          column: 2,
          code: "eslint(no-console)",
          message: "Unexpected console statement.",
        });

        assert.strictEqual(changedResult.passed, false);
        assert.strictEqual(changedResult.command, "vp run check:changed");
        assert.strictEqual(changedResult.counts.errors, 1);
        assert.include(changedResult.failures[0]?.message ?? "", "Format check failed");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verify enforces inline cap with cursor pagination and clips oversized diffs safely",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-cap-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-cap-base-" });

        const manyFailuresOutput = [
          "⎯⎯⎯⎯⎯⎯ Failed Tests 20 ⎯⎯⎯⎯⎯⎯",
          ...Array.from({ length: 20 }, (_, index) =>
            [
              ` FAIL  apps/server/src/big.test.ts > suite > failing test ${index + 1}`,
              `AssertionError: expected payload ${index + 1} to match`,
              "- Expected",
              "+ Received",
              `- ${"E".repeat(450)}`,
              `+ ${"R".repeat(450)}`,
              ` ❯ apps/server/src/big.test.ts:${index + 10}:5`,
              `⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[${index + 1}/20]⎯`,
            ].join("\n"),
          ),
          "      Tests  20 failed (20)",
        ].join("\n");

        const giantDiffOutput = [
          " FAIL  apps/server/src/giant.test.ts > giant > huge diff",
          "AssertionError: snapshot mismatch",
          "- Expected",
          "+ Received",
          `- ${"🚀".repeat(5_000)}`,
          `+ ${"🔥".repeat(5_000)}`,
          " ❯ apps/server/src/giant.test.ts:5:3",
          "      Tests  1 failed (1)",
        ].join("\n");

        const spawner = ChildProcessSpawner.make((command) => {
          const joined = ChildProcess.isStandardCommand(command)
            ? inspectChildCommand(command).args.join(" ")
            : "";
          return Effect.succeed(
            makeStaticHandle({
              exitCode: 1,
              stdout: joined.includes("giant.test.ts") ? giantDiffOutput : manyFailuresOutput,
            }),
          );
        });

        const layer = makeTestLayer({ workspaceRoot, baseDir, spawner });
        const collectedNames: Array<string> = [];

        yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          let cursor: typeof TrimmedNonEmptyString.Type | undefined;
          let pages = 0;

          while (pages < 10) {
            pages += 1;
            const page = yield* service.verify({
              mode: "test",
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/server/src/big.test.ts")],
              ...(cursor !== undefined ? { cursor } : {}),
              maxBytes: ACP_INLINE_CAP_BYTES,
            });
            assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), ACP_INLINE_CAP_BYTES);
            for (const failure of page.failures) {
              collectedNames.push(failure.testName ?? "");
            }
            if (!page.truncated) {
              assert.strictEqual(page.continuationHint, undefined);
              break;
            }
            const nextMatch = /cursor="(\d+)"/.exec(page.continuationHint ?? "");
            assert.isNotNull(nextMatch);
            cursor = TrimmedNonEmptyString.make(nextMatch![1]!);
          }

          const giantPage = yield* service.verify({
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/server/src/giant.test.ts")],
            maxBytes: ACP_INLINE_CAP_BYTES,
          });
          assert.isAtMost(
            Buffer.byteLength(JSON.stringify(giantPage), "utf8"),
            ACP_INLINE_CAP_BYTES,
          );
          assert.strictEqual(giantPage.truncated, true);
          assert.strictEqual(giantPage.failures.length, 1);
          assert.include(giantPage.failures[0]?.assertionDiff ?? "", "... [truncated]");
          assert.isDefined(giantPage.continuationHint);
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(collectedNames.length, 20);
        assert.strictEqual(collectedNames[0], "suite > failing test 1");
        assert.strictEqual(collectedNames[19], "suite > failing test 20");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("verify rejects unsafe files, flag injection, bad cursor, and invalid testName", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-bad-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-bad-base-" });
      const spawns: Array<RecordedSpawn> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          spawns.push(inspectChildCommand(command));
        }
        return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
      });
      const layer = makeTestLayer({ workspaceRoot, baseDir, spawner });

      yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;

        const flagErr = yield* service
          .verify({
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("--config=evil.ts")],
          })
          .pipe(Effect.flip);
        assert.strictEqual(flagErr.operation, "ReviewVerificationService.verify.invalidInput");

        const traversalErr = yield* service
          .verify({
            mode: "lint",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("../secret.ts")],
          })
          .pipe(Effect.flip);
        assert.strictEqual(traversalErr.operation, "ReviewVerificationService.verify.invalidInput");

        const cursorErr = yield* service
          .verify({
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            cursor: TrimmedNonEmptyString.make("not-a-number"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(cursorErr.operation, "ReviewVerificationService.verify.invalidInput");

        const testNameModeErr = yield* service
          .verify({
            mode: ScopedVerifyMode.literals[1],
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            testName: TrimmedNonEmptyString.make("foo"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(
          testNameModeErr.operation,
          "ReviewVerificationService.verify.invalidInput",
        );
      }).pipe(Effect.provide(layer));

      assert.strictEqual(spawns.length, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "parses Vitest 5 unpiped workspace badges end-to-end without falling back to verbatimFailureTail",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-vitest5-badge-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-vitest5-badge-base-" });

        const finding1VerbatimUnicode = [
          "FAIL   ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 native fork > forks a session",
          "AssertionError: expected '/workspace' to equal 'C:\\workspace'",
          "",
          'Expected: "C:\\workspace"',
          'Received: "/workspace"',
          "",
          " ❯ src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts:3049:14",
          "",
          " Test Files  1 failed (1)",
          "      Tests  1 failed (1)",
        ].join("\n");

        const finding1VerbatimAsciiPointer = finding1VerbatimUnicode.replace(" ❯ ", " ? ");

        for (const sample of [finding1VerbatimUnicode, finding1VerbatimAsciiPointer]) {
          const parsed = parseScopedVitestOutput({
            stdout: sample,
            stderr: "",
            exitCode: 1,
            workspaceRoot,
            fallbackFile: "",
          });
          assert.deepStrictEqual(parsed.counts, {
            total: 1,
            passed: 0,
            failed: 1,
            skipped: 0,
            errors: 1,
            warnings: 0,
          });
          assert.deepStrictEqual(parsed.failures, [
            {
              file: "src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
              testName: "ClaudeAdapterV2 native fork > forks a session",
              line: 3049,
              column: 14,
              message: "AssertionError: expected '/workspace' to equal 'C:\\workspace'",
              assertionDiff: 'Expected: "C:\\workspace"\nReceived: "/workspace"',
            },
          ]);
        }

        const multiProjectVitest5Output = [
          " ×  @egresscode/web (unit)  apps/web/src/App.test.tsx > App > renders title 12ms",
          "   → expected 'Old' to be 'New'",
          " ✗  ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 native fork > forks a session 8ms",
          "",
          "⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯",
          "",
          " FAIL   @egresscode/web (unit)  apps/web/src/App.test.tsx > App > renders title",
          "AssertionError: expected 'Old' to be 'New'",
          "",
          "- Expected",
          "+ Received",
          "",
          "- New",
          "+ Old",
          "",
          " ❯ apps/web/src/App.test.tsx:18:22",
          "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯",
          "",
          " FAIL   ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 native fork > forks a session",
          "AssertionError: expected '/workspace' to equal 'C:\\workspace'",
          "",
          'Expected: "C:\\workspace"',
          'Received: "/workspace"',
          "",
          " ❯ src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts:3049:14",
          "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/3]⎯",
          "",
          " FAIL  |legacy| apps/server/src/legacy.test.ts > legacy > still parses piped tags",
          "AssertionError: expected false to be true",
          " ❯ apps/server/src/legacy.test.ts:9:5",
          "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/3]⎯",
          "",
          " Test Files  3 failed (3)",
          "      Tests  3 failed | 10 passed (13)",
        ].join("\n");

        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeStaticHandle({ exitCode: 1, stdout: multiProjectVitest5Output })),
        );
        const layer = makeTestLayer({ workspaceRoot, baseDir, spawner });

        const [testResult, checkChangedResult] = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const testMode = yield* service.verify({
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/web/src/App.test.tsx")],
          });
          const checkChangedMode = yield* service.verify({
            mode: "check_changed",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
          });
          return [testMode, checkChangedMode] as const;
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        const expectedFailures = [
          {
            file: "apps/web/src/App.test.tsx",
            testName: "App > renders title",
            line: 18,
            column: 22,
            message: "AssertionError: expected 'Old' to be 'New'",
            assertionDiff: "- Expected\n+ Received\n\n- New\n+ Old",
          },
          {
            file: "src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
            testName: "ClaudeAdapterV2 native fork > forks a session",
            line: 3049,
            column: 14,
            message: "AssertionError: expected '/workspace' to equal 'C:\\workspace'",
            assertionDiff: 'Expected: "C:\\workspace"\nReceived: "/workspace"',
          },
          {
            file: "apps/server/src/legacy.test.ts",
            testName: "legacy > still parses piped tags",
            line: 9,
            column: 5,
            message: "AssertionError: expected false to be true",
          },
        ];

        assert.strictEqual(testResult.passed, false);
        assert.deepStrictEqual(testResult.counts, {
          total: 13,
          passed: 10,
          failed: 3,
          skipped: 0,
          errors: 3,
          warnings: 0,
        });
        assert.deepStrictEqual(testResult.failures, expectedFailures);

        assert.strictEqual(checkChangedResult.passed, false);
        assert.deepStrictEqual(checkChangedResult.failures, expectedFailures);

        const directCheckChanged = parseScopedCheckChangedOutput({
          stdoutText: multiProjectVitest5Output,
          stderrText: "",
          exitCode: 1,
          workspaceRoot,
          fallbackFile: "",
        });
        assert.deepStrictEqual(directCheckChanged.failures, expectedFailures);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attaches shared error, location, and assertion diff to all grouped consecutive FAIL headers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-vitest5-group-" });

        const groupedOutput = [
          ' ×  ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":false,"title":"Check weather"} 4ms',
          ' ×  ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":true,"title":"Check weather"} 3ms',
          ' ×  ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":false} 3ms',
          "",
          ' FAIL   ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":false,"title":"Check weather"}',
          ' FAIL   ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":true,"title":"Check weather"}',
          ' FAIL   ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":false}',
          "AssertionError: expected 'Get weather' to equal null",
          "",
          "- Expected",
          "+ Received",
          "",
          "- null",
          '+ "Get weather"',
          "",
          " ❯ src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts:6279:14",
          "",
          " FAIL   ec  src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts > ClaudeAdapterV2 native fork > forks a session",
          "AssertionError: expected '/workspace' to equal 'C:\\workspace'",
          " ❯ src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts:3049:14",
          "",
          " Test Files  1 failed (1)",
          "      Tests  4 failed (4)",
        ].join("\n");

        const parsed = parseScopedVitestOutput({
          stdout: groupedOutput,
          stderr: "",
          exitCode: 1,
          workspaceRoot,
          fallbackFile: "",
        });

        assert.deepStrictEqual(parsed.counts, {
          total: 4,
          passed: 0,
          failed: 4,
          skipped: 0,
          errors: 4,
          warnings: 0,
        });
        assert.deepStrictEqual(parsed.failures, [
          {
            file: "src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
            testName:
              'ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":false,"title":"Check weather"}',
            line: 6279,
            column: 14,
            message: "AssertionError: expected 'Get weather' to equal null",
            assertionDiff: '- Expected\n+ Received\n\n- null\n+ "Get weather"',
          },
          {
            file: "src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
            testName:
              'ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":true,"title":"Check weather"}',
            line: 6279,
            column: 14,
            message: "AssertionError: expected 'Get weather' to equal null",
            assertionDiff: '- Expected\n+ Received\n\n- null\n+ "Get weather"',
          },
          {
            file: "src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
            testName:
              'ClaudeAdapterV2 background wake turns > keeps late MCP display metadata with {"isError":false}',
            line: 6279,
            column: 14,
            message: "AssertionError: expected 'Get weather' to equal null",
            assertionDiff: '- Expected\n+ Received\n\n- null\n+ "Get weather"',
          },
          {
            file: "src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
            testName: "ClaudeAdapterV2 native fork > forks a session",
            line: 3049,
            column: 14,
            message: "AssertionError: expected '/workspace' to equal 'C:\\workspace'",
          },
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verify typecheck with files runs only the owning package without reverse-dependent fan-out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tc-direct-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tc-direct-base-" });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          'packages:\n  - "apps/*"\n  - "evals"\n  - "scripts"\n',
        );
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server", "src"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(workspaceRoot, "evals"), { recursive: true });
        yield* fs.makeDirectory(path.join(workspaceRoot, "scripts"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "package.json"),
          encodeJson({ name: "ec", scripts: { typecheck: "effect-tsgo tsrs --noEmit" } }),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "evals", "package.json"),
          encodeJson({
            name: "@egresscode/evals",
            scripts: { typecheck: "effect-tsgo tsrs --noEmit" },
            devDependencies: { ec: "workspace:*" },
          }),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "scripts", "package.json"),
          encodeJson({
            name: "@egresscode/scripts",
            scripts: { typecheck: "effect-tsgo tsrs --noEmit" },
            devDependencies: { ec: "workspace:*" },
          }),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "src", "foo.test.ts"),
          "export const ok = true;\n",
        );

        const spawns: Array<RecordedSpawn> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            spawns.push(inspectChildCommand(command));
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
        });

        const layer = makeTestLayer({ workspaceRoot, baseDir, spawner });
        const result = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify({
            mode: "typecheck",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps\\server\\src\\foo.test.ts")],
          });
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(result.passed, true);
        assert.strictEqual(spawns.length, 1);
        assert.strictEqual(spawns[0]!.cwd, path.join(workspaceRoot, "apps", "server"));
        assert.strictEqual(result.counts.targetFileErrors, 0);
        assert.strictEqual(result.counts.unrelatedErrors, 0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verify typecheck returns clean/empty for inert non-TS files without falling back to repo-wide typecheck",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tc-inert-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tc-inert-base-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "docs"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "package.json"),
          encodeJson({ name: "root", scripts: { typecheck: "vp run -r typecheck" } }),
        );
        yield* fs.writeFileString(path.join(workspaceRoot, "docs", "notes.md"), "# docs\n");

        const spawns: Array<RecordedSpawn> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            spawns.push(inspectChildCommand(command));
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 1, stderr: "should not run" }));
        });

        const layer = makeTestLayer({ workspaceRoot, baseDir, spawner });
        const result = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify({
            mode: "typecheck",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("docs/notes.md")],
          });
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(spawns.length, 0);
        assert.strictEqual(result.passed, true);
        assert.strictEqual(result.exitCode, 0);
        assert.deepStrictEqual(result.failures, []);
        assert.strictEqual(result.counts.errors, 0);
        assert.strictEqual(result.counts.targetFileErrors, 0);
        assert.strictEqual(result.counts.unrelatedErrors, 0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verify typecheck sorts target-file errors first under truncation and surfaces target vs unrelated error counts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tc-prioritize-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tc-prioritize-base-" });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          'packages:\n  - "apps/*"\n',
        );
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "server", "src"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "package.json"),
          encodeJson({ name: "ec", scripts: { typecheck: "effect-tsgo tsrs --noEmit" } }),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "server", "src", "zzz.ts"),
          "export const z: number = 'bad';\n",
        );

        const unrelatedLines = Array.from(
          { length: 40 },
          (_, index) =>
            `src/aaa${String(index).padStart(2, "0")}.ts(1,1): error TS2322: Pre-existing unrelated error #${index} with extra context padding.`,
        );
        const withTargetErrors = [
          ...unrelatedLines,
          "src\\zzz.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.",
          "src/zzz.ts(20,3): error TS2304: Cannot find name 'missingTargetSymbol'.",
        ].join("\n");
        const onlyUnrelatedMany = unrelatedLines.join("\n");
        const onlyUnrelatedFew = unrelatedLines.slice(0, 2).join("\n");

        let callIndex = 0;
        const outputs = [withTargetErrors, onlyUnrelatedMany, onlyUnrelatedFew];
        const spawner = ChildProcessSpawner.make(() => {
          const stdout = outputs[callIndex] ?? "";
          callIndex += 1;
          return Effect.succeed(makeStaticHandle({ exitCode: 2, stdout }));
        });

        const layer = makeTestLayer({ workspaceRoot, baseDir, spawner });
        const [withTargets, zeroTargetTruncated, zeroTargetUntruncated] = yield* Effect.gen(
          function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            const first = yield* service.verify({
              mode: "typecheck",
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/server/src/zzz.ts")],
              maxBytes: 1500,
            });
            const second = yield* service.verify({
              mode: "typecheck",
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/server/src/zzz.ts")],
              maxBytes: 1200,
            });
            const third = yield* service.verify({
              mode: "typecheck",
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/server/src/zzz.ts")],
            });
            return [first, second, third] as const;
          },
        ).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(withTargets.passed, false);
        assert.strictEqual(withTargets.truncated, true);
        assert.strictEqual(withTargets.counts.errors, 42);
        assert.strictEqual(withTargets.counts.targetFileErrors, 2);
        assert.strictEqual(withTargets.counts.unrelatedErrors, 40);
        assert.strictEqual(withTargets.failures[0]?.file, "apps/server/src/zzz.ts");
        assert.strictEqual(withTargets.failures[0]?.line, 10);
        assert.strictEqual(withTargets.failures[1]?.file, "apps/server/src/zzz.ts");
        assert.strictEqual(withTargets.failures[1]?.line, 20);
        assert.include(
          withTargets.continuationHint ?? "",
          "Target files: 2 error(s); unrelated package files: 40 error(s).",
        );
        assert.include(withTargets.continuationHint ?? "", 'cursor="');

        assert.strictEqual(zeroTargetTruncated.passed, false);
        assert.strictEqual(zeroTargetTruncated.truncated, true);
        assert.strictEqual(zeroTargetTruncated.counts.errors, 40);
        assert.strictEqual(zeroTargetTruncated.counts.targetFileErrors, 0);
        assert.strictEqual(zeroTargetTruncated.counts.unrelatedErrors, 40);
        assert.include(
          zeroTargetTruncated.continuationHint ?? "",
          "Target files: 0 error(s); unrelated package files: 40 error(s).",
        );

        assert.strictEqual(zeroTargetUntruncated.passed, false);
        assert.strictEqual(zeroTargetUntruncated.truncated, false);
        assert.strictEqual(zeroTargetUntruncated.counts.errors, 2);
        assert.strictEqual(zeroTargetUntruncated.counts.targetFileErrors, 0);
        assert.strictEqual(zeroTargetUntruncated.counts.unrelatedErrors, 2);
        assert.include(
          zeroTargetUntruncated.continuationHint ?? "",
          "Target files: 0 error(s); unrelated package files: 2 error(s).",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "parseScopedTypecheckOutput normalizes relative, absolute, and Windows backslash paths when partitioning",
    () =>
      Effect.sync(() => {
        const parsed = parseScopedTypecheckOutput({
          output: [
            "apps/server/src/aaa.ts(1,1): error TS2322: Unrelated error.",
            "error TS5023: Unknown compiler option '--bogus'.",
            String.raw`C:\work\repo\apps\server\src\zzz.ts(5,2): error TS2304: Target absolute error.`,
            String.raw`apps\server\src\yyy.ts(3,1): error TS2345: Target backslash error.`,
          ].join("\n"),
          stdout: "",
          stderr: "",
          exitCode: 2,
          workspaceRoot: String.raw`C:\work\repo`,
          fallbackFile: "apps/server/src/zzz.ts",
          scopedFiles: [
            String.raw`C:\work\repo\apps\server\src\zzz.ts`,
            String.raw`apps\server\src\yyy.ts`,
          ],
        });

        assert.strictEqual(parsed.counts.errors, 4);
        assert.strictEqual(parsed.counts.targetFileErrors, 3);
        assert.strictEqual(parsed.counts.unrelatedErrors, 1);
        assert.deepStrictEqual(
          parsed.failures.map((item) => item.file),
          ["", "apps/server/src/yyy.ts", "apps/server/src/zzz.ts", "apps/server/src/aaa.ts"],
        );

        const rawCapped = paginateAndCapScopedVerifyResult({
          passed: false,
          exitCode: 2,
          durationMs: 10,
          command: "[apps/server] vp run typecheck",
          counts: parsed.counts,
          allFailures: parsed.failures,
          offset: 0,
          maxBytes: 32_768,
          rawOutputTruncated: true,
        });
        assert.strictEqual(rawCapped.truncated, true);
        assert.include(
          rawCapped.continuationHint ?? "",
          "Target files: 3 error(s); unrelated package files: 1 error(s).",
        );
        assert.include(
          rawCapped.continuationHint ?? "",
          "Raw command output exceeded capture limit; counts may be incomplete.",
        );
      }),
  );
});
