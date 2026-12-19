import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  NodeId,
  ProjectId,
  type ReviewVerificationError,
  type ReviewVerifyDiffResult,
  RunId,
  ScopedVerifyMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  SpawnExecutableResolution,
  WINDOWS_POWERSHELL_UTF8_PREAMBLE,
} from "@egresscode/shared/shell";

import { ACP_INLINE_CAP_BYTES } from "../mcp/acpCallers.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SimMemoryService from "../simMemory/SimMemoryService.ts";
import {
  mutateTeamChecklist,
  readTeamChecklist,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  teamScratchpadScope,
  type TeamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import {
  findOutOfScopeChangedFiles,
  isChangedFileInChecklistScope,
  scanForbiddenDiffPatterns,
} from "./forbiddenDiffPatterns.ts";
import * as ReviewVerificationService from "./ReviewVerificationService.ts";
import {
  paginateAndCapScopedVerifyResult,
  parseScopedCheckChangedOutput,
  parseScopedTypecheckOutput,
  parseScopedVitestOutput,
} from "./scopedVerify.ts";
import { diffFindingLogTail } from "./verificationOutput.ts";

it("builds the finding log suffix without reading entries outside the tail", () => {
  const first = { file: "one.ts", line: 7, rule: "out_of_scope_file", message: "first" } as const;
  const last = { file: "two.ts", rule: "diff_evidence_incomplete", message: "last" } as const;
  assert.strictEqual(
    diffFindingLogTail([first, last], "lint output"),
    "lint output\none.ts:7 [out_of_scope_file] first\ntwo.ts [diff_evidence_incomplete] last",
  );

  const older = {
    ...first,
    get message(): string {
      throw new Error("Read finding before the retained suffix");
    },
  };
  const suffix = "x".repeat(3_999);
  assert.strictEqual(diffFindingLogTail([older, { ...last, message: "🙂" + suffix }]), suffix);
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const nonShellVerifyCommands = [
  'ec_verify(mode="test", files=["a.test.ts"])',
  'ec_verify({ mode: "test", files: ["a.test.ts"], testName: "handles (parens) && ops" })',
  'eccode.ec_verify(mode="lint") && mcp_eccode_ec_verify(mode="typecheck")',
  '`ec_verify(mode="test"); ec_verify_diff()`',
  'ec_verify {"mode":"test"}',
];
const shellCommandsMentioningVerify = [
  `node -e "console.log('ec_verify(mode=test)')"`,
  'echo "ec_verify()"',
];

describe("normalizeVerifyCmdForShell", () => {
  const normalize = ReviewVerificationService.normalizeVerifyCmdForShell;

  it("skips standalone and grouped verify tool descriptors", () => {
    for (const descriptor of [
      ...nonShellVerifyCommands,
      "`ec_verify()` + `mcp_eccode.ec_verify_diff{}` AND eccode_ec_verify(), ec_verify()",
      String.raw`ec_verify({ testName: "escaped \"quote\"; []", files: ["a.ts"] })`,
      "ec_verify();",
    ]) {
      assert.strictEqual(normalize(descriptor).kind, "skip", descriptor);
    }
  });

  it("preserves original separators between retained shell segments", () => {
    assert.deepStrictEqual(
      normalize('ec_verify() && echo "(one); &&" || ec_verify_diff()\r\necho two; ec_verify()'),
      {
        kind: "run",
        command: 'echo "(one); &&" \r\necho two',
        strippedToolCalls: true,
      },
    );
    assert.deepStrictEqual(normalize(String.raw`echo one\;ec_verify() && ec_verify()`), {
      kind: "run",
      command: String.raw`echo one\;ec_verify()`,
      strippedToolCalls: true,
    });
  });

  it("leaves shell text and malformed descriptors unchanged", () => {
    for (const command of [
      ...shellCommandsMentioningVerify,
      "  `echo ec_verify()`  ",
      "ec_verify() > log.txt",
      "ec_verify({files: [})",
      "ec_verify() and",
      "ec_verify() | echo ok",
    ]) {
      assert.deepStrictEqual(normalize(command), {
        kind: "run",
        command,
        strippedToolCalls: false,
      });
    }
  });
});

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
  readonly shell: boolean | string | undefined;
}

function inspectChildCommand(command: ChildProcess.StandardCommand): RecordedSpawn {
  const raw = command as unknown as InspectableChildCommand;
  return {
    command: raw.command,
    args: raw.args.map(String),
    cwd: raw.options?.cwd,
    env: raw.options?.env,
    extendEnv: raw.options?.extendEnv,
    shell: raw.options?.shell,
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

function mockRawGitDiff(args: ReadonlyArray<string>, files: ReadonlyArray<string>, patch: string) {
  if (!args.includes("--raw")) return "";
  const raw = files.map((file) => `:100644 100644 0000 0000 M\0${file}\0`).join("");
  return args.includes("--patch") ? `${raw}\0${patch}` : raw;
}

function makeTestLayer(input: {
  readonly workspaceRoot: string;
  readonly baseDir: string;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly changedFiles?: ReadonlyArray<string>;
  readonly worktreeRoot?: string | null;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly gitExecute?: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly reviewGit?: Pick<
    GitVcsDriver.GitVcsDriver["Service"],
    "execute" | "listReviewChangedPaths"
  >;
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
        execute: (gitInput) => {
          if (input.reviewGit !== undefined) return input.reviewGit.execute(gitInput);
          const stdout =
            gitInput.args[0] !== "rev-parse"
              ? undefined
              : gitInput.args.includes("--show-toplevel")
                ? input.worktreeRoot === null
                  ? undefined
                  : `${input.worktreeRoot ?? input.workspaceRoot}\n`
                : "a".repeat(40);
          if (stdout === undefined && input.gitExecute !== undefined) {
            return input.gitExecute(gitInput);
          }
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: stdout ?? "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
        listWorktreePaths: () => Effect.succeed([input.workspaceRoot]),
        listReviewChangedPaths:
          input.reviewGit?.listReviewChangedPaths ??
          (() =>
            Effect.succeed({
              worktreeRoot:
                input.worktreeRoot === undefined ? input.workspaceRoot : input.worktreeRoot,
              files: input.changedFiles ?? [],
            })),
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
    Layer.provide(
      input.fileSystem === undefined
        ? Layer.empty
        : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("ReviewVerificationService", () => {
  it.live("records integrated checkout evidence only for the full pinned lead command", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-integrated-checkout-" });
      const workspaceRoot = yield* fs.realPath(rootDir);
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-integrated-state-" });
      const config = ServerConfig.layerTest(workspaceRoot, baseDir);
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(config),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const runGit = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "integrated checkout fixture", cwd: workspaceRoot, args });
      yield* runGit(["init"]);
      const source = path.join(workspaceRoot, "source.txt");
      yield* fs.writeFileString(source, "old\n");
      const tracked = path.join(workspaceRoot, "tracked.txt");
      const untracked = path.join(workspaceRoot, "untracked.test.ts");
      yield* fs.writeFileString(tracked, "original\n");
      yield* runGit(["add", "--", "source.txt", "tracked.txt"]);
      yield* runGit([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ]);
      const baseSha = (yield* runGit(["rev-parse", "HEAD"])).stdout.trim();
      yield* fs.writeFileString(source, "new\n");
      const lead = ThreadId.make("thread:checkout-lead");
      yield* fs.writeFileString(tracked, "existing edit\n");
      yield* fs.writeFileString(untracked, "existing file\n");
      const leadLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({ ...liveThreadShell(lead), worktreePath: workspaceRoot }),
      });
      const itemId = "integrated-checkout";
      const command = 'node -e "process.exit(0)"';
      const teamScope = yield* teamScratchpadScope(lead).pipe(Effect.provide(config));
      yield* mutateTeamChecklist(teamScope, {
        action: "set",
        items: [
          {
            id: itemId,
            text: "Check integration",
            files: ["source.txt"],
            baseSha,
            verifyCmd: command,
          },
        ],
      }).pipe(Effect.provide(leadLayer), Effect.provideService(GitVcsDriver.GitVcsDriver, git));

      const originalReceipt = {
        id: "rcpt-checkout-coder",
        taskId: NodeId.make("node:checkout-coder"),
        childThreadId: ThreadId.make("thread:checkout-coder"),
        checklistItemId: itemId,
        ownerRole: "coder",
        baseSha,
        headSha: baseSha,
        root: workspaceRoot,
        files: ["source.txt"],
        additions: 1,
        deletions: 1,
        status: "partial" as const,
        checks: [],
        finalEditEpoch: 1,
        completedAt: "2026-12-11T00:00:00.000Z",
      };
      yield* recordTeamCompletionReceipt(teamScope, originalReceipt, { patch: "-old\n+new\n" });

      let duringCheck = Effect.void;
      let duringSim = Effect.void;
      let leaderDestination: string | undefined = workspaceRoot;
      let inventoryCount = 0;
      let readLeaderDestination = () => leaderDestination;
      let onInventory = (_count: number) => Effect.void;
      const reviewGit = {
        ...git,
        execute: (request: Parameters<typeof git.execute>[0]) =>
          Effect.suspend(() =>
            request.operation === "ReviewVerification.captureCheckoutRevision" &&
            request.args.includes("--show-toplevel")
              ? onInventory(++inventoryCount).pipe(Effect.andThen(git.execute(request)))
              : git.execute(request),
          ),
      };
      let afterEvidenceWrite = Effect.void;
      const evidencePath = path.join(teamScope.dir, "checklist-meta.json");
      const fileSystem = {
        ...fs,
        rename: (oldPath: string, newPath: string) =>
          fs
            .rename(oldPath, newPath)
            .pipe(
              Effect.andThen(
                Effect.suspend(() => (newPath === evidencePath ? afterEvidenceWrite : Effect.void)),
              ),
            ),
      };
      const simLayer = Layer.mock(SimMemoryService.SimMemoryService)({
        recordRunOutcome: () => Effect.suspend(() => duringSim),
      });
      const spawner = ChildProcessSpawner.make(() =>
        duringCheck.pipe(Effect.as(makeStaticHandle({ exitCode: 0 }))),
      );
      yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        const cwd = TrimmedNonEmptyString.make(workspaceRoot);
        const run = (
          id: string,
          extras: { scopedOnly?: boolean; verifyCmd?: string; paths?: [] } = {},
        ) =>
          service.verifyDiff(
            { cwd, runId: TrimmedNonEmptyString.make(id), ...extras },
            {
              teamScope,
              checklistItemId: itemId,
              callerThreadId: lead,
              leaderCheckoutRoot: workspaceRoot,
              readLeaderCheckoutRoot: Effect.sync(() => readLeaderDestination()),
              verifiedRun: { threadId: lead, runId: RunId.make("run:checkout"), model: "test" },
            },
          );
        const emptyPaths = yield* Effect.flip(run("empty", { paths: [] }));
        assert.match(emptyPaths.detail, /must contain at least one path/);
        const full = yield* run("full");
        assert.strictEqual(full.checkoutEvidence?.freshness, "current");
        assert.strictEqual(full.checkoutEvidence?.baseSha, baseSha);
        assert.strictEqual(full.candidateReceipt, undefined);
        assert.strictEqual(full.checkoutEvidence?.outcome, "passed");
        assert.isFalse(full.checks.some((c) => c.source === "test" && c.status !== "skipped"));
        for (const change of ["bytes", "reappeared", "destination", "disappeared"] as const) {
          inventoryCount = 0;
          onInventory = (count) =>
            count !== 4
              ? Effect.void
              : change === "bytes" || change === "reappeared"
                ? fs.writeFileString(source, "changed during inventory\n").pipe(Effect.orDie)
                : Effect.sync(() => {
                    leaderDestination = change === "destination" ? baseDir : undefined;
                  });
          if (change === "reappeared") yield* fs.remove(source);
          const raced = yield* run(`capture-${change}`);
          assert.strictEqual(inventoryCount, 4);
          assert.strictEqual(
            raced.checkoutEvidence?.freshness,
            change === "bytes" || change === "reappeared" ? "unknown" : "stale",
          );
          leaderDestination = workspaceRoot;
          yield* fs.writeFileString(source, "new\n");
        }
        onInventory = () => Effect.void;
        let destinationReads = 0;
        readLeaderDestination = () => (++destinationReads === 3 ? undefined : workspaceRoot);
        assert.strictEqual(
          (yield* run("destination-before-publication")).checkoutEvidence?.freshness,
          "stale",
        );
        assert.strictEqual(destinationReads, 3);
        readLeaderDestination = () => leaderDestination;
        for (const destination of [baseDir, undefined]) {
          afterEvidenceWrite = Effect.gen(function* () {
            const raw = yield* fs.readFileString(evidencePath).pipe(Effect.orDie);
            if (raw.includes('"freshness": "current"')) leaderDestination = destination;
          });
          const verified = yield* run(
            destination === undefined ? "removed-at-write" : "moved-at-write",
          );
          assert.strictEqual(verified.checkoutEvidence?.freshness, "stale");
          assert.match(yield* fs.readFileString(evidencePath), /"freshness": "stale"/);
          leaderDestination = workspaceRoot;
        }
        afterEvidenceWrite = Effect.void;
        const metaPath = path.join(teamScope.dir, "checklist-meta.json");
        const validMeta = yield* fs.readFileString(metaPath);
        yield* fs.writeFileString(metaPath, "{");
        duringCheck = Effect.die("start failure must stop verification before spawning");
        const invalidStart = yield* Effect.flip(run("invalid-start"));
        assert.strictEqual(
          invalidStart.operation,
          "ReviewVerificationService.startCheckoutEvidence",
        );
        yield* fs.writeFileString(metaPath, validMeta);
        duringCheck = Effect.void;

        const simEntered = yield* Deferred.make<void>();
        duringSim = Deferred.succeed(simEntered, undefined).pipe(Effect.andThen(Effect.never));
        const postCheck = yield* Effect.forkChild(run("cancel-during-sim"));
        yield* Deferred.await(simEntered);
        assert.strictEqual(
          (yield* service.cancelVerifyDiff({ runId: "cancel-during-sim" })).cancelled,
          true,
        );
        const cancelledDuringSim = yield* Fiber.join(postCheck);
        assert.strictEqual(cancelledDuringSim.status, "cancelled");
        assert.ok(cancelledDuringSim.checks.every(({ status }) => status !== "cancelled"));
        assert.strictEqual(
          (yield* readTeamChecklist(teamScope)).items[0]?.checkoutEvidence,
          undefined,
        );
        const cancelFailureEntered = yield* Deferred.make<void>();
        duringSim = Deferred.succeed(cancelFailureEntered, undefined).pipe(
          Effect.andThen(Effect.never),
        );
        const cancelFailure = yield* Effect.forkChild(Effect.flip(run("cancel-cleanup-failure")));
        yield* Deferred.await(cancelFailureEntered);
        yield* fs.writeFileString(metaPath, "{");
        assert.strictEqual(
          (yield* service.cancelVerifyDiff({ runId: "cancel-cleanup-failure" })).cancelled,
          true,
        );
        assert.strictEqual(
          (yield* Fiber.join(cancelFailure)).operation,
          "ReviewVerificationService.cancelCheckoutEvidence",
        );
        yield* fs.writeFileString(metaPath, validMeta);

        for (const change of ["files", "destination"] as const) {
          const enteredSim = yield* Deferred.make<void>();
          const releaseSim = yield* Deferred.make<void>();
          duringSim = Deferred.succeed(enteredSim, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSim)),
          );
          const verifying = yield* Effect.forkChild(run(`change-${change}-during-sim`));
          yield* Deferred.await(enteredSim);
          if (change === "files") yield* fs.writeFileString(source, "sim edit\n");
          else leaderDestination = baseDir;
          yield* Deferred.succeed(releaseSim, undefined);
          assert.strictEqual((yield* Fiber.join(verifying)).checkoutEvidence?.freshness, "stale");
          leaderDestination = workspaceRoot;
        }
        duringSim = Effect.void;
        assert.strictEqual(
          (yield* run("scoped", { scopedOnly: true })).checkoutEvidence,
          undefined,
        );
        const override = yield* run("override", { verifyCmd: command });
        assert.strictEqual(override.checkoutEvidence, undefined);
        assert.strictEqual(override.status, "passed");

        duringCheck = fs.writeFileString(source, "alt\n").pipe(Effect.orDie);
        const changed = yield* run("changed");
        assert.strictEqual(changed.checkoutEvidence?.freshness, "stale");
        const forged = yield* Effect.result(
          mutateTeamChecklist(teamScope, {
            action: "update_item",
            id: itemId,
            status: "completed",
            verificationEvidence: [
              {
                kind: "diff_verified",
                passed: true,
                summary: "Claimed checkout verification",
                recordedAt: "2026-12-11T00:00:01.000Z",
              },
            ],
          }),
        );
        assert.strictEqual(forged._tag, "Failure");

        yield* mutateTeamChecklist(teamScope, {
          action: "update_item",
          id: itemId,
          acceptanceCriteria: "New verification policy",
        });
        const restored = (yield* readTeamChecklist(teamScope)).items[0];
        assert.strictEqual(restored?.checkoutEvidence?.freshness, "stale");
        assert.strictEqual(restored?.candidateReview, undefined);
        const entered = yield* Deferred.make<void>();
        duringCheck = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        const aborted = yield* Effect.forkChild(run("aborted"));
        yield* Deferred.await(entered);
        assert.strictEqual((yield* service.cancelVerifyDiff({ runId: "aborted" })).cancelled, true);
        const cancelled = yield* Fiber.join(aborted);
        assert.strictEqual(cancelled.status, "cancelled");
        assert.strictEqual(cancelled.checkoutEvidence, undefined);
        assert.strictEqual(
          (yield* readTeamChecklist(teamScope)).items[0]?.checkoutEvidence,
          undefined,
        );
        duringCheck = Effect.void;
        const evidenceWritten = yield* Deferred.make<void>();
        const finishPublication = yield* Deferred.make<void>();
        duringSim = Effect.sync(() => {
          afterEvidenceWrite = Deferred.succeed(evidenceWritten, undefined).pipe(
            Effect.andThen(Deferred.await(finishPublication)),
          );
        });
        const publishing = yield* Effect.forkChild(run("publishing"));
        yield* Deferred.await(evidenceWritten);
        const cancelStarted = yield* Deferred.make<void>();
        const cancelling = yield* Effect.forkChild(
          Deferred.succeed(cancelStarted, undefined).pipe(
            Effect.andThen(service.cancelVerifyDiff({ runId: "publishing" })),
          ),
        );
        yield* Deferred.await(cancelStarted);
        afterEvidenceWrite = Effect.void;
        duringSim = Effect.void;
        yield* Deferred.succeed(finishPublication, undefined);
        assert.strictEqual((yield* Fiber.join(cancelling)).cancelled, false);
        const published = yield* Fiber.join(publishing);
        assert.strictEqual(published.status, "passed");
        assert.strictEqual(published.checkoutEvidence?.freshness, "current");
        const close = mutateTeamChecklist(teamScope, {
          action: "update_item",
          id: itemId,
          status: "completed",
          enforceEvidenceGate: true,
        }).pipe(Effect.provide(leadLayer));
        yield* recordTeamCompletionReceipt(
          teamScope,
          {
            ...originalReceipt,
            id: "rcpt-checkout-newer-coder",
            taskId: NodeId.make("node:checkout-newer-coder"),
            childThreadId: ThreadId.make("thread:checkout-newer-coder"),
            completedAt: "2026-12-11T00:00:01.000Z",
          },
          { patch: "-old\n+new\n" },
        );
        assert.strictEqual(
          (yield* readTeamChecklist(teamScope)).items[0]?.checkoutEvidence?.freshness,
          "stale",
        );
        const closeWithGit = close.pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
        assert.match(
          (yield* Effect.flip(closeWithGit)).message,
          /without current integrated checkout/,
        );
        assert.strictEqual(
          (yield* run("after-new-receipt")).checkoutEvidence?.freshness,
          "current",
        );
        const siblingFile = path.join(workspaceRoot, "checklist.md");
        yield* fs.writeFileString(siblingFile, "changed by sibling\n");
        const siblingAdded = yield* mutateTeamChecklist(teamScope, {
          action: "add_item",
          text: "Checklist file",
          files: ["checklist.md"],
        });
        const siblingId = siblingAdded.items[1]!.id;
        const setSiblingStatus = (status: "completed" | "in_progress") =>
          mutateTeamChecklist(teamScope, { action: "update_item", id: siblingId, status });
        yield* setSiblingStatus("completed");
        const exempted = yield* run("sibling-exemption");
        assert.strictEqual(exempted.status, "passed");
        assert.strictEqual(exempted.checkoutEvidence?.freshness, "current");
        yield* setSiblingStatus("in_progress");
        assert.strictEqual(
          (yield* readTeamChecklist(teamScope)).items[0]?.checkoutEvidence?.freshness,
          "stale",
        );
        assert.match(
          (yield* Effect.flip(closeWithGit)).message,
          /without current integrated checkout/,
        );
        yield* fs.writeFileString(untracked, "later edit\n");
        yield* runGit(["add", "--", "tracked.txt"]);
        const reopened = yield* run("sibling-reopened");
        assert.strictEqual(reopened.status, "failed");
        assert.deepEqual(
          reopened.diagnostics
            .filter((d) => d.code === "out_of_scope_file")
            .map((d) => d.file)
            .sort(),
          ["checklist.md", "tracked.txt", "untracked.test.ts"],
        );
        yield* runGit(["restore", "--staged", "tracked.txt"]);
        yield* fs.writeFileString(untracked, "existing file\n");

        yield* setSiblingStatus("completed");
        duringCheck = setSiblingStatus("in_progress").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.orDie,
          Effect.asVoid,
        );
        const superseded = yield* run("sibling-reopened-during-check");
        assert.strictEqual(superseded.checkoutEvidence, undefined);
        duringCheck = Effect.void;
        yield* fs.remove(siblingFile);
        yield* run("after-sibling-race");
        const closed = yield* closeWithGit;
        assert.strictEqual(closed.items[0]?.status, "completed");
        assert.strictEqual(closed.items[0]?.checkoutEvidence?.freshness, "current");
      }).pipe(
        Effect.provide(
          makeTestLayer({ workspaceRoot, baseDir, spawner, reviewGit, fileSystem }).pipe(
            Layer.provide(simLayer),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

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
              stderr: "🚀" + "Custom task gate failed on invariant “Δ → 0”".padEnd(3_999, "x"),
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
        const tail = result.checks.find((check) => check.source === "verify_cmd")!.logTail!;
        assert.isTrue(tail.isWellFormed());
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

        const typecheckStarted = yield* Deferred.make<void>();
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
              yield* Deferred.succeed(typecheckStarted, undefined);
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

          // Wait for verifyDiff's typecheck lane to finish and release its cache lock before cancelling.
          yield* Deferred.await(typecheckStarted);
          yield* service.verify({
            mode: "typecheck",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
          });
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
            ["test", "skipped"],
          ],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifyDiff runs typecheck, lint, and test concurrently, preserves canonical order and attribution on out-of-order failing completion, and isolates typed failures",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-par-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-par-base-" });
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
        yield* fs.writeFileString(path.join(appSrcDir, "widget.ts"), "export const x = 1;\n");
        yield* fs.writeFileString(path.join(appSrcDir, "widget.test.ts"), "export {};\n");
        const targetPaths = [
          TrimmedNonEmptyString.make("apps/app/src/widget.ts"),
          TrimmedNonEmptyString.make("apps/app/src/widget.test.ts"),
        ];

        const classifyStage = (joined: string): "typecheck" | "lint" | "test" | undefined => {
          if (joined.includes("run typecheck")) return "typecheck";
          if (joined.includes("lint --format json")) return "lint";
          if (joined.includes("test run --passWithNoTests")) return "test";
          return undefined;
        };

        // 1. All three stages overlap and fail, releasing strictly test -> lint -> typecheck.
        let active = 0;
        let maxActive = 0;
        const started = new Set<"typecheck" | "lint" | "test">();
        const completedOrder: Array<"typecheck" | "lint" | "test"> = [];
        const allThreeStarted = yield* Deferred.make<void>();
        const releaseTypecheck = yield* Deferred.make<void>();
        const releaseLint = yield* Deferred.make<void>();
        const releaseTest = yield* Deferred.make<void>();
        const testFinished = yield* Deferred.make<void>();
        const lintFinished = yield* Deferred.make<void>();

        const makeStageHandle = (stage: "typecheck" | "lint" | "test") => {
          if (stage === "typecheck") {
            return makeStaticHandle({
              exitCode: 2,
              stdout: "src/widget.ts(3,5): error TS2322: typecheck-error-marker\n",
              stderr: "typecheck-stderr-marker\n",
            });
          }
          if (stage === "lint") {
            return makeStaticHandle({
              exitCode: 1,
              stdout: encodeJson({
                diagnostics: [
                  {
                    filename: "apps/app/src/widget.ts",
                    severity: "error",
                    code: "eslint(no-console)",
                    message: "lint-error-marker",
                    labels: [{ span: { line: 7, column: 2 } }],
                  },
                ],
              }),
              stderr: "lint-stderr-marker\n",
            });
          }
          return makeStaticHandle({
            exitCode: 1,
            stdout: [
              " ✗ apps/app/src/widget.test.ts > widget > renders",
              "   AssertionError: test-error-marker",
              "    ❯ apps/app/src/widget.test.ts:12:7",
            ].join("\n"),
            stderr: "test-stderr-marker\n",
          });
        };

        const overlapSpawner = ChildProcessSpawner.make((command) => {
          const inspected = ChildProcess.isStandardCommand(command)
            ? inspectChildCommand(command)
            : { command: "", args: [] };
          const stage = classifyStage([inspected.command, ...inspected.args].join(" "));
          if (stage === undefined) {
            return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
          }
          const release =
            stage === "typecheck" ? releaseTypecheck : stage === "lint" ? releaseLint : releaseTest;
          return Effect.gen(function* () {
            active += 1;
            if (active > maxActive) maxActive = active;
            started.add(stage);
            if (started.size === 3) {
              yield* Deferred.succeed(allThreeStarted, undefined);
            }
            yield* Deferred.await(release);
            completedOrder.push(stage);
            if (stage === "test") yield* Deferred.succeed(testFinished, undefined);
            if (stage === "lint") yield* Deferred.succeed(lintFinished, undefined);
            return makeStageHandle(stage);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                active -= 1;
              }),
            ),
          );
        });

        const overlapResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const fiber = yield* Effect.forkChild(
            service.verifyDiff({
              runId: TrimmedNonEmptyString.make("run-par-overlap"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: targetPaths,
            }),
          );
          yield* Deferred.await(allThreeStarted);
          assert.strictEqual(active, 3);
          assert.strictEqual(maxActive, 3);
          assert.deepStrictEqual([...started].sort(), ["lint", "test", "typecheck"]);
          yield* Deferred.succeed(releaseTest, undefined);
          yield* Deferred.await(testFinished);
          yield* Deferred.succeed(releaseLint, undefined);
          yield* Deferred.await(lintFinished);
          yield* Deferred.succeed(releaseTypecheck, undefined);
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(makeTestLayer({ workspaceRoot, baseDir, spawner: overlapSpawner })));

        assert.deepStrictEqual(completedOrder, ["test", "lint", "typecheck"]);
        assert.strictEqual(overlapResult.status, "failed");
        assert.deepStrictEqual(
          overlapResult.checks.map((check) => [check.source, check.status, check.exitCode]),
          [
            ["typecheck", "failed", 2],
            ["lint", "failed", 1],
            ["test", "failed", 1],
          ],
        );
        const typecheckCheck = overlapResult.checks[0]!;
        const lintCheck = overlapResult.checks[1]!;
        const testCheck = overlapResult.checks[2]!;
        assert.isAtLeast(typecheckCheck.errorCount, 1);
        assert.isAtLeast(lintCheck.errorCount, 1);
        assert.isAtLeast(testCheck.errorCount, 1);
        assert.isAtLeast(typecheckCheck.durationMs, 0);
        assert.isAtLeast(lintCheck.durationMs, 0);
        assert.isAtLeast(testCheck.durationMs, 0);
        assert.include(typecheckCheck.logTail ?? "", "typecheck-stderr-marker");
        assert.notInclude(typecheckCheck.logTail ?? "", "lint-stderr-marker");
        assert.notInclude(typecheckCheck.logTail ?? "", "test-stderr-marker");
        assert.include(lintCheck.logTail ?? "", "lint-stderr-marker");
        assert.notInclude(lintCheck.logTail ?? "", "typecheck-stderr-marker");
        assert.notInclude(lintCheck.logTail ?? "", "test-stderr-marker");
        assert.include(testCheck.logTail ?? "", "test-stderr-marker");
        assert.notInclude(testCheck.logTail ?? "", "typecheck-stderr-marker");
        assert.notInclude(testCheck.logTail ?? "", "lint-stderr-marker");
        assert.deepStrictEqual(
          overlapResult.diagnostics.map((diag) => diag.source),
          ["typecheck", "lint", "test"],
        );
        assert.include(overlapResult.diagnostics[0]!.message, "typecheck-error-marker");
        assert.include(overlapResult.diagnostics[1]!.message, "lint-error-marker");
        assert.include(overlapResult.diagnostics[2]!.message, "test-error-marker");

        // 2. An external typecheck lock serializes only verifyDiff's typecheck lane, not lint/test.
        let typecheckActive = 0;
        let typecheckMaxActive = 0;
        let typecheckRuns = 0;
        const externalTypecheckStarted = yield* Deferred.make<void>();
        const releaseExternalTypecheck = yield* Deferred.make<void>();
        const diffLintTestStarted = yield* Deferred.make<void>();
        const diffLintTestSet = new Set<"lint" | "test">();
        const lockSpawner = ChildProcessSpawner.make((command) => {
          const inspected = ChildProcess.isStandardCommand(command)
            ? inspectChildCommand(command)
            : { command: "", args: [] };
          const stage = classifyStage([inspected.command, ...inspected.args].join(" "));
          if (stage === "typecheck") {
            return Effect.gen(function* () {
              typecheckActive += 1;
              if (typecheckActive > typecheckMaxActive) typecheckMaxActive = typecheckActive;
              typecheckRuns += 1;
              if (typecheckRuns === 1) {
                yield* Deferred.succeed(externalTypecheckStarted, undefined);
                yield* Deferred.await(releaseExternalTypecheck);
              }
              return makeStaticHandle({ exitCode: 0, stdout: "" });
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  typecheckActive -= 1;
                }),
              ),
            );
          }
          if (stage === "lint" || stage === "test") {
            return Effect.gen(function* () {
              diffLintTestSet.add(stage);
              if (diffLintTestSet.size === 2) {
                yield* Deferred.succeed(diffLintTestStarted, undefined);
              }
              return makeStaticHandle({
                exitCode: 0,
                stdout:
                  stage === "test"
                    ? " Test Files  1 passed (1)\n      Tests  1 passed (1)\n"
                    : "[]",
              });
            });
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
        });

        const [extTc, diffWithLock] = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const extFiber = yield* Effect.forkChild(
            service.verify({
              mode: "typecheck",
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
            }),
          );
          yield* Deferred.await(externalTypecheckStarted);
          const diffFiber = yield* Effect.forkChild(
            service.verifyDiff({
              runId: TrimmedNonEmptyString.make("run-par-lock"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: targetPaths,
            }),
          );
          yield* Deferred.await(diffLintTestStarted);
          assert.strictEqual(typecheckRuns, 1);
          yield* Deferred.succeed(releaseExternalTypecheck, undefined);
          return yield* Effect.all([Fiber.join(extFiber), Fiber.join(diffFiber)]);
        }).pipe(Effect.provide(makeTestLayer({ workspaceRoot, baseDir, spawner: lockSpawner })));

        assert.strictEqual(extTc.passed, true);
        assert.strictEqual(diffWithLock.status, "passed");
        assert.strictEqual(typecheckRuns, 2);
        assert.strictEqual(typecheckMaxActive, 1);

        // A spawn error must not wait for processes that never exit.
        const errorSiblingsStarted = new Set<"lint" | "test">();
        const errorSiblingsReady = yield* Deferred.make<void>();
        const interrupted: Array<"lint" | "test"> = [];
        const typedFailSpawner = ChildProcessSpawner.make((command) => {
          const inspected = ChildProcess.isStandardCommand(command)
            ? inspectChildCommand(command)
            : { command: "", args: [] };
          const stage = classifyStage([inspected.command, ...inspected.args].join(" "));
          if (stage === "typecheck") {
            return Deferred.await(errorSiblingsReady).pipe(
              Effect.andThen(Effect.die(new Error("spawn boom"))),
            );
          }
          if (stage === "lint" || stage === "test") {
            return Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Effect.sync(() => interrupted.push(stage)));
              errorSiblingsStarted.add(stage);
              if (errorSiblingsStarted.size === 2) {
                yield* Deferred.succeed(errorSiblingsReady, undefined);
              }
              return ChildProcessSpawner.makeHandle({
                ...makeStaticHandle({ exitCode: 0 }),
                exitCode: Effect.never,
              });
            });
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
        });

        const typedError = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service
            .verifyDiff({
              runId: TrimmedNonEmptyString.make("run-par-typed-error"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: targetPaths,
            })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(makeTestLayer({ workspaceRoot, baseDir, spawner: typedFailSpawner })),
        );

        assert.include(typedError.detail, "typecheck");
        assert.deepStrictEqual(interrupted.sort(), ["lint", "test"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifyDiff cancellation interrupts all in-flight parallel stages, keeps canonical check order, and allows rerun with the same runId",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-verify-par-cancel-",
        });
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-verify-par-cancel-base-",
        });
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
        yield* fs.writeFileString(path.join(appSrcDir, "cancelMe.test.ts"), "export {};\n");
        const targetPaths = [
          TrimmedNonEmptyString.make("apps/app/src/cancelMe.ts"),
          TrimmedNonEmptyString.make("apps/app/src/cancelMe.test.ts"),
        ];

        const typecheckStarted = yield* Deferred.make<void>();
        const lintSpawned = yield* Deferred.make<void>();
        const testSpawned = yield* Deferred.make<void>();
        const lintKilled = yield* Deferred.make<void>();
        const testKilled = yield* Deferred.make<void>();
        const neverExits = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        let allowPass = false;

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const inspected = ChildProcess.isStandardCommand(command)
              ? inspectChildCommand(command)
              : { command: "", args: [] };
            const joined = [inspected.command, ...inspected.args].join(" ");
            if (joined.includes("run typecheck")) {
              if (!allowPass) yield* Deferred.succeed(typecheckStarted, undefined);
              return makeStaticHandle({ exitCode: 0, stdout: "" });
            }
            if (allowPass) {
              return makeStaticHandle({
                exitCode: 0,
                stdout: joined.includes("test run")
                  ? " Test Files  1 passed (1)\n      Tests  1 passed (1)\n"
                  : "[]",
              });
            }
            const isLint = joined.includes("lint --format json");
            const spawned = isLint ? lintSpawned : testSpawned;
            const killed = isLint ? lintKilled : testKilled;
            yield* Effect.addFinalizer(() => Deferred.succeed(killed, undefined));
            yield* Deferred.succeed(spawned, undefined);
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(isLint ? 1001 : 1002),
              exitCode: Deferred.await(neverExits),
              isRunning: Effect.succeed(true),
              kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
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

        const runId = TrimmedNonEmptyString.make("run-par-cancel");
        const [cancelledResult, firstCancel, secondCancel, rerunResult] = yield* Effect.gen(
          function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            const verifyFiber = yield* Effect.forkChild(
              service.verifyDiff({
                runId,
                cwd: TrimmedNonEmptyString.make(workspaceRoot),
                paths: targetPaths,
              }),
            );
            // Wait for verifyDiff's typecheck lane to finish and release its cache lock before cancelling.
            yield* Deferred.await(typecheckStarted);
            yield* service.verify({
              mode: "typecheck",
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
            });
            yield* Deferred.await(lintSpawned);
            yield* Deferred.await(testSpawned);
            const cancelOutcome = yield* service.cancelVerifyDiff({ runId });
            yield* Deferred.await(lintKilled);
            yield* Deferred.await(testKilled);
            const finalVerify = yield* Fiber.join(verifyFiber);
            const repeatCancel = yield* service.cancelVerifyDiff({ runId });
            allowPass = true;
            const rerun = yield* service.verifyDiff({
              runId,
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: targetPaths,
            });
            return [finalVerify, cancelOutcome, repeatCancel, rerun] as const;
          },
        ).pipe(Effect.provide(makeTestLayer({ workspaceRoot, baseDir, spawner })));

        assert.deepStrictEqual(firstCancel, { runId, cancelled: true });
        assert.deepStrictEqual(secondCancel, { runId, cancelled: false });
        assert.strictEqual(cancelledResult.status, "cancelled");
        assert.deepStrictEqual(
          cancelledResult.checks.map((check) => [check.source, check.status]),
          [
            ["typecheck", "passed"],
            ["lint", "cancelled"],
            ["test", "cancelled"],
          ],
        );
        assert.strictEqual(rerunResult.status, "passed");
        assert.deepStrictEqual(
          rerunResult.checks.map((check) => [check.source, check.status]),
          [
            ["typecheck", "passed"],
            ["lint", "passed"],
            ["test", "passed"],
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
    "verify overlaps independent modes with bounded concurrency, serializes conflicting caches, and stays cancellation safe",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-conc-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-conc-base-" });
        const wsA = path.join(parentRoot, "ws-a");
        const wsB = path.join(parentRoot, "ws-b");
        for (const ws of [wsA, wsB]) {
          yield* fs.makeDirectory(ws, { recursive: true });
          yield* fs.writeFileString(
            path.join(ws, "package.json"),
            JSON.stringify({ name: "fixture", scripts: { typecheck: "echo ok" } }),
          );
          yield* fs.writeFileString(path.join(ws, "pnpm-workspace.yaml"), "");
        }

        const makeMilestonedFs = (
          onExists: (target: string) => Effect.Effect<void>,
        ): FileSystem.FileSystem => ({
          ...fs,
          exists: (target) => fs.exists(target).pipe(Effect.tap(() => onExists(target))),
        });
        const outputForMode = (args: ReadonlyArray<string>) =>
          args[0] === "test"
            ? { exitCode: 0, stdout: " Test Files  1 passed (1)\n      Tests  1 passed (1)\n" }
            : { exitCode: 0, stdout: "" };

        // 1. Independent lint/typecheck/test overlap in wsA while a 4th independent call waits at cap 3.
        let active = 0;
        let maxActive = 0;
        const enteredLabels: Array<string> = [];
        const firstThreeEntered = yield* Deferred.make<void>();
        const fourthPreChecked = yield* Deferred.make<void>();
        const releaseAll = yield* Deferred.make<void>();
        const wsBMarker = path.join(wsB, "pnpm-workspace.yaml");
        const overlapSpawner = ChildProcessSpawner.make((command) => {
          const inspected = ChildProcess.isStandardCommand(command)
            ? inspectChildCommand(command)
            : { command: "", args: [] };
          const out = outputForMode(inspected.args);
          return Effect.gen(function* () {
            active += 1;
            if (active > maxActive) maxActive = active;
            enteredLabels.push(inspected.args.join(" "));
            if (enteredLabels.length === 3) {
              yield* Deferred.succeed(firstThreeEntered, undefined);
            }
            yield* Deferred.await(releaseAll);
            return makeStaticHandle(out);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                active -= 1;
              }),
            ),
          );
        });

        const overlapLayer = makeTestLayer({
          workspaceRoot: parentRoot,
          baseDir,
          spawner: overlapSpawner,
          fileSystem: makeMilestonedFs((target) =>
            target === wsBMarker
              ? Deferred.succeed(fourthPreChecked, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        });

        yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const f1 = yield* Effect.forkChild(
            service.verify({ mode: "lint", cwd: TrimmedNonEmptyString.make(wsA) }),
          );
          const f2 = yield* Effect.forkChild(
            service.verify({ mode: "typecheck", cwd: TrimmedNonEmptyString.make(wsA) }),
          );
          const f3 = yield* Effect.forkChild(
            service.verify({
              mode: "test",
              cwd: TrimmedNonEmptyString.make(wsA),
              files: [TrimmedNonEmptyString.make("a.test.ts")],
            }),
          );
          const f4 = yield* Effect.forkChild(
            service.verify({ mode: "lint", cwd: TrimmedNonEmptyString.make(wsB) }),
          );
          yield* Deferred.await(firstThreeEntered);
          yield* Deferred.await(fourthPreChecked);
          yield* Effect.yieldNow;
          assert.strictEqual(active, 3);
          assert.strictEqual(maxActive, 3);
          assert.strictEqual(enteredLabels.length, 3);
          yield* Deferred.succeed(releaseAll, undefined);
          const results = yield* Effect.forEach([f1, f2, f3, f4], Fiber.join);
          for (const res of results) {
            assert.strictEqual(res.passed, true);
          }
          assert.strictEqual(enteredLabels.length, 4);
          assert.strictEqual(maxActive, 3);
        }).pipe(Effect.provide(overlapLayer));

        // 2. Conflicting caches serialize in the same workspace (same mode and check_changed vs each mode).
        const wsAMarker = path.join(wsA, "pnpm-workspace.yaml");
        for (const [modeA, modeB] of [
          ["typecheck", "typecheck"],
          ["lint", "lint"],
          ["test", "test"],
          ["check_changed", "lint"],
          ["check_changed", "test"],
          ["check_changed", "typecheck"],
        ] as const) {
          let pairActive = 0;
          let pairMaxActive = 0;
          let pairEntered = 0;
          let pairSecondStarted = false;
          let pairSecondChecks = 0;
          const expectedSecondChecks = modeB === "test" ? 2 : 1;
          const pairFirstEntered = yield* Deferred.make<void>();
          const pairSecondPreChecked = yield* Deferred.make<void>();
          const pairRelease = yield* Deferred.make<void>();
          const pairSpawner = ChildProcessSpawner.make((command) => {
            const inspected = ChildProcess.isStandardCommand(command)
              ? inspectChildCommand(command)
              : { command: "", args: [] };
            const out = outputForMode(inspected.args);
            return Effect.gen(function* () {
              pairActive += 1;
              if (pairActive > pairMaxActive) pairMaxActive = pairActive;
              pairEntered += 1;
              if (pairEntered === 1) {
                yield* Deferred.succeed(pairFirstEntered, undefined);
              }
              yield* Deferred.await(pairRelease);
              return makeStaticHandle(out);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  pairActive -= 1;
                }),
              ),
            );
          });
          const pairLayer = makeTestLayer({
            workspaceRoot: parentRoot,
            baseDir,
            spawner: pairSpawner,
            fileSystem: makeMilestonedFs((target) => {
              if (!pairSecondStarted || target !== wsAMarker) return Effect.void;
              pairSecondChecks += 1;
              return pairSecondChecks >= expectedSecondChecks
                ? Deferred.succeed(pairSecondPreChecked, undefined).pipe(Effect.asVoid)
                : Effect.void;
            }),
          });
          yield* Effect.gen(function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            const fa = yield* Effect.forkChild(
              service.verify({
                mode: modeA,
                cwd: TrimmedNonEmptyString.make(wsA),
                ...(modeA === "test" ? { files: [TrimmedNonEmptyString.make("a.test.ts")] } : {}),
              }),
            );
            yield* Deferred.await(pairFirstEntered);
            pairSecondStarted = true;
            const fb = yield* Effect.forkChild(
              service.verify({
                mode: modeB,
                cwd: TrimmedNonEmptyString.make(wsA),
                ...(modeB === "test" ? { files: [TrimmedNonEmptyString.make("b.test.ts")] } : {}),
              }),
            );
            yield* Deferred.await(pairSecondPreChecked);
            yield* Effect.yieldNow;
            assert.strictEqual(pairEntered, 1, `${modeA}+${modeB} should serialize`);
            assert.strictEqual(pairMaxActive, 1, `${modeA}+${modeB} maxActive`);
            yield* Deferred.succeed(pairRelease, undefined);
            const [ra, rb] = yield* Effect.all([Fiber.join(fa), Fiber.join(fb)]);
            assert.strictEqual(ra.passed, true);
            assert.strictEqual(rb.passed, true);
            assert.strictEqual(pairEntered, 2);
            assert.strictEqual(pairMaxActive, 1);
          }).pipe(Effect.provide(pairLayer));
        }

        // 3. Interrupting an active or queued caller releases permits without stranding waiters.
        let cancelEntered = 0;
        let cancelWaitersStarted = false;
        let cancelWaiterPreChecks = 0;
        const cancelFirstEntered = yield* Deferred.make<void>();
        const cancelWaitersPreChecked = yield* Deferred.make<void>();
        const cancelFirstRelease = yield* Deferred.make<void>();
        const cancelSpawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            cancelEntered += 1;
            if (cancelEntered === 1) {
              yield* Deferred.succeed(cancelFirstEntered, undefined);
              yield* Deferred.await(cancelFirstRelease);
            }
            return makeStaticHandle({ exitCode: 0, stdout: "" });
          }),
        );
        const cancelLayer = makeTestLayer({
          workspaceRoot: parentRoot,
          baseDir,
          spawner: cancelSpawner,
          fileSystem: makeMilestonedFs((target) => {
            if (!cancelWaitersStarted || target !== wsAMarker) return Effect.void;
            cancelWaiterPreChecks += 1;
            return cancelWaiterPreChecks >= 2
              ? Deferred.succeed(cancelWaitersPreChecked, undefined).pipe(Effect.asVoid)
              : Effect.void;
          }),
        });
        yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const activeFiber = yield* Effect.forkChild(
            service.verify({ mode: "typecheck", cwd: TrimmedNonEmptyString.make(wsA) }),
          );
          yield* Deferred.await(cancelFirstEntered);
          cancelWaitersStarted = true;
          const droppedWaiter = yield* Effect.forkChild(
            service.verify({ mode: "typecheck", cwd: TrimmedNonEmptyString.make(wsA) }),
          );
          const survivingWaiter = yield* Effect.forkChild(
            service.verify({ mode: "typecheck", cwd: TrimmedNonEmptyString.make(wsA) }),
          );
          yield* Deferred.await(cancelWaitersPreChecked);
          yield* Effect.yieldNow;
          assert.strictEqual(cancelEntered, 1);
          yield* Fiber.interrupt(droppedWaiter);
          yield* Fiber.interrupt(activeFiber);
          const survivor = yield* Fiber.join(survivingWaiter);
          assert.strictEqual(survivor.passed, true);
          assert.strictEqual(cancelEntered, 2);
        }).pipe(Effect.provide(cancelLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifyDiff prepends workspace node_modules/.bin to sanitized PATH on Windows verifyCmd when vp.cmd exists",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-win-verifycmd-" });
        const emptyRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-win-verifycmd-empty-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-win-verifycmd-base-" });
        const binDir = path.join(workspaceRoot, "node_modules", ".bin");
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.writeFileString(path.join(binDir, "vp.cmd"), "@echo off\r\n");
        yield* fs.writeFileString(path.join(workspaceRoot, "logo.svg"), "<svg/>\n");
        yield* fs.writeFileString(path.join(emptyRoot, "logo.svg"), "<svg/>\n");

        const runVerifyCmd = (
          root: string,
          platform: "win32" | "linux",
          verifyCmd: string,
          hostEnv: NodeJS.ProcessEnv,
        ) =>
          Effect.gen(function* () {
            const capturedEnvs: Array<Record<string, string | undefined>> = [];
            const spawner = ChildProcessSpawner.make((command) => {
              if (ChildProcess.isStandardCommand(command)) {
                const raw = command as unknown as {
                  readonly env?: Record<string, string | undefined>;
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                };
                capturedEnvs.push({ ...(raw.options?.env ?? raw.env) });
              }
              return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "ok\n" }));
            });
            const layer = makeTestLayer({
              workspaceRoot: root,
              baseDir,
              spawner,
              changedFiles: ["logo.svg"],
              hostEnv,
            });
            const result = yield* Effect.gen(function* () {
              const service = yield* ReviewVerificationService.ReviewVerificationService;
              return yield* service.verifyDiff({
                runId: TrimmedNonEmptyString.make("run-win-vp-path"),
                cwd: TrimmedNonEmptyString.make(root),
                verifyCmd: TrimmedNonEmptyString.make(verifyCmd),
              });
            }).pipe(
              Effect.provide(layer),
              Effect.provideService(HostProcess.Platform, platform),
              Effect.provideService(HostProcess.Environment, hostEnv),
            );
            return { result, capturedEnvs };
          });

        for (const cmd of ["vp test run ok.test.ts", "vp test run ok.test.ts && vp lint"]) {
          const { result, capturedEnvs } = yield* runVerifyCmd(workspaceRoot, "win32", cmd, {
            Path: "C:\\Windows\\System32",
            SECRET_TOKEN: "must-be-stripped",
          });
          assert.strictEqual(result.status, "passed");
          assert.strictEqual(capturedEnvs.length, 1);
          const env = capturedEnvs[0]!;
          const pathKeys = Object.keys(env).filter((key) => /^path$/i.test(key));
          assert.strictEqual(pathKeys.length, 1);
          assert.strictEqual(env[pathKeys[0]!], `${binDir};C:\\Windows\\System32`);
          assert.isUndefined(env.SECRET_TOKEN);
        }

        const missingShim = yield* runVerifyCmd(emptyRoot, "win32", "vp test run ok.test.ts", {
          PATH: "C:\\Windows\\System32",
        });
        assert.strictEqual(missingShim.result.status, "passed");
        assert.strictEqual(missingShim.capturedEnvs[0]!.PATH, "C:\\Windows\\System32");

        const linuxRun = yield* runVerifyCmd(workspaceRoot, "linux", "vp test run ok.test.ts", {
          PATH: "/usr/bin",
        });
        assert.strictEqual(linuxRun.result.status, "passed");
        assert.strictEqual(linuxRun.capturedEnvs[0]!.PATH, "/usr/bin");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  const zeroCounts = { total: 0, passed: 0, failed: 0, skipped: 0, errors: 1, warnings: 0 };
  const inconclusiveCounts = { ...zeroCounts, errors: 0, warnings: 1 };
  const passingFooter =
    " Test Files  1 passed (1)\n      Tests  3 passed (3)\n   Duration  1.20s\n";
  const passingCounts = { total: 3, passed: 3, failed: 0, skipped: 0, errors: 0, warnings: 0 };
  it.effect.each<{
    readonly name: string;
    readonly stdout: string;
    readonly stderr?: string;
    readonly outcome: "pass" | "zero" | "inconclusive";
    readonly counts: typeof zeroCounts;
    readonly messageIncludes?: string;
  }>([
    {
      name: "a nonmatching -t filter that skips every collected test",
      stdout: " Test Files  1 skipped (1)\n      Tests  96 skipped (96)\n",
      outcome: "zero",
      counts: { total: 96, passed: 0, failed: 0, skipped: 96, errors: 1, warnings: 0 },
      messageIncludes: "all 96 collected tests were skipped",
    },
    {
      name: "a matching -t filter that runs one test and skips the rest",
      stdout: " Test Files  1 passed (1)\n      Tests  1 passed | 95 skipped (96)\n",
      outcome: "pass",
      counts: { total: 96, passed: 1, failed: 0, skipped: 95, errors: 0, warnings: 0 },
    },
    {
      name: "mixed passed and todo tests",
      stdout: " Test Files  1 passed (1)\n      Tests  2 passed | 3 todo (5)\n",
      outcome: "pass",
      counts: { total: 5, passed: 2, failed: 0, skipped: 3, errors: 0, warnings: 0 },
    },
    {
      name: "a passing default footer with misleading stderr log lines",
      stdout: passingFooter,
      stderr: "Tests completed (3)\n      Tests  1 skipped (1)\n",
      outcome: "pass",
      counts: passingCounts,
    },
    {
      name: "the JSON reporter",
      stdout: '{"numTotalTests":3,"numPassedTests":3,"numFailedTests":0,"success":true}\n',
      outcome: "pass",
      counts: passingCounts,
    },
    {
      name: "the JSON reporter after misleading log lines",
      stdout:
        'Tests completed (3)\nNo test files found for fixture\nTest Files  1 skipped (1)\n{"numTotalTests":3,"numPassedTests":3,"numFailedTests":0,"success":true}\n',
      outcome: "pass",
      counts: passingCounts,
    },
    {
      name: "the JSON reporter with every test pending",
      stdout:
        '{"numTotalTests":3,"numPassedTests":0,"numFailedTests":0,"numPendingTests":3,"success":true}\n',
      outcome: "zero",
      counts: { total: 3, passed: 0, failed: 0, skipped: 3, errors: 1, warnings: 0 },
      messageIncludes: "all 3 collected tests were skipped",
    },
    {
      name: "a file that registers no tests",
      stdout: " Test Files  1 skipped (1)\n      Tests  no tests\n",
      outcome: "zero",
      counts: zeroCounts,
      messageIncludes: "Vitest collected 0 tests",
    },
    {
      name: "passWithNoTests when no test file matches",
      stdout:
        "No test files found, exiting with code 0\n\nfilter: apps/server/src/target.test.ts\n",
      outcome: "zero",
      counts: zeroCounts,
      messageIncludes: "Vitest collected 0 tests",
    },
    {
      name: "an empty zero-count Tests summary",
      stdout: " Test Files  1 skipped (1)\n      Tests  0 skipped (0)\n",
      outcome: "zero",
      counts: zeroCounts,
      messageIncludes: "Vitest collected 0 tests",
    },
    {
      name: "a skipped-only Test Files summary without a Tests line",
      stdout: " Test Files  1 skipped (1)\n",
      outcome: "inconclusive",
      counts: inconclusiveCounts,
      messageIncludes: "no recognizable Vitest summary",
    },
    {
      name: "an unrecognized reporter",
      stdout: '<testsuites name="vitest tests" tests="3" failures="0" errors="0"></testsuites>\n',
      outcome: "inconclusive",
      counts: inconclusiveCounts,
      messageIncludes: "no recognizable Vitest summary",
    },
    {
      name: "a silent exit without any output",
      stdout: "",
      outcome: "inconclusive",
      counts: inconclusiveCounts,
      messageIncludes: "no recognizable Vitest summary",
    },
    {
      name: "truncated output whose captured head only holds a misleading summary",
      stdout:
        ` Test Files  1 skipped (1)\n      Tests  3 skipped (3)\n${"x".repeat(1023)}\n`.repeat(
          4200,
        ) + passingFooter,
      outcome: "inconclusive",
      counts: inconclusiveCounts,
      messageIncludes: "capture limit",
    },
  ])("verify test gates passing evidence on executed tests for $name", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-no-tests-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-no-tests-base-" });
      const coderThreadId = ThreadId.make("thread:coder-no-tests");
      const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const scope = yield* Effect.gen(function* () {
        const teamScope = yield* teamScratchpadScope(ThreadId.make("thread:team-no-tests"));
        yield* mutateTeamChecklist(teamScope, {
          action: "set",
          items: [
            {
              id: "item-no-tests",
              text: "Verify targeted tests",
              status: "in_progress",
              owner: "Coder",
              files: ["apps/server/src/target.test.ts"],
            },
          ],
        });
        yield* recordTeamDelegatedTaskContext(teamScope, {
          taskId: NodeId.make("task-no-tests"),
          childThreadId: coderThreadId,
          checklistItemId: "item-no-tests",
          ownerRole: "implementation",
          baseSha: null,
        });
        return teamScope;
      }).pipe(Effect.provide(configLayer));

      const result = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* service.verify(
          {
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/server/src/target.test.ts")],
            testName: TrimmedNonEmptyString.make("target name"),
          },
          {
            teamScope: scope,
            checklistItemId: "item-no-tests",
            callerThreadId: coderThreadId,
            isolation: "shared",
          },
        );
      }).pipe(
        Effect.provide(
          makeTestLayer({
            workspaceRoot,
            baseDir,
            spawner: ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeStaticHandle({
                  exitCode: 0,
                  stdout: scenario.stdout,
                  ...(scenario.stderr !== undefined ? { stderr: scenario.stderr } : {}),
                }),
              ),
            ),
            changedFiles: ["apps/server/src/target.test.ts"],
          }),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
      );

      assert.strictEqual(result.passed, scenario.outcome !== "zero");
      assert.strictEqual(result.exitCode, 0);
      assert.deepStrictEqual(result.counts, scenario.counts);
      if (scenario.outcome === "pass") {
        assert.deepStrictEqual(result.failures, []);
      } else {
        assert.strictEqual(result.failures.length, 1);
        assert.strictEqual(
          result.failures[0]?.code,
          scenario.outcome === "zero" ? "no_tests_executed" : "test_evidence_inconclusive",
        );
        assert.strictEqual(result.failures[0]?.file, "apps/server/src/target.test.ts");
        assert.include(result.failures[0]?.message, '-t "target name"');
        assert.include(result.failures[0]?.message, scenario.messageIncludes ?? "");
      }
      const item = (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
        (entry) => entry.id === "item-no-tests",
      );
      assert.strictEqual(item?.verificationRetryCount ?? 0, 0);
      assert.deepStrictEqual(
        (item?.verificationEvidence ?? []).map((evidence) => evidence.passed),
        scenario.outcome === "pass" ? [true] : [],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const setupTargetTestChecklist = (workspaceRoot: string, baseDir: string, suffix: string) => {
    const coderThreadId = ThreadId.make(`thread:coder-${suffix}`);
    const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const teamScope = yield* teamScratchpadScope(ThreadId.make(`thread:team-${suffix}`));
      yield* mutateTeamChecklist(teamScope, {
        action: "set",
        items: [
          {
            id: `item-${suffix}`,
            text: "Verify targeted tests",
            status: "in_progress",
            owner: "Coder",
            files: ["apps/server/src/target.test.ts"],
          },
        ],
      });
      yield* recordTeamDelegatedTaskContext(teamScope, {
        taskId: NodeId.make(`task-${suffix}`),
        childThreadId: coderThreadId,
        checklistItemId: `item-${suffix}`,
        ownerRole: "implementation",
        baseSha: null,
      });
      const readItem = readTeamChecklist(teamScope).pipe(
        Effect.map((checklist) => checklist.items.find((entry) => entry.id === `item-${suffix}`)),
        Effect.provide(configLayer),
      );
      return {
        readItem,
        options: {
          teamScope,
          checklistItemId: `item-${suffix}`,
          callerThreadId: coderThreadId,
          isolation: "shared" as const,
        },
      };
    }).pipe(Effect.provide(configLayer));
  };

  it.effect.each([
    {
      name: "ENOENT",
      respond: () =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            cause: Object.assign(new Error("spawn vp ENOENT"), { code: "ENOENT" }),
          }),
        ),
    },
    {
      name: "exit 9009",
      respond: () =>
        Effect.succeed(
          makeStaticHandle({
            exitCode: 9009,
            stderr: "'vp' is not recognized as an internal or external command.\n",
          }),
        ),
    },
    {
      name: "exit 127",
      respond: () =>
        Effect.succeed(makeStaticHandle({ exitCode: 127, stderr: "vp: command not found\n" })),
    },
  ])("verify test fails explicitly targeted runs when vp is unavailable ($name)", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-target-vp-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-target-vp-base-" });
      const { readItem, options } = yield* setupTargetTestChecklist(
        workspaceRoot,
        baseDir,
        "target-vp",
      );
      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: ChildProcessSpawner.make(() => scenario.respond()),
        changedFiles: ["apps/server/src/target.test.ts"],
      });

      const [byFile, byName] = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        const byFile = yield* service.verify(
          {
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/server/src/target.test.ts")],
          },
          options,
        );
        const byName = yield* service.verify(
          {
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            testName: TrimmedNonEmptyString.make("target name"),
          },
          options,
        );
        return [byFile, byName] as const;
      }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

      for (const result of [byFile, byName]) {
        assert.strictEqual(result.passed, false);
        assert.notStrictEqual(result.exitCode, 0);
        assert.deepStrictEqual(result.counts, {
          total: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          errors: 1,
          warnings: 0,
        });
        assert.strictEqual(result.failures.length, 1);
        assert.strictEqual(result.failures[0]?.code, "vp_unavailable");
        assert.include(result.failures[0]?.message, "no targeted tests ran");
      }
      assert.include(byFile.failures[0]?.message, "apps/server/src/target.test.ts");
      assert.include(byName.failures[0]?.message, '-t "target name"');
      const item = yield* readItem;
      assert.strictEqual(item?.verificationRetryCount ?? 0, 0);
      assert.deepStrictEqual(item?.verificationEvidence ?? [], []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("verify test still records forbidden diff violations when no tests executed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-skip-diff-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-skip-diff-base-" });
      const { readItem, options } = yield* setupTargetTestChecklist(
        workspaceRoot,
        baseDir,
        "skip-diff",
      );
      const changed = ["apps/server/src/target.test.ts", "apps/server/src/outside.ts"];
      const diffText = [
        "diff --git a/apps/server/src/target.test.ts b/apps/server/src/target.test.ts",
        "--- a/apps/server/src/target.test.ts",
        "+++ b/apps/server/src/target.test.ts",
        "@@ -1,1 +1,2 @@",
        ' import { it } from "vitest";',
        '+it.skip("target name", () => {});',
        "diff --git a/apps/server/src/outside.ts b/apps/server/src/outside.ts",
        "--- a/apps/server/src/outside.ts",
        "+++ b/apps/server/src/outside.ts",
        "@@ -1,1 +1,2 @@",
        " export const y = 1;",
        "+export const z = 2;",
      ].join("\n");
      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeStaticHandle({
              exitCode: 0,
              stdout: " Test Files  1 skipped (1)\n      Tests  1 skipped (1)\n",
            }),
          ),
        ),
        changedFiles: changed,
        gitExecute: (gitInput) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: mockRawGitDiff(gitInput.args, changed, diffText),
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
      });

      const result = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* service.verify(
          {
            mode: "test",
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/server/src/target.test.ts")],
          },
          options,
        );
      }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

      assert.strictEqual(result.passed, false);
      const codes = result.failures.map((failure) => failure.code);
      assert.include(codes, "no_tests_executed");
      assert.include(codes, ".skip(");
      assert.include(codes, "out_of_scope_file");
      const item = yield* readItem;
      assert.strictEqual(item?.verificationRetryCount, 1);
      const evidence = item?.verificationEvidence ?? [];
      assert.deepStrictEqual(
        evidence.map((entry) => entry.passed),
        [false],
      );
      assert.notInclude(evidence[0]?.summary ?? "", "No tests executed");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      name: "focused pass",
      exitCode: 0,
      stdout: " Test Files  1 passed (1)\n      Tests  39 passed (39)\n",
      commandPassed: true,
      counts: { passed: 39, failed: 0 },
    },
    {
      name: "real command failure",
      exitCode: 1,
      stdout: [
        " FAIL  apps/server/src/target.test.ts > target name",
        "AssertionError: expected 1 to be 2",
        " Test Files  1 failed (1)",
        "      Tests  1 failed | 38 passed (39)",
      ].join("\n"),
      commandPassed: false,
      counts: { passed: 38, failed: 1 },
    },
  ])(
    "linked verify reports command outcome apart from named dirty-path findings ($name)",
    (testCase) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-split-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-split-base-" });
        const { readItem, options } = yield* setupTargetTestChecklist(
          workspaceRoot,
          baseDir,
          "split-outcome",
        );
        const outside = ["apps/server/src/outsideA.ts", "apps/server/src/outsideB.ts"];
        const changed = ["apps/server/src/target.test.ts", ...outside];
        const diffText = outside
          .flatMap((file) => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            "@@ -1,1 +1,2 @@",
            " export const y = 1;",
            "+export const z = 2;",
          ])
          .join("\n");
        const layer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner: ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeStaticHandle({ exitCode: testCase.exitCode, stdout: testCase.stdout }),
            ),
          ),
          changedFiles: changed,
          gitExecute: (gitInput) =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: mockRawGitDiff(gitInput.args, changed, diffText),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        });
        const input = {
          mode: "test" as const,
          cwd: TrimmedNonEmptyString.make(workspaceRoot),
          files: [TrimmedNonEmptyString.make("apps/server/src/target.test.ts")],
          maxBytes: 900,
        };

        const pages = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const collected = [yield* service.verify(input, options)];
          let offset = collected[0]!.failures.length;
          while (collected.at(-1)!.truncated && collected.length < 5) {
            const page = yield* service.verify({ ...input, cursor: String(offset) }, options);
            offset += page.failures.length;
            collected.push(page);
          }
          return collected;
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        const first = pages[0]!;
        assert.isAbove(pages.length, 1);
        assert.strictEqual(first.passed, false);
        assert.strictEqual(first.exitCode, 1);
        assert.deepInclude(first.commandOutcome, {
          passed: testCase.commandPassed,
          exitCode: testCase.exitCode,
        });
        assert.strictEqual(first.commandOutcome?.counts.total, 39);
        assert.strictEqual(first.commandOutcome?.counts.passed, testCase.counts.passed);
        assert.strictEqual(first.commandOutcome?.counts.failed, testCase.counts.failed);
        assert.deepStrictEqual(first.scopeFindings, {
          count: 2,
          paths: outside,
          pathsTruncated: false,
          rules: ["out_of_scope_file"],
        });
        assert.include(
          first.continuationHint ?? "",
          `Command ${testCase.commandPassed ? "passed" : "failed"} (exit ${testCase.exitCode}`,
        );
        const failureFiles = pages.flatMap((page) => page.failures.map((failure) => failure.file));
        for (const file of outside) assert.include(failureFiles, file);
        if (!testCase.commandPassed) {
          assert.isTrue(
            pages.some((page) =>
              page.failures.some((failure) => failure.code !== "out_of_scope_file"),
            ),
          );
        }
        for (const page of pages.slice(1)) {
          assert.deepStrictEqual(page.commandOutcome, first.commandOutcome);
          assert.deepStrictEqual(page.scopeFindings, first.scopeFindings);
        }

        const item = yield* readItem;
        assert.strictEqual(item?.verificationRetryCount, 1);
        assert.deepStrictEqual(
          (item?.verificationEvidence ?? []).map((entry) => entry.passed),
          [false],
        );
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

  it.effect("paginating one checklist-linked verify run records a single attempt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-page-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-page-base-" });
      const teamThreadId = ThreadId.make("thread:team-page");
      const coderThreadId = ThreadId.make("thread:coder-page");
      const baseSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
      const scope = yield* Effect.gen(function* () {
        const teamScope = yield* teamScratchpadScope(teamThreadId);
        yield* mutateTeamChecklist(teamScope, {
          action: "set",
          items: [
            {
              id: "item-page",
              text: "Fix failing tests",
              status: "in_progress",
              owner: "Coder",
              files: ["apps/server/src"],
              baseSha,
            },
          ],
        });
        yield* recordTeamDelegatedTaskContext(teamScope, {
          taskId: NodeId.make("task-page"),
          childThreadId: coderThreadId,
          checklistItemId: "item-page",
          ownerRole: "implementation",
          baseSha,
        });
        return teamScope;
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(workspaceRoot, baseDir).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );

      const failuresOutput = [
        "⎯⎯⎯⎯⎯⎯ Failed Tests 12 ⎯⎯⎯⎯⎯⎯",
        ...Array.from({ length: 12 }, (_, index) =>
          [
            ` FAIL  apps/server/src/big.test.ts > suite > failing test ${index + 1}`,
            `AssertionError: expected payload ${index + 1} to match`,
            "- Expected",
            "+ Received",
            `- ${"E".repeat(1_200)}`,
            `+ ${"R".repeat(1_200)}`,
            ` ❯ apps/server/src/big.test.ts:${index + 10}:5`,
            `⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[${index + 1}/12]⎯`,
          ].join("\n"),
        ),
        "      Tests  12 failed (12)",
      ].join("\n");
      const gitCalls: Array<ReadonlyArray<string>> = [];
      let spawnCount = 0;
      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            spawnCount += 1;
            return makeStaticHandle({ exitCode: 1, stdout: failuresOutput });
          }),
        ),
        changedFiles: ["apps/server/src/big.test.ts"],
        gitExecute: (gitInput) =>
          Effect.sync(() => {
            gitCalls.push(gitInput.args);
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }),
      });
      const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const verifyInput = (cursor: string | undefined) => ({
        mode: ScopedVerifyMode.make("test"),
        cwd: TrimmedNonEmptyString.make(workspaceRoot),
        files: [TrimmedNonEmptyString.make("apps/server/src/big.test.ts")],
        ...(cursor !== undefined ? { cursor: TrimmedNonEmptyString.make(cursor) } : {}),
        maxBytes: ACP_INLINE_CAP_BYTES,
      });
      const verifyOptions = {
        teamScope: scope,
        checklistItemId: "item-page",
        callerThreadId: coderThreadId,
        isolation: "shared" as const,
      };
      const paginateRun = Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        const seen: Array<Effect.Success<ReturnType<typeof service.verify>>> = [];
        let cursor: string | undefined;
        while (seen.length < 10) {
          const page = yield* service.verify(verifyInput(cursor), verifyOptions);
          seen.push(page);
          cursor = /cursor="(\d+)"/.exec(page.continuationHint ?? "")?.[1];
          if (cursor === undefined) break;
        }
        return seen;
      });
      const readItem = readTeamChecklist(scope).pipe(
        Effect.map((checklist) => checklist.items.find((entry) => entry.id === "item-page")),
        Effect.provide(configLayer),
      );

      const pages = yield* paginateRun.pipe(Effect.provide(layer));

      assert.isAtLeast(pages.length, 3);
      assert.strictEqual(spawnCount, 1);
      assert.isTrue(pages.every((page) => !page.passed));
      assert.strictEqual(pages.flatMap((page) => page.failures).length, 12);
      assert.isFalse(
        pages.some((page) => page.failures.some((f) => f.code === "circuit_breaker_tripped")),
      );
      const item = yield* readItem;
      assert.strictEqual(item?.verificationRetryCount, 1);
      assert.strictEqual(item?.consecutiveSameRootErrorCount, 1);
      assert.strictEqual(item?.circuitBreakerTripped ?? false, false);
      assert.isFalse(
        gitCalls.some(
          (args) => args[0] === "reset" || args[0] === "clean" || args[0] === "checkout",
        ),
      );

      // A cursor that no recorded run issued is rejected without running or counting anything.
      const unissued = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* service.verify(verifyInput("4"), verifyOptions).pipe(Effect.flip);
      }).pipe(Effect.provide(layer));
      assert.include(unissued.detail, "without cursor");
      assert.strictEqual(spawnCount, 1);
      assert.strictEqual((yield* readItem)?.verificationRetryCount, 1);

      // The breaker entry prepended on the tripping run pages through without dropping failures.
      const tripPages = yield* Effect.gen(function* () {
        yield* paginateRun;
        return yield* paginateRun;
      }).pipe(Effect.provide(layer));
      assert.strictEqual(spawnCount, 3);
      const tripFailures = tripPages.flatMap((page) => page.failures);
      assert.strictEqual(tripFailures[0]?.code, "circuit_breaker_tripped");
      assert.strictEqual(
        tripFailures.filter((f) => f.code === "circuit_breaker_tripped").length,
        1,
      );
      const testFailures = tripFailures.filter((f) => f.code !== "circuit_breaker_tripped");
      assert.strictEqual(testFailures.length, 12);
      assert.strictEqual(new Set(testFailures.map((f) => f.testName)).size, 12);
      const tripped = yield* readItem;
      assert.strictEqual(tripped?.verificationRetryCount, 3);
      assert.strictEqual(tripped?.circuitBreakerTripped, true);
      assert.deepStrictEqual(
        gitCalls.filter((args) => args[0] === "checkout"),
        [["checkout", baseSha, "--", ":(literal)apps/server/src"]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("shared-checkout breaker rollback restores literal scope entries and skips globs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-glob-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-glob-base-" });
      const teamThreadId = ThreadId.make("thread:team-glob");
      const coderThreadId = ThreadId.make("thread:coder-glob");
      const baseSha = "c1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
      const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const scope = yield* Effect.gen(function* () {
        const teamScope = yield* teamScratchpadScope(teamThreadId);
        yield* mutateTeamChecklist(teamScope, {
          action: "set",
          items: [
            {
              id: "item-glob",
              text: "Fix keep.ts",
              status: "in_progress",
              owner: "Coder",
              files: ["src/*.ts", "src/keep.ts"],
              baseSha,
            },
          ],
        });
        yield* recordTeamDelegatedTaskContext(teamScope, {
          taskId: NodeId.make("task-glob"),
          childThreadId: coderThreadId,
          checklistItemId: "item-glob",
          ownerRole: "implementation",
          baseSha,
        });
        return teamScope;
      }).pipe(Effect.provide(configLayer));
      const output = [
        " FAIL  src/keep.test.ts > suite > keeps",
        "AssertionError: expected 1 to be 2",
        " ❯ src/keep.test.ts:3:5",
        "      Tests  1 failed (1)",
      ].join("\n");
      const gitCalls: Array<ReadonlyArray<string>> = [];
      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: ChildProcessSpawner.make(() =>
          Effect.succeed(makeStaticHandle({ exitCode: 1, stdout: output })),
        ),
        changedFiles: ["src/keep.ts"],
        gitExecute: (gitInput) =>
          Effect.sync(() => {
            gitCalls.push(gitInput.args);
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }),
      });

      const results = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        const runs = [];
        for (const _attempt of [1, 2, 3]) {
          runs.push(
            yield* service.verify(
              {
                mode: ScopedVerifyMode.make("test"),
                cwd: TrimmedNonEmptyString.make(workspaceRoot),
                files: [TrimmedNonEmptyString.make("src/keep.test.ts")],
              },
              {
                teamScope: scope,
                checklistItemId: "item-glob",
                callerThreadId: coderThreadId,
                isolation: "shared",
              },
            ),
          );
        }
        return runs;
      }).pipe(Effect.provide(layer));

      const breaker = results[2]?.failures.find((f) => f.code === "circuit_breaker_tripped");
      assert.isDefined(breaker);
      assert.include(breaker!.message, "src/*.ts");
      assert.deepStrictEqual(
        gitCalls.filter((args) => args[0] === "checkout" || args[0] === "reset"),
        [["checkout", baseSha, "--", ":(literal)src/keep.ts"]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("truncated typecheck output with only unrelated errors does not record a pass", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-tc-trunc-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-tc-trunc-base-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "app", "src"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "pnpm-workspace.yaml"),
        "packages:\n  - apps/*\n",
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "app", "package.json"),
        encodeJson({ name: "@acme/app", scripts: { typecheck: "tsc --noEmit" } }),
      );
      yield* fs.writeFileString(
        path.join(workspaceRoot, "apps", "app", "src", "target.ts"),
        "export const x = 1;\n",
      );
      const teamThreadId = ThreadId.make("thread:team-tc-trunc");
      const coderThreadId = ThreadId.make("thread:coder-tc-trunc");
      const baseSha = "d1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
      const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const scope = yield* Effect.gen(function* () {
        const teamScope = yield* teamScratchpadScope(teamThreadId);
        yield* mutateTeamChecklist(teamScope, {
          action: "set",
          items: [
            {
              id: "item-tc-trunc",
              text: "Edit target.ts",
              status: "in_progress",
              owner: "Coder",
              files: ["apps/app/src/target.ts"],
              baseSha,
            },
          ],
        });
        yield* recordTeamDelegatedTaskContext(teamScope, {
          taskId: NodeId.make("task-tc-trunc"),
          childThreadId: coderThreadId,
          checklistItemId: "item-tc-trunc",
          ownerRole: "implementation",
          baseSha,
        });
        return teamScope;
      }).pipe(Effect.provide(configLayer));
      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeStaticHandle({
              exitCode: 2,
              stdout: "src/unrelated.ts(1,14): error TS2322: Pre-existing error.\n",
              stderr: `${".".repeat(1023)}\n`.repeat(4097),
            }),
          ),
        ),
        changedFiles: ["apps/app/src/target.ts"],
      });

      const result = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* service.verify(
          {
            mode: ScopedVerifyMode.make("typecheck"),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("apps/app/src/target.ts")],
            maxBytes: ACP_INLINE_CAP_BYTES,
          },
          {
            teamScope: scope,
            checklistItemId: "item-tc-trunc",
            callerThreadId: coderThreadId,
            isolation: "shared",
          },
        );
      }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

      assert.strictEqual(result.passed, false);
      assert.strictEqual(result.truncated, true);
      assert.strictEqual(result.counts.targetFileErrors, 0);
      const item = (yield* readTeamChecklist(scope).pipe(Effect.provide(configLayer))).items.find(
        (entry) => entry.id === "item-tc-trunc",
      );
      assert.strictEqual(item?.verificationRetryCount ?? 0, 0);
      assert.isFalse((item?.verificationEvidence ?? []).some((evidence) => evidence.passed));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["test", "typecheck", "lint", "check_changed"] as const)(
    "verify %s reports raw output capture truncation",
    (mode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-trunc-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-trunc-base-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "app", "src"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "package.json"),
          encodeJson({ name: "@acme/app", scripts: { typecheck: "tsc --noEmit" } }),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "src", "target.ts"),
          "export const x = 1;\n",
        );
        // One chunk past the 4 MiB per-stream capture limit.
        const oversizedStderr = `${".".repeat(1023)}\n`.repeat(4097);
        const layer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner: ChildProcessSpawner.make(() =>
            Effect.succeed(makeStaticHandle({ exitCode: 1, stderr: oversizedStderr })),
          ),
        });

        const result = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify({
            mode: ScopedVerifyMode.make(mode),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            ...(mode === "check_changed"
              ? {}
              : { files: [TrimmedNonEmptyString.make("apps/app/src/target.ts")] }),
            maxBytes: ACP_INLINE_CAP_BYTES,
          });
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(result.passed, false);
        assert.strictEqual(result.truncated, true);
        assert.include(
          result.continuationHint ?? "",
          "Raw command output exceeded capture limit; counts may be incomplete.",
        );
        assert.isAtMost(Buffer.byteLength(JSON.stringify(result), "utf8"), ACP_INLINE_CAP_BYTES);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("fits escaped commands and oversized failure identities inside the serialized page budget", () => {
    const escaped = '🚀漢"\\\n\t\u0000'.repeat(500);
    const failure = { testName: escaped, file: "src/check.test.ts", message: "Check failed" };
    const options = {
      passed: false,
      exitCode: 1,
      durationMs: 2,
      command: escaped,
      counts: { total: 2, passed: 0, failed: 2, skipped: 0, errors: 2, warnings: 0 },
      allFailures: [failure, { file: "src/next.test.ts", message: "Second failure" }] as const,
      maxBytes: 512,
    };
    const first = paginateAndCapScopedVerifyResult({ ...options, offset: 0 });
    assert.isAtMost(Buffer.byteLength(JSON.stringify(first)), options.maxBytes);
    assert.lengthOf(first.failures, 1);
    assert.equal(first.failures[0]?.file, failure.file);
    assert.equal(first.failures[0]?.message, failure.message);
    assert.isTrue(first.command.isWellFormed());
    assert.include(first.continuationHint ?? "", 'cursor="1"');
    const next = paginateAndCapScopedVerifyResult({ ...options, offset: 1 });
    assert.isAtMost(Buffer.byteLength(JSON.stringify(next)), options.maxBytes);
    assert.deepEqual(next.failures, [options.allFailures[1]]);
    const end = paginateAndCapScopedVerifyResult({ ...options, offset: 2 });
    assert.isAtMost(Buffer.byteLength(JSON.stringify(end)), options.maxBytes);
    assert.deepEqual(end.failures, []);
  });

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

  it.effect(
    "scanForbiddenDiffPatterns detects unauthorized markers, ignores string/regex literals, honors acceptanceCriteria allowlist, and catches out-of-scope files",
    () =>
      Effect.sync(() => {
        const diffText = [
          "diff --git a/apps/server/src/demo.ts b/apps/server/src/demo.ts",
          "--- a/apps/server/src/demo.ts",
          "+++ b/apps/server/src/demo.ts",
          "@@ -1,3 +1,14 @@",
          " export const ok = 1;",
          '+const safeStrings = ["// TODO", "/* TODO", "eslint-disable", "oxlint-disable", "@ts-ignore", "@ts-expect-error", "unimplemented!()", "todo!()", ".skip(", ".todo(", "#[allow("];',
          "+const safeTemplate = `// TODO ${ok} oxlint-disable`;",
          "+const safeRegex = /eslint-disable|\\/\\/\\s*TODO/i;",
          "+// TODO: finish later",
          "+/* TODO block */",
          "+// eslint-disable-next-line no-console",
          "+// oxlint-disable-next-line eccode/no-unreasoned-state-sync -- needed",
          "+// @ts-ignore bad type",
          "+// @ts-expect-error temporary",
          '+it.skip("skipped test", () => {});',
          '+it.todo("later test");',
          "diff --git a/crates/core/src/lib.rs b/crates/core/src/lib.rs",
          "--- a/crates/core/src/lib.rs",
          "+++ b/crates/core/src/lib.rs",
          "@@ -1,2 +1,7 @@",
          " pub fn alive() {}",
          "+#[allow(dead_code)]",
          "+pub fn lifetime_ok<'a>(_x: &'a str) {",
          "+    unimplemented!();",
          '+    todo!("finish");',
          "+}",
          "diff --git a/apps/server/src/unrelated.ts b/apps/server/src/unrelated.ts",
          "--- a/apps/server/src/unrelated.ts",
          "+++ b/apps/server/src/unrelated.ts",
          "@@ -1,1 +1,2 @@",
          " export const keep = true;",
          "+export const sneaky = 2;",
        ].join("\n");

        const violations = scanForbiddenDiffPatterns({
          diffText,
          allowedFiles: [String.raw`apps\server\src\demo.ts`, "crates/core/src/lib.rs"],
          checklistItemId: "p4-test",
        });

        assert.deepStrictEqual(
          violations.map((v) => [v.file, v.line, v.rule]),
          [
            ["apps/server/src/demo.ts", 5, "// TODO"],
            ["apps/server/src/demo.ts", 6, "/* TODO"],
            ["apps/server/src/demo.ts", 7, "eslint-disable"],
            ["apps/server/src/demo.ts", 8, "oxlint-disable"],
            ["apps/server/src/demo.ts", 9, "@ts-ignore"],
            ["apps/server/src/demo.ts", 10, "@ts-expect-error"],
            ["apps/server/src/demo.ts", 11, ".skip("],
            ["apps/server/src/demo.ts", 12, ".todo("],
            ["crates/core/src/lib.rs", 2, "#[allow("],
            ["crates/core/src/lib.rs", 4, "unimplemented!("],
            ["crates/core/src/lib.rs", 5, "todo!("],
            ["apps/server/src/unrelated.ts", undefined, "out_of_scope_file"],
          ],
        );

        // Allowlisting specific tokens in acceptanceCriteria permits ONLY those tokens
        const partiallyAllowed = scanForbiddenDiffPatterns({
          diffText,
          allowedFiles: ["apps/server/src/demo.ts", "crates/core/src/lib.rs"],
          acceptanceCriteria:
            "Use oxlint-disable for external sync and #[allow( for FFI binding only.",
          checklistItemId: "p4-test",
        });
        const remainingRules = partiallyAllowed.map((v) => v.rule);
        assert.notInclude(remainingRules, "oxlint-disable");
        assert.notInclude(remainingRules, "#[allow(");
        assert.include(remainingRules, "// TODO");
        assert.include(remainingRules, "eslint-disable");
        assert.include(remainingRules, "@ts-ignore");
        assert.include(remainingRules, "unimplemented!(");
        assert.include(remainingRules, ".skip(");
        assert.include(remainingRules, "out_of_scope_file");
      }),
  );

  it.effect(
    "scanForbiddenDiffPatterns handles spaced filenames, starless block TODOs, negated acceptanceCriteria, and bare directory scope prefixes",
    () =>
      Effect.sync(() => {
        // (a) File paths with spaces must not split diff --git lines into bogus touched files
        const spacedDiff = [
          "diff --git a/docs/my file.md b/docs/my file.md",
          "--- a/docs/my file.md",
          "+++ b/docs/my file.md",
          "@@ -1,1 +1,2 @@",
          " # Title",
          "+Updated body",
        ].join("\n");
        const spacedViolations = scanForbiddenDiffPatterns({
          diffText: spacedDiff,
          allowedFiles: ["docs/my file.md"],
          checklistItemId: "p-space",
        });
        assert.deepStrictEqual(spacedViolations, []);

        // (b) Multi-line block comment omitting leading '*' on continuation lines
        const blockTodoDiff = [
          "diff --git a/apps/server/src/block.ts b/apps/server/src/block.ts",
          "--- a/apps/server/src/block.ts",
          "+++ b/apps/server/src/block.ts",
          "@@ -1,1 +1,5 @@",
          " export const a = 1;",
          "+/*",
          "+  TODO: stub implementation",
          "+*/",
          "+export const b = 2;",
        ].join("\n");
        const blockTodoViolations = scanForbiddenDiffPatterns({
          diffText: blockTodoDiff,
          allowedFiles: ["apps/server/src"],
        });
        assert.deepStrictEqual(
          blockTodoViolations.map((v) => [v.file, v.line, v.rule]),
          [["apps/server/src/block.ts", 3, "/* TODO"]],
        );

        // (c) Negated acceptanceCriteria must NOT allowlist forbidden rules unless explicitly authorized
        const negatedDiff = [
          "diff --git a/apps/server/src/neg.ts b/apps/server/src/neg.ts",
          "--- a/apps/server/src/neg.ts",
          "+++ b/apps/server/src/neg.ts",
          "@@ -1,1 +1,5 @@",
          " export const x = 1;",
          "+// TODO: remove me",
          "+// @ts-ignore bad",
          "+// eslint-disable-next-line no-console",
          "+// @ts-expect-error intentional test",
          "diff --git a/crates/core/src/neg.rs b/crates/core/src/neg.rs",
          "--- a/crates/core/src/neg.rs",
          "+++ b/crates/core/src/neg.rs",
          "@@ -1,1 +1,2 @@",
          " pub fn f() {",
          "+    unimplemented!();",
        ].join("\n");
        const negatedViolations = scanForbiddenDiffPatterns({
          diffText: negatedDiff,
          allowedFiles: ["apps/server/src", "crates/core/src"],
          acceptanceCriteria:
            "Leave zero // TODO or @ts-ignore. No eslint-disable allowed; without unimplemented!(). Authorized: @ts-expect-error for type test.",
        });
        assert.deepStrictEqual(
          negatedViolations.map((v) => [v.file, v.rule]),
          [
            ["apps/server/src/neg.ts", "// TODO"],
            ["apps/server/src/neg.ts", "@ts-ignore"],
            ["apps/server/src/neg.ts", "eslint-disable"],
            ["crates/core/src/neg.rs", "unimplemented!("],
          ],
        );
      }),
  );

  it.effect(
    "isChangedFileInChecklistScope and findOutOfScopeChangedFiles support root prefix stripping, exact paths, bare directory prefixes, and /** globs",
    () =>
      Effect.sync(() => {
        const allowed = [
          "packages/contracts/src/settings.ts",
          "apps/server/src/review",
          "apps/web/src/components/**",
        ];

        // Exact path match & workspace-root prefix stripping (POSIX & Windows)
        assert.strictEqual(
          isChangedFileInChecklistScope(
            "/repo/workspace/packages/contracts/src/settings.ts",
            allowed,
            "/repo/workspace",
          ),
          true,
        );
        assert.strictEqual(
          isChangedFileInChecklistScope(
            String.raw`C:\Github\EgressCode\packages\contracts\src\settings.ts`,
            [String.raw`C:\Github\EgressCode\packages\contracts\src\settings.ts`],
            String.raw`C:\Github\EgressCode`,
          ),
          true,
        );

        // Bare directory prefix matches children, NOT sibling prefix collisions
        assert.strictEqual(
          isChangedFileInChecklistScope("apps/server/src/review/forbiddenDiffPatterns.ts", allowed),
          true,
        );
        assert.strictEqual(
          isChangedFileInChecklistScope("apps/server/src/review-extra/other.ts", allowed),
          false,
        );

        // Recursive glob entries match nested files
        assert.strictEqual(
          isChangedFileInChecklistScope("apps/web/src/components/dag/NodeCard.tsx", allowed),
          true,
        );

        // Outside-root absolute path never matches relative allowed entries
        assert.strictEqual(
          isChangedFileInChecklistScope(
            "/other/repo/packages/contracts/src/settings.ts",
            allowed,
            "/repo/workspace",
          ),
          false,
        );

        // findOutOfScopeChangedFiles returns sorted, normalized out-of-scope paths
        assert.deepStrictEqual(
          findOutOfScopeChangedFiles(
            [
              "/repo/workspace/apps/server/src/review/ReviewVerificationService.ts",
              "/repo/workspace/apps/web/src/components/Board.tsx",
              "/repo/workspace/apps/server/src/unrelated.ts",
              "/repo/workspace/apps/server/src/review-extra/leak.ts",
            ],
            allowed,
            "/repo/workspace",
          ),
          ["apps/server/src/review-extra/leak.ts", "apps/server/src/unrelated.ts"],
        );
      }),
  );

  it("checklist scope globs match workspace-relative paths and reject escapes", () => {
    const allowed = ["**/*cratchpad*", "apps/server/src/**/*.test.ts", "src/*.ts", "lib/?.ts"];
    const inScope = [
      "apps/server/src/teamScratchpadStore.test.ts",
      "apps/server/src/review/deep/nested.test.ts",
      "apps/server/src/top.test.ts",
      "src/index.ts",
      "lib/a.ts",
      "/repo/src/index.ts",
    ];
    const outOfScope = [
      "apps/server/src/mcp/toolkits/scratchpad/handlers.ts",
      "src/nested/index.ts",
      "apps/server/src/review/ReviewVerificationService.ts",
      "apps/web/src/a.test.ts",
      "lib/ab.ts",
      "../src/index.ts",
      "/etc/scratchpad",
      "/other/src/index.ts",
    ];
    for (const file of inScope) {
      assert.isTrue(isChangedFileInChecklistScope(file, allowed, "/repo", "linux"), file);
    }
    for (const file of outOfScope) {
      assert.isFalse(isChangedFileInChecklistScope(file, allowed, "/repo", "linux"), file);
    }
    assert.deepStrictEqual(
      findOutOfScopeChangedFiles([...inScope, ...outOfScope], allowed, "/repo", "linux"),
      [
        "../src/index.ts",
        "/etc/scratchpad",
        "/other/src/index.ts",
        "apps/server/src/mcp/toolkits/scratchpad/handlers.ts",
        "apps/server/src/review/ReviewVerificationService.ts",
        "apps/web/src/a.test.ts",
        "lib/ab.ts",
        "src/nested/index.ts",
      ],
    );
    assert.isFalse(isChangedFileInChecklistScope("../x.ts", ["../*.ts"], "/repo", "linux"));
    assert.isFalse(isChangedFileInChecklistScope("x.ts", ["/elsewhere/*.ts"], "/repo", "linux"));
    assert.isTrue(isChangedFileInChecklistScope("SRC/Index.ts", ["src/*.ts"], "C:/repo", "win32"));
    assert.isTrue(
      isChangedFileInChecklistScope(
        "apps/server/src/mcp/toolkits/scratchpad/handlers.ts",
        ["**/*cratchpad*/**"],
        "/repo",
        "linux",
      ),
    );
    for (const [file, pattern] of [
      ["src/nested/index.ts", "src/*"],
      ["apps/a.ts", "*"],
      ["a/b/c/secret.ts", "?"],
      ["src/foo.ts/evil.js", "src/*.ts"],
      ["lib/a.ts/evil.js", "lib/?.ts"],
      ["apps/server/src/foo.test.ts/evil.js", "apps/server/src/**/*.test.ts"],
      ["apps/server/src/review-extra/unrelated.ts", "apps/server/src/review*"],
      ["C:secret.ts", "*.ts"],
      ["C:secret.ts", "**"],
      ["a".repeat(40), `${"*".repeat(30)}b`],
      ["a".repeat(40), `${"*a".repeat(30)}b`],
    ] as const) {
      assert.isFalse(isChangedFileInChecklistScope(file, [pattern], "/repo", "linux"), pattern);
    }
  });

  it.effect(
    "verifyDiff and checklist-linked verify fail on forbidden diff markers and out-of-scope edits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-forbid-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-forbid-base-" });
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

        const diffText = [
          "diff --git a/apps/app/src/inScope.ts b/apps/app/src/inScope.ts",
          "--- a/apps/app/src/inScope.ts",
          "+++ b/apps/app/src/inScope.ts",
          "@@ -1,1 +1,2 @@",
          " export const x = 1;",
          "+// TODO: remove stub",
          "diff --git a/apps/app/src/outOfScope.ts b/apps/app/src/outOfScope.ts",
          "--- a/apps/app/src/outOfScope.ts",
          "+++ b/apps/app/src/outOfScope.ts",
          "@@ -1,1 +1,2 @@",
          " export const y = 1;",
          "+export const z = 2;",
        ].join("\n");

        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "" })),
        );

        const testLayer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner,
          changedFiles: ["apps/app/src/inScope.ts", "apps/app/src/outOfScope.ts"],
          gitExecute: (gitInput) =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: mockRawGitDiff(
                gitInput.args,
                ["apps/app/src/inScope.ts", "apps/app/src/outOfScope.ts"],
                diffText,
              ),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        });

        const diffResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff(
            {
              runId: TrimmedNonEmptyString.make("run-forbidden-diff"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
            },
            {
              checklistItem: {
                id: "item-forbid",
                files: ["apps/app/src/inScope.ts"],
              },
            },
          );
        }).pipe(Effect.provide(testLayer));

        assert.strictEqual(diffResult.status, "failed");
        assert.isTrue(
          diffResult.diagnostics.some(
            (d) => d.file === "apps/app/src/inScope.ts" && d.line === 2 && d.code === "// TODO",
          ),
        );
        assert.isTrue(
          diffResult.diagnostics.some(
            (d) => d.file === "apps/app/src/outOfScope.ts" && d.code === "out_of_scope_file",
          ),
        );
        assert.isUndefined(diffResult.partial);
        assert.strictEqual(diffResult.scopedChecksStatus, "passed");
        assert.deepStrictEqual(diffResult.scopeFindings, {
          count: 2,
          paths: ["apps/app/src/inScope.ts", "apps/app/src/outOfScope.ts"],
          pathsTruncated: false,
          rules: ["// TODO", "out_of_scope_file"],
        });

        const scopedResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: ScopedVerifyMode.make("lint"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/app/src/inScope.ts")],
            },
            {
              checklistItem: {
                id: "item-forbid",
                files: ["apps/app/src/inScope.ts"],
              },
            },
          );
        }).pipe(Effect.provide(testLayer));

        assert.strictEqual(scopedResult.passed, false);
        assert.isTrue(
          scopedResult.failures.some(
            (f) => f.file === "apps/app/src/inScope.ts" && f.line === 2 && f.code === "// TODO",
          ),
        );
        assert.isTrue(
          scopedResult.failures.some(
            (f) => f.file === "apps/app/src/outOfScope.ts" && f.code === "out_of_scope_file",
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("verifyDiff omits scopedChecksStatus when a partial run skips every check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-skipped-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-skipped-base-" });
      yield* fs.makeDirectory(path.join(workspaceRoot, "apps", "app", "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "package.json"),
        encodeJson({ name: "root", private: true }),
      );
      yield* fs.writeFileString(path.join(workspaceRoot, "README.md"), "# Docs\nmore\n");
      const changed = ["README.md", "apps/app/src/outOfScope.ts"];
      const diffText = [
        "diff --git a/README.md b/README.md",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1,1 +1,2 @@",
        " # Docs",
        "+more",
        "diff --git a/apps/app/src/outOfScope.ts b/apps/app/src/outOfScope.ts",
        "--- a/apps/app/src/outOfScope.ts",
        "+++ b/apps/app/src/outOfScope.ts",
        "@@ -1,1 +1,2 @@",
        " export const y = 1;",
        "+export const z = 2;",
      ].join("\n");
      const testLayer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: ChildProcessSpawner.make(() =>
          Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "" })),
        ),
        changedFiles: changed,
        gitExecute: (gitInput) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: mockRawGitDiff(gitInput.args, changed, diffText),
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
      });

      const result = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        return yield* service.verifyDiff(
          {
            runId: TrimmedNonEmptyString.make("run-all-skipped"),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            paths: [TrimmedNonEmptyString.make("README.md")],
            scopedOnly: true,
          },
          { checklistItem: { id: "item-docs", files: ["README.md"] } },
        );
      }).pipe(Effect.provide(testLayer));

      assert.isTrue(result.partial);
      assert.isTrue(result.checks.every((check) => check.status !== "passed"));
      assert.isUndefined(result.scopedChecksStatus);
      assert.strictEqual(result.status, "failed");
      assert.deepStrictEqual(result.scopeFindings, {
        count: 1,
        paths: ["apps/app/src/outOfScope.ts"],
        pathsTruncated: false,
        rules: ["out_of_scope_file"],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(["markers", "per-file failure", "scope only"] as const)(
    "linked verification gets complete same-base oversized diff evidence (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-oversized-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-oversized-base-" });
        const git = yield* GitVcsDriver.GitVcsDriver.pipe(
          Effect.provide(
            GitVcsDriver.layer.pipe(
              Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );
        const runGit = (args: ReadonlyArray<string>) =>
          git.execute({ operation: "oversized diff fixture", cwd: workspaceRoot, args });

        const payload = (char: string) => (char.repeat(980) + "\n").repeat(580);
        const largeFile = "large.txt";
        const otherLargeFile = "other-large.txt";
        const rustFile = "source.rs";
        const jsFile = "actual.test.js";
        const untrackedFile = "untracked.ts";
        const unrelatedFile = "unrelated.txt";

        const rustBase = "#[allow(dead_code)]\nfn old() {}\n\n\n\n\nfn changed() {}\n";
        const write = (file: string, content: string) =>
          fs.writeFileString(path.join(workspaceRoot, file), content);

        yield* runGit(["init"]);
        yield* runGit(["config", "core.autocrlf", "false"]);
        yield* runGit(["config", "user.email", "test@example.com"]);
        yield* runGit(["config", "user.name", "Test User"]);
        yield* write(largeFile, "// @ts-ignore pre-existing\n" + payload("a"));
        yield* write(otherLargeFile, payload("b"));
        yield* write(rustFile, rustBase);
        yield* write(jsFile, "let value = 0;\n");
        yield* write(unrelatedFile, "before\n");
        yield* runGit(["add", "--all"]);
        yield* runGit(["-c", "commit.gpgsign=false", "commit", "-m", "baseline"]);
        const baseSha = (yield* runGit(["rev-parse", "HEAD"])).stdout.trim();

        if (scenario === "markers") {
          yield* write(
            rustFile,
            rustBase +
              "fn iterator() { let _ = (0..3).skip(1); }\n#[allow(unused_variables)]\nfn new() {}\n",
          );
          yield* write(jsFile, 'let value = 0;\n++ value;\ntest.skip("not run", () => {});\n');
          yield* write(untrackedFile, "export const value = 1;\n// TODO: untracked marker\n");
          yield* runGit(["add", "--", rustFile]);
          yield* runGit(["-c", "commit.gpgsign=false", "commit", "-m", "rust changes after base"]);
        }
        yield* write(
          largeFile,
          "// @ts-ignore pre-existing\n" +
            payload("c") +
            (scenario === "markers" ? "// TODO: marker at end of large tracked file\n" : ""),
        );
        yield* write(otherLargeFile, payload("d"));
        if (scenario === "scope only") yield* write(unrelatedFile, "after\n");

        assert.isAbove(Number((yield* fs.stat(path.join(workspaceRoot, largeFile))).size), 524_288);
        const aggregate = yield* git.execute({
          operation: "measure oversized diff fixture",
          cwd: workspaceRoot,
          args: ["diff", "--no-color", baseSha, "--"],
          maxOutputBytes: 4_000_000,
        });
        assert.isAbove(Buffer.byteLength(aggregate.stdout), 1_000_000);

        const layer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner: ChildProcessSpawner.make(() =>
            Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" })),
          ),
          reviewGit: {
            listReviewChangedPaths: git.listReviewChangedPaths,
            execute: (input) =>
              scenario === "per-file failure" && input.args.includes(`:(top,literal)${largeFile}`)
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(1),
                    stdout: "",
                    stderr: "forced per-file read failure",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  })
                : git.execute(input),
          },
        });

        const [diffResult, scopedResult] = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const options = {
            checklistItem: {
              id: "oversized-diff",
              baseSha,
              files: [largeFile, otherLargeFile, rustFile, jsFile, untrackedFile],
            },
          };
          const cwd = TrimmedNonEmptyString.make(workspaceRoot);
          const files = [TrimmedNonEmptyString.make(rustFile)];
          const diffResult = yield* service.verifyDiff(
            {
              cwd,
              runId: TrimmedNonEmptyString.make("run-oversized-diff"),
              ...(scenario === "markers" ? { baseRef: TrimmedNonEmptyString.make("HEAD") } : {}),
              paths: files,
              scopedOnly: true,
            },
            options,
          );
          const scopedResult = yield* service.verify(
            {
              cwd,
              mode: ScopedVerifyMode.make("lint"),
              files,
            },
            options,
          );
          return [diffResult, scopedResult] as const;
        }).pipe(Effect.provide(layer));

        const expected =
          scenario === "markers"
            ? [
                [jsFile, 3, ".skip("],
                [largeFile, 582, "// TODO"],
                [rustFile, 9, "#[allow("],
                [untrackedFile, 2, "// TODO"],
              ]
            : scenario === "per-file failure"
              ? [[largeFile, undefined, "diff_evidence_incomplete"]]
              : [[unrelatedFile, undefined, "out_of_scope_file"]];
        const findings = (
          items: ReadonlyArray<{
            readonly file?: string;
            readonly line?: number;
            readonly code?: string;
          }>,
        ) => items.map(({ file, line, code }) => [file, line, code]).sort();

        assert.deepStrictEqual(findings(diffResult.diagnostics), expected);
        assert.deepStrictEqual(findings(scopedResult.failures), expected);
        if (scenario === "per-file failure") {
          assert.include(diffResult.diagnostics[0]?.message ?? "", "forced per-file read failure");
          assert.include(scopedResult.failures[0]?.message ?? "", "forced per-file read failure");
        }
        assert.strictEqual(diffResult.status, "failed");
        assert.strictEqual(scopedResult.passed, false);
        const expectedPaths = [...new Set(expected.map(([file]) => file as string))].sort();
        assert.isTrue(diffResult.partial);
        assert.isFalse(diffResult.checks.some((check) => check.status === "passed"));
        assert.isUndefined(diffResult.scopedChecksStatus);
        assert.strictEqual(diffResult.scopeFindings?.count, expected.length);
        assert.deepStrictEqual([...(diffResult.scopeFindings?.paths ?? [])].sort(), expectedPaths);
        assert.deepInclude(scopedResult.commandOutcome, { passed: true, exitCode: 0 });
        assert.deepStrictEqual(scopedResult.scopeFindings, diffResult.scopeFindings);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    "removed by the command",
    "created by the command",
    "removed during Git collection",
  ] as const)("linked verification scopes unrelated changes %s", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-final-scope-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-final-scope-base-" });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const runGit = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "final scope fixture", cwd: workspaceRoot, args });
      const target = "source.rs";
      const tracked = "unrelated.txt";
      const scratch = "unrelated-scratch.txt";
      const write = (file: string, content: string) =>
        fs.writeFileString(path.join(workspaceRoot, file), content);
      const addUnrelated = Effect.gen(function* () {
        yield* write(tracked, "changed\n");
        yield* write(scratch, "temporary test output\n");
      });
      const removeUnrelated = Effect.gen(function* () {
        yield* write(tracked, "original\n");
        yield* fs.remove(path.join(workspaceRoot, scratch));
      });

      yield* runGit(["init"]);
      yield* runGit(["config", "core.autocrlf", "false"]);
      yield* runGit(["config", "user.email", "test@example.com"]);
      yield* runGit(["config", "user.name", "Test User"]);
      yield* write(target, "fn existing() {}\n");
      yield* write(tracked, "original\n");
      yield* runGit(["add", "--", target, tracked]);
      yield* runGit(["-c", "commit.gpgsign=false", "commit", "-m", "baseline"]);
      const baseSha = (yield* runGit(["rev-parse", "HEAD"])).stdout.trim();
      yield* write(target, "fn existing() {}\nfn added() {}\n");

      const verifyCmd = "echo final-scope-fixture";
      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            let stdout = "[]";
            if (ChildProcess.isStandardCommand(command)) {
              const { args } = inspectChildCommand(command);
              if (args[0] === "test" || args.some((arg) => arg.includes(verifyCmd))) {
                if (scenario === "removed by the command") yield* removeUnrelated;
                if (scenario === "created by the command") yield* addUnrelated;
              }
              if (args[0] === "test")
                stdout = " Test Files  1 passed (1)\n      Tests  1 passed (1)\n";
            }
            return makeStaticHandle({ exitCode: 0, stdout });
          }),
        ),
        reviewGit: {
          listReviewChangedPaths: git.listReviewChangedPaths,
          execute: (input) =>
            git
              .execute(input)
              .pipe(
                Effect.tap(({ stdout }) =>
                  scenario === "removed during Git collection" &&
                  input.args[0] === "ls-files" &&
                  input.args.includes("--others") &&
                  stdout.includes(scratch)
                    ? removeUnrelated.pipe(Effect.orDie)
                    : Effect.void,
                ),
              ),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        const options = { checklistItem: { id: "final-scope", baseSha, files: [target] } };
        const cwd = TrimmedNonEmptyString.make(workspaceRoot);
        const files = [TrimmedNonEmptyString.make(target)];
        const startWithUnrelated = scenario !== "created by the command";

        if (startWithUnrelated) yield* addUnrelated;
        const diffResult = yield* service.verifyDiff(
          {
            cwd,
            runId: TrimmedNonEmptyString.make("run-final-scope"),
            paths: files,
            verifyCmd: TrimmedNonEmptyString.make(verifyCmd),
          },
          options,
        );

        if (startWithUnrelated) yield* addUnrelated;
        else yield* removeUnrelated;
        const scopedResult = yield* service.verify(
          { cwd, mode: ScopedVerifyMode.make("test"), files },
          options,
        );

        for (const findings of [diffResult.diagnostics, scopedResult.failures]) {
          const scope = findings.filter(({ code }) => code === "out_of_scope_file");
          assert.deepStrictEqual(
            scope.map(({ file }) => file).sort(),
            scenario === "created by the command" ? [scratch, tracked] : [],
          );
          if (scenario === "removed during Git collection") {
            for (const kind of ["tracked", "untracked"]) {
              assert.isTrue(
                findings.some(
                  ({ code, message }) =>
                    code === "diff_evidence_incomplete" &&
                    message.includes(`The ${kind} inventory changed`),
                ),
              );
            }
          } else {
            assert.lengthOf(findings, scope.length);
          }
        }
        const passed = scenario === "removed by the command";
        assert.strictEqual(diffResult.status, passed ? "passed" : "failed");
        assert.strictEqual(scopedResult.passed, passed);
      }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    "late tracked edit",
    "already dirty tracked file",
    "already dirty fallback file",
    "late untracked edit",
    "retained base file",
    "metadata-only rename",
    "source marked binary",
    "source marked binary with unreadable text",
    "clean source marked binary",
    "binary asset",
    "ignored submodule",
    "named base",
    "base-less item with caller base",
    "abbreviated base",
    "unresolved base",
    "diverged base",
  ] as const)("linked verification reconciles Git evidence (%s)", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-evidence-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-evidence-base-" });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const runGit = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "linked diff evidence fixture", cwd: workspaceRoot, args });
      const file = "tracked source.rs";
      const renamedFile = "renamed source.rs";
      const untrackedFile = "untracked source.rs";
      const unrelatedFile = "shared change.txt";
      const asset = "image.png";
      const submodule = "unrelated-module";
      const baseContent = "#[allow(dead_code)]\nfn existing() {}\n";
      const untrackedContent = "fn added() {}\n";
      const cleanEdit = baseContent + untrackedContent;
      const forbiddenEdit = baseContent + "#[allow(unused_variables)]\nfn added() {}\n";
      const write = (content: string, target = file) =>
        fs.writeFileString(path.join(workspaceRoot, target), content);
      yield* runGit(["init"]);
      yield* runGit(["config", "core.autocrlf", "false"]);
      yield* runGit(["config", "user.email", "test@example.com"]);
      yield* runGit(["config", "user.name", "Test User"]);
      yield* write(baseContent);
      yield* write("original\n", unrelatedFile);
      yield* runGit(["add", "--", file, unrelatedFile]);
      const runSubmoduleGit = (args: ReadonlyArray<string>) =>
        git.execute({
          operation: "linked submodule fixture",
          cwd: path.join(workspaceRoot, submodule),
          args,
        });
      const commitSubmodule = (message: string) =>
        runSubmoduleGit(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", message]);
      if (scenario === "ignored submodule") {
        yield* fs.makeDirectory(path.join(workspaceRoot, submodule));
        yield* runSubmoduleGit(["init"]);
        yield* runSubmoduleGit(["config", "user.email", "test@example.com"]);
        yield* runSubmoduleGit(["config", "user.name", "Test User"]);
        yield* commitSubmodule("first");
        const oid = (yield* runSubmoduleGit(["rev-parse", "HEAD"])).stdout.trim();
        yield* write(
          `[submodule "${submodule}"]\n\tpath = ${submodule}\n\turl = ./${submodule}\n\tignore = all\n`,
          ".gitmodules",
        );
        yield* runGit(["add", "--", ".gitmodules"]);
        yield* runGit(["update-index", "--add", "--cacheinfo", `160000,${oid},${submodule}`]);
      }
      yield* runGit(["-c", "commit.gpgsign=false", "commit", "-m", "baseline"]);
      const initialSha = (yield* runGit(["rev-parse", "HEAD"])).stdout.trim();
      if (scenario === "ignored submodule") {
        yield* commitSubmodule("second");
        yield* write(cleanEdit);
        const diffPaths = ["--name-only", "HEAD", "--", submodule];
        assert.strictEqual((yield* runGit(["diff", ...diffPaths])).stdout, "");
        assert.strictEqual(
          (yield* runGit(["diff", "--ignore-submodules=none", ...diffPaths])).stdout.trim(),
          submodule,
        );
      }
      const namedRef = "refs/heads/checklist-base";
      const usesCallerBase = scenario === "base-less item with caller base";
      let baseSha = initialSha;
      if (scenario === "diverged base") {
        yield* runGit(["switch", "-c", "checklist-base"]);
        yield* write("same on both tips\n", unrelatedFile);
        yield* runGit(["add", "--", unrelatedFile]);
        yield* runGit(["-c", "commit.gpgsign=false", "commit", "-m", "recorded base"]);
        baseSha = (yield* runGit(["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(["switch", "-c", "candidate", initialSha]);
        yield* write("same on both tips\n", unrelatedFile);
      }
      if (scenario === "named base" || usesCallerBase) {
        yield* runGit(["update-ref", namedRef, initialSha]);
        if (!usesCallerBase) baseSha = namedRef;
      }
      if (scenario === "abbreviated base") baseSha = initialSha.slice(0, 12);
      if (scenario === "unresolved base") baseSha = "refs/heads/missing-checklist-base";
      const hasCommittedMarker =
        scenario === "named base" ||
        scenario === "abbreviated base" ||
        scenario === "diverged base" ||
        usesCallerBase;
      if (hasCommittedMarker) {
        yield* write(forbiddenEdit);
        yield* runGit(["add", "--", file, unrelatedFile]);
        yield* runGit(["-c", "commit.gpgsign=false", "commit", "-m", "candidate"]);
      }
      const editTracked =
        scenario === "late tracked edit" ||
        scenario === "already dirty tracked file" ||
        scenario === "already dirty fallback file";
      if (editTracked && scenario !== "late tracked edit") yield* write(cleanEdit);
      if (scenario === "late untracked edit") yield* write(untrackedContent, untrackedFile);
      if (scenario === "retained base file") yield* runGit(["rm", "--cached", "--", file]);
      if (scenario === "metadata-only rename") yield* runGit(["mv", "--", file, renamedFile]);
      if (
        scenario === "source marked binary" ||
        scenario === "source marked binary with unreadable text" ||
        scenario === "clean source marked binary"
      ) {
        yield* write("*.rs -diff\n", ".git/info/attributes");
        const overLimitAddition = `// ${"x".repeat(1_024)}\n`.repeat(4_096);
        yield* write(
          scenario === "clean source marked binary"
            ? cleanEdit
            : scenario === "source marked binary with unreadable text"
              ? forbiddenEdit + overLimitAddition
              : forbiddenEdit,
        );
        assert.match((yield* runGit(["diff", "HEAD", "--", file])).stdout, /^Binary files /m);
      }
      if (scenario === "binary asset") {
        yield* write("\0original\n", asset);
        yield* runGit(["add", "--", asset]);
        yield* runGit(["-c", "commit.gpgsign=false", "commit", "-m", "binary asset"]);
        baseSha = (yield* runGit(["rev-parse", "HEAD"])).stdout.trim();
        yield* write("\0modified\n#[allow(dead_code)]\n", asset);
        yield* write(cleanEdit);
        assert.match((yield* runGit(["diff", "HEAD", "--", asset])).stdout, /^Binary files /m);
      }
      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: ChildProcessSpawner.make(() =>
          Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" })),
        ),
        reviewGit: {
          listReviewChangedPaths: (input) =>
            git
              .listReviewChangedPaths(input)
              .pipe(
                Effect.tap(() =>
                  usesCallerBase
                    ? runGit(["update-ref", namedRef, "HEAD"]).pipe(Effect.orDie)
                    : Effect.void,
                ),
              ),
          execute: (input) =>
            git.execute(input).pipe(
              Effect.map((result) =>
                scenario === "already dirty fallback file" &&
                input.args.includes("--patch") &&
                !input.args.includes(`:(top,literal)${file}`)
                  ? { ...result, stdoutTruncated: true }
                  : result,
              ),
              Effect.tap((result) =>
                editTracked && input.args.includes("--patch") && !result.stdoutTruncated
                  ? write(forbiddenEdit).pipe(Effect.orDie)
                  : scenario === "late untracked edit" && input.args.includes("--no-index")
                    ? write(forbiddenEdit, untrackedFile).pipe(Effect.orDie)
                    : Effect.void,
              ),
            ),
        },
      });

      const [diffResult, scopedResult] = yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        const options = {
          checklistItem: {
            id: "linked-evidence",
            ...(usesCallerBase ? {} : { baseSha }),
            files: [file, renamedFile, untrackedFile, asset],
          },
        };
        const cwd = TrimmedNonEmptyString.make(workspaceRoot);
        const files = [
          TrimmedNonEmptyString.make(scenario === "metadata-only rename" ? renamedFile : file),
        ];
        const diffResult = yield* service.verifyDiff(
          {
            cwd,
            runId: TrimmedNonEmptyString.make("run-linked-evidence"),
            baseRef: TrimmedNonEmptyString.make(usesCallerBase ? namedRef : "HEAD"),
          },
          options,
        );
        if (editTracked) yield* write(scenario === "late tracked edit" ? baseContent : cleanEdit);
        if (scenario === "late untracked edit") yield* write(untrackedContent, untrackedFile);
        const scopedResult = yield* service.verify(
          { cwd, mode: ScopedVerifyMode.make("lint"), files },
          options,
        );
        return [diffResult, scopedResult] as const;
      }).pipe(Effect.provide(layer));

      const passed =
        scenario === "metadata-only rename" ||
        scenario === "clean source marked binary" ||
        scenario === "binary asset";
      const expected = passed
        ? []
        : hasCommittedMarker || scenario === "source marked binary"
          ? [[file, "#[allow("]]
          : scenario === "ignored submodule"
            ? [[submodule, "out_of_scope_file"]]
            : [
                [
                  scenario === "unresolved base"
                    ? "."
                    : scenario === "late untracked edit"
                      ? untrackedFile
                      : file,
                  "diff_evidence_incomplete",
                ],
              ];
      assert.deepStrictEqual(
        [
          diffResult.diagnostics.map(({ file, code }) => [file, code]),
          scopedResult.failures.map(({ file, code }) => [file, code]),
        ],
        [expected, usesCallerBase ? [] : expected],
      );
      assert.strictEqual(diffResult.status, passed ? "passed" : "failed");
      assert.strictEqual(scopedResult.passed, passed || usesCallerBase);
      if (scenario === "source marked binary") {
        assert.strictEqual(diffResult.diagnostics[0]?.line, 3);
        assert.strictEqual(scopedResult.failures[0]?.line, 3);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { location: "tracked", gitPatch: "binary", filename: "ordinary" },
    { location: "tracked", gitPatch: "text", filename: "ordinary" },
    { location: "untracked", gitPatch: "binary", filename: "ordinary" },
    { location: "untracked", gitPatch: "text", filename: "ordinary" },
    { location: "tracked", gitPatch: "binary", filename: "Unicode separators" },
    { location: "untracked", gitPatch: "binary", filename: "Unicode separators" },
  ] as const)(
    "rejects NUL bytes in linked $location source patches reported as $gitPatch ($filename)",
    ({ location, gitPatch, filename }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-nul-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-nul-base-" });
        const git = yield* GitVcsDriver.GitVcsDriver.pipe(
          Effect.provide(
            GitVcsDriver.layer.pipe(
              Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );
        const runGit = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
          git.execute({
            operation: "NUL source diff fixture",
            cwd: workspaceRoot,
            args,
            allowNonZeroExit,
          });
        const file =
          filename === "Unicode separators"
            ? "encoded\u2028source\u2029file.ts"
            : "encoded source.ts";
        const adjacent = "readable source.ts";
        const files = [file, adjacent].map((name) => TrimmedNonEmptyString.make(name));
        const cwd = TrimmedNonEmptyString.make(workspaceRoot);
        const clean = "export const added = true;\n";
        const write = (name: string, content: string) =>
          fs.writeFileString(path.join(workspaceRoot, name), content);
        yield* runGit(["init"]);
        yield* runGit(["config", "core.autocrlf", "false"]);
        yield* runGit(["config", "core.quotePath", "false"]);
        yield* runGit(["config", "user.email", "test@example.com"]);
        yield* runGit(["config", "user.name", "Test User"]);
        yield* write(adjacent, "export const adjacent = false;\n");
        if (location === "tracked") yield* write(file, "export const initial = true;\n");
        yield* runGit(["add", "--", "."]);
        yield* runGit(["-c", "commit.gpgsign=false", "commit", "-m", "baseline"]);
        const baseSha = (yield* runGit(["rev-parse", "HEAD"])).stdout.trim();
        yield* write(adjacent, "export const adjacent = true;\n");
        yield* write(file, clean);

        yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const options = { checklistItem: { id: "linked-nul", baseSha, files } };
          const verifyBoth = Effect.fn("verifyBoth")(function* (runId: string) {
            const diff = yield* service.verifyDiff(
              { cwd, runId: TrimmedNonEmptyString.make(runId) },
              options,
            );
            const scoped = yield* service.verify(
              { cwd, mode: ScopedVerifyMode.make("lint"), files },
              options,
            );
            return [
              { passed: diff.status === "passed", findings: diff.diagnostics },
              { passed: scoped.passed, findings: scoped.failures },
            ].map(({ passed, findings }) => ({
              passed,
              findings: findings.map(({ file, line, code }) => ({ file, line, code })),
            }));
          });

          assert.deepStrictEqual(yield* verifyBoth("run-readable"), [
            { passed: true, findings: [] },
            { passed: true, findings: [] },
          ]);

          // Git's binary detection only samples the start of the file.
          const prefix = gitPatch === "text" ? "// " + "x".repeat(9_000) + "\n" : "";
          yield* fs.writeFile(
            path.join(workspaceRoot, file),
            Buffer.concat([
              Buffer.from(prefix),
              Buffer.from("\uFEFF// @ts-ignore\n" + clean, "utf16le"),
            ]),
          );
          const gitArgs =
            location === "tracked"
              ? ["diff", "HEAD", "--", file]
              : ["diff", "--no-index", "--", "/dev/null", "./" + file];
          const { stdout } = yield* runGit(gitArgs, location === "untracked");
          if (gitPatch === "binary") {
            const notice = stdout.split("\n").find((line) => line.startsWith("Binary files "));
            assert.include(notice ?? "", file);
          } else {
            assert.match(stdout, /^@@ /m);
            assert.include(stdout, "\0");
          }

          const failure = {
            passed: false,
            findings: [{ file, line: undefined, code: "diff_evidence_incomplete" }],
          };
          assert.deepStrictEqual(yield* verifyBoth("run-unreadable"), [failure, failure]);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot,
              baseDir,
              spawner: ChildProcessSpawner.make(() =>
                Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" })),
              ),
              reviewGit: git,
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps unrelated untracked inventory out of path-scoped diff verification", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-pathspec-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-pathspec-base-" });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const runGit = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "scoped inventory fixture", cwd: workspaceRoot, args });
      const write = (file: string, contents: string) =>
        fs.writeFileString(path.join(workspaceRoot, file), contents);
      const literalFile = "literal[ab].ts";
      const cleanFile = "clean[ab].ts";
      const marker = "// TODO: follow up\n";
      yield* runGit(["init"]);
      yield* fs.makeDirectory(path.join(workspaceRoot, "src", "nested"), { recursive: true });
      yield* fs.makeDirectory(path.join(workspaceRoot, "src-other"));
      yield* write(cleanFile, "export const clean = true;\n");
      yield* write("cleana.ts", marker);
      yield* write(literalFile, marker);
      yield* write("literala.ts", marker);
      yield* write("src/tracked.ts", marker);
      yield* write("src/nested/untracked.ts", marker);
      yield* write("src-other/untracked.ts", marker);
      yield* runGit(["add", "--", "src/tracked.ts"]);
      for (const index of Array.from({ length: 16 }, (_, index) => index)) {
        yield* write(`unrelated-${index}-inventory.ts`, "");
      }

      // Use a reduced output budget to exercise Git's real overflow without thousands of files.
      const maxOutputBytes = 128;
      const inventory = yield* runGit(["ls-files", "--others", "--exclude-standard", "-z", "--"]);
      assert.isAbove(Buffer.byteLength(inventory.stdout), maxOutputBytes);

      yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        const verifyDiff = (scope: string, label: string, linked = false) =>
          service.verifyDiff(
            {
              runId: TrimmedNonEmptyString.make(`run-pathspec-${label}`),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: [TrimmedNonEmptyString.make(scope)],
            },
            linked ? { checklistItem: { id: "scoped-inventory", files: [scope] } } : undefined,
          );

        const clean = yield* verifyDiff(cleanFile, "clean");
        assert.deepStrictEqual(clean.diagnostics, []);
        assert.strictEqual(clean.status, "passed");

        const literal = yield* verifyDiff(literalFile, "literal");
        assert.deepStrictEqual(
          literal.diagnostics.map(({ file, line }) => [file, line]),
          [[literalFile, 1]],
        );

        const directory = yield* verifyDiff("src", "directory");
        assert.deepStrictEqual(directory.diagnostics.map(({ file, line }) => [file, line]).sort(), [
          ["src/nested/untracked.ts", 1],
          ["src/tracked.ts", 1],
        ]);

        const linked = yield* verifyDiff(cleanFile, "linked", true);
        assert.strictEqual(linked.status, "failed");
        assert.isTrue(
          linked.diagnostics.some(
            ({ code, message }) =>
              code === "diff_evidence_incomplete" &&
              message.includes("Could not list untracked paths"),
          ),
        );
      }).pipe(
        Effect.provide(
          makeTestLayer({
            workspaceRoot,
            baseDir,
            spawner: ChildProcessSpawner.make(() =>
              Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" })),
            ),
            reviewGit: {
              listReviewChangedPaths: git.listReviewChangedPaths,
              execute: (input) =>
                git.execute(input.args.includes("ls-files") ? { ...input, maxOutputBytes } : input),
            },
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("fails unlinked diff verification when the Git root is outside the workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-parent-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-parent-base-" });
      const workspaceRoot = path.join(repoRoot, "packages", "app");
      yield* fs.makeDirectory(workspaceRoot, { recursive: true });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const runGit = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "nested workspace fixture", cwd: repoRoot, args });
      const file = path.join(workspaceRoot, "example.ts");
      const nonGitDir = path.join(workspaceRoot, "non-git");
      yield* fs.makeDirectory(nonGitDir);
      yield* fs.writeFileString(file, "export const value = 1;\n");

      yield* Effect.gen(function* () {
        const service = yield* ReviewVerificationService.ReviewVerificationService;
        const verifyDiff = (cwd: string, label: string) =>
          service.verifyDiff({
            runId: TrimmedNonEmptyString.make(`run-nested-${label}`),
            cwd: TrimmedNonEmptyString.make(cwd),
            paths: [TrimmedNonEmptyString.make("example.ts")],
          });

        const nonGit = yield* verifyDiff(nonGitDir, "non-git");
        assert.strictEqual(nonGit.status, "passed");
        assert.deepStrictEqual(nonGit.diagnostics, []);

        yield* runGit(["init"]);
        yield* runGit(["add", "--", "packages/app/example.ts"]);
        yield* runGit([
          "-c",
          "user.email=test@example.com",
          "-c",
          "user.name=Test User",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "baseline",
        ]);
        yield* fs.writeFileString(file, "export const value = 1;\n// TODO: follow up\n");

        const changed = yield* git.listReviewChangedPaths({ cwd: workspaceRoot, baseRef: "HEAD" });
        assert.strictEqual(changed.worktreeRoot, yield* fs.realPath(repoRoot));
        assert.deepStrictEqual(changed.files, ["packages/app/example.ts"]);

        const nested = yield* verifyDiff(workspaceRoot, "git");
        assert.deepStrictEqual(
          nested.diagnostics.map(({ file, code }) => [file, code]),
          [[".", "diff_evidence_incomplete"]],
        );
        assert.match(nested.diagnostics[0]?.message ?? "", /outside the authorized workspace/);
        assert.strictEqual(nested.status, "failed");
      }).pipe(
        Effect.provide(
          makeTestLayer({
            workspaceRoot,
            baseDir,
            spawner: ChildProcessSpawner.make(() =>
              Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" })),
            ),
            reviewGit: git,
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(["unlinked diff", "linked diff", "linked scoped"] as const)(
    "verifies staged sources on an unborn HEAD only for an implicit base (%s)",
    (entryPoint) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-unborn-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-unborn-base-" });
        const git = yield* GitVcsDriver.GitVcsDriver.pipe(
          Effect.provide(
            GitVcsDriver.layer.pipe(
              Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );
        const runGit = (args: ReadonlyArray<string>) =>
          git.execute({ operation: "unborn diff evidence fixture", cwd: workspaceRoot, args });
        yield* runGit(["init"]);
        const file = "source.rs";
        const cwd = TrimmedNonEmptyString.make(workspaceRoot);
        const cwdFile = TrimmedNonEmptyString.make(file);
        yield* fs.writeFileString(path.join(workspaceRoot, file), "fn existing() {}\n");
        yield* runGit(["add", "--", file]);

        yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const checklistItem = { id: "unborn-evidence", files: [file] };
          const verifyStaged = (label: string, baseRef?: typeof TrimmedNonEmptyString.Type) =>
            entryPoint === "linked scoped"
              ? service
                  .verify(
                    { cwd, mode: ScopedVerifyMode.make("lint"), files: [cwdFile] },
                    {
                      checklistItem: {
                        ...checklistItem,
                        ...(baseRef === undefined ? {} : { baseSha: baseRef }),
                      },
                    },
                  )
                  .pipe(Effect.map(({ passed, failures }) => ({ passed, findings: failures })))
              : service
                  .verifyDiff(
                    {
                      cwd,
                      runId: TrimmedNonEmptyString.make(`run-unborn-${label}`),
                      ...(baseRef === undefined ? {} : { baseRef }),
                    },
                    entryPoint === "linked diff" ? { checklistItem } : undefined,
                  )
                  .pipe(
                    Effect.map(({ status, diagnostics }) => ({
                      passed: status === "passed",
                      findings: diagnostics,
                    })),
                  );

          const clean = yield* verifyStaged("clean");
          assert.deepStrictEqual(clean.findings, []);
          assert.strictEqual(clean.passed, true);

          const explicitHead = yield* verifyStaged("explicit", TrimmedNonEmptyString.make("HEAD"));
          assert.deepStrictEqual(
            explicitHead.findings.map(({ code }) => code),
            ["diff_evidence_incomplete"],
          );
          assert.strictEqual(explicitHead.passed, false);

          yield* fs.writeFileString(
            path.join(workspaceRoot, file),
            "fn existing() {}\n#[allow(dead_code)]\nfn added() {}\n",
          );
          yield* runGit(["add", "--", file]);
          const forbidden = yield* verifyStaged("forbidden");
          assert.deepStrictEqual(
            forbidden.findings.map(({ file, line, code }) => [file, line, code]),
            [[file, 2, "#[allow("]],
          );
          assert.strictEqual(forbidden.passed, false);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot,
              baseDir,
              spawner: ChildProcessSpawner.make(() =>
                Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" })),
              ),
              reviewGit: git,
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "tracks <3 retries vs >=3 identical root errors, performs scoped shared-checkout restore, and skips retry mutation for independentReviewer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-breaker-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-breaker-base-" });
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
        yield* fs.writeFileString(
          path.join(appSrcDir, "target.ts"),
          "export const x: string = 1;\n",
        );

        const teamThreadId = ThreadId.make("thread:team-breaker");
        const coderThreadId = ThreadId.make("thread:coder-breaker");
        const reviewerThreadId = ThreadId.make("thread:reviewer-breaker");
        const baseSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

        const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir);
        const scope = yield* Effect.gen(function* () {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* mutateTeamChecklist(teamScope, {
            action: "set",
            items: [
              {
                id: "item-breaker",
                text: "Fix type error",
                status: "in_progress",
                owner: "Coder",
                files: ["apps/app/src/target.ts"],
                baseSha,
              },
            ],
          });
          yield* recordTeamDelegatedTaskContext(teamScope, {
            taskId: NodeId.make("task-coder"),
            childThreadId: coderThreadId,
            checklistItemId: "item-breaker",
            ownerRole: "implementation",
            baseSha,
          });
          yield* recordTeamDelegatedTaskContext(teamScope, {
            taskId: NodeId.make("task-reviewer"),
            childThreadId: reviewerThreadId,
            checklistItemId: "item-breaker",
            ownerRole: "review",
            baseSha,
          });
          return teamScope;
        }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

        const gitCalls: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeStaticHandle({
              exitCode: 2,
              stdout:
                "src/target.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.\n",
            }),
          ),
        );

        const testLayer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner,
          changedFiles: ["apps/app/src/target.ts"],
          gitExecute: (gitInput) =>
            Effect.sync(() => {
              gitCalls.push(gitInput.args);
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }),
        });

        // Read-only independentReviewer run fails verify without mutating retries
        const reviewerRun = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: ScopedVerifyMode.make("typecheck"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/app/src/target.ts")],
            },
            {
              teamScope: scope,
              checklistItemId: "item-breaker",
              callerThreadId: reviewerThreadId,
              isIndependentReviewer: true,
              isolation: "shared",
            },
          );
        }).pipe(Effect.provide(testLayer));
        assert.strictEqual(reviewerRun.passed, false);

        const afterReviewer = yield* readTeamChecklist(scope);
        const itemAfterReviewer = afterReviewer.items.find((i) => i.id === "item-breaker");
        assert.strictEqual(itemAfterReviewer?.verificationRetryCount ?? 0, 0);
        assert.strictEqual(itemAfterReviewer?.circuitBreakerTripped ?? false, false);

        // Coder attempts 1 and 2 (<3) do not trip breaker or invoke git restore
        for (const attempt of [1, 2]) {
          const result = yield* Effect.gen(function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            return yield* service.verify(
              {
                mode: ScopedVerifyMode.make("typecheck"),
                cwd: TrimmedNonEmptyString.make(workspaceRoot),
                files: [TrimmedNonEmptyString.make("apps/app/src/target.ts")],
              },
              {
                teamScope: scope,
                checklistItemId: "item-breaker",
                callerThreadId: coderThreadId,
                isolation: "shared",
              },
            );
          }).pipe(Effect.provide(testLayer));
          assert.strictEqual(result.passed, false);
          assert.isFalse(result.failures.some((f) => f.code === "circuit_breaker_tripped"));

          const checklist = yield* readTeamChecklist(scope);
          const item = checklist.items.find((i) => i.id === "item-breaker");
          assert.strictEqual(item?.verificationRetryCount, attempt);
          assert.strictEqual(item?.consecutiveSameRootErrorCount, attempt);
          assert.strictEqual(item?.circuitBreakerTripped ?? false, false);
          if (attempt === 2) {
            assert.strictEqual(item?.lessonDistillationStatus, "required");
          }
        }
        assert.isFalse(
          gitCalls.some(
            (args) => args[0] === "reset" || args[0] === "clean" || args[0] === "checkout",
          ),
        );

        // Coder attempt 3 (>=3 identical root errors) trips breaker and executes ONLY scoped git checkout in shared checkout
        const attempt3 = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: ScopedVerifyMode.make("typecheck"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/app/src/target.ts")],
            },
            {
              teamScope: scope,
              checklistItemId: "item-breaker",
              callerThreadId: coderThreadId,
              isolation: "shared",
            },
          );
        }).pipe(Effect.provide(testLayer));

        assert.strictEqual(attempt3.passed, false);
        const breakerFailure = attempt3.failures.find((f) => f.code === "circuit_breaker_tripped");
        assert.isDefined(breakerFailure);
        assert.strictEqual(breakerFailure!.message.split("\n").length, 3);
        assert.include(breakerFailure!.message, baseSha);

        const afterTrip = yield* readTeamChecklist(scope);
        const trippedItem = afterTrip.items.find((i) => i.id === "item-breaker");
        assert.strictEqual(trippedItem?.circuitBreakerTripped, true);
        assert.strictEqual(trippedItem?.status, "blocked");

        assert.isFalse(gitCalls.some((args) => args[0] === "reset"));
        assert.isFalse(gitCalls.some((args) => args[0] === "clean"));
        assert.isTrue(
          gitCalls.some(
            (args) =>
              args[0] === "checkout" &&
              args[1] === baseSha &&
              args[2] === "--" &&
              args[3] === ":(literal)apps/app/src/target.ts",
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  const trackedPath = TrimmedNonEmptyString.make("tracked.ts");
  it.live.each([
    { paths: [trackedPath] },
    { scopedOnly: true },
    { paths: [trackedPath], scopedOnly: false },
    { paths: [trackedPath], scopedOnly: true },
  ] as const)(
    "reserves checklist retries and worktree rollback for full diff checks after three identical failures (partial input %j)",
    (partialScope) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-wt-breaker-base-" });
        const mainRepo = yield* fs.makeTempDirectoryScoped({ prefix: "ec-wt-breaker-main-" });
        const worktreeDir = path.join(baseDir, "isolated-wt");

        const runGit = (cwd: string, args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* realSpawner.spawn(ChildProcess.make("git", args, { cwd }));
              const [stdout, stderr, exitCode] = yield* Effect.all(
                [
                  Stream.mkString(Stream.decodeText(handle.stdout)),
                  Stream.mkString(Stream.decodeText(handle.stderr)),
                  handle.exitCode,
                ],
                { concurrency: 3 },
              );
              if (Number(exitCode) !== 0) {
                return yield* Effect.die(`git ${args.join(" ")} failed: ${stderr}`);
              }
              return stdout.trim();
            }),
          );

        yield* runGit(mainRepo, ["init"]);
        yield* runGit(mainRepo, ["config", "user.email", "test@example.com"]);
        yield* runGit(mainRepo, ["config", "user.name", "Test User"]);
        yield* fs.writeFileString(path.join(mainRepo, "tracked.ts"), "export const v = 1;\n");
        yield* fs.writeFileString(path.join(mainRepo, "sibling.txt"), "base\n");
        yield* runGit(mainRepo, ["add", "tracked.ts", "sibling.txt"]);
        yield* runGit(mainRepo, ["commit", "-m", "initial clean commit"]);
        const baseSha = yield* runGit(mainRepo, ["rev-parse", "HEAD"]);
        yield* runGit(mainRepo, ["worktree", "add", "-b", "wt-breaker", worktreeDir, baseSha]);

        // Dirty the isolated worktree with a tracked edit AND an untracked file
        yield* fs.writeFileString(path.join(worktreeDir, "tracked.ts"), "export const v = 999;\n");
        yield* fs.writeFileString(path.join(worktreeDir, "sibling.txt"), "pending edit\n");
        yield* fs.writeFileString(path.join(worktreeDir, "stray-untracked.tmp"), "junk\n");
        // Also leave a local edit in mainRepo to confirm mainRepo is untouched
        yield* fs.writeFileString(path.join(mainRepo, "main-keep.tmp"), "keep-main\n");

        const teamThreadId = ThreadId.make("thread:team-wt-breaker");
        const configLayer = ServerConfig.layerTest(mainRepo, baseDir);
        const scope = yield* Effect.gen(function* () {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* mutateTeamChecklist(teamScope, {
            action: "set",
            items: [
              {
                id: "item-wt-breaker",
                text: "Implement feature in worktree",
                status: "in_progress",
                owner: "Coder",
                files: ["tracked.ts"],
                baseSha,
              },
            ],
          });
          return teamScope;
        }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

        const mockStepSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeStaticHandle({
              exitCode: 1,
              stderr: "AssertionError: expected 1 to equal 2\n",
            }),
          ),
        );

        const realGitLayer = GitVcsDriver.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, realSpawner)),
          Layer.provide(configLayer),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const testLayer = ReviewVerificationService.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin" })),
          Layer.provide(KnownWorkspaces.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () =>
                Effect.succeed([
                  {
                    id: ProjectId.make("project-wt"),
                    title: "Worktree Project",
                    workspaceRoot: mainRepo,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                ]),
            }),
          ),
          Layer.provide(realGitLayer),
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, mockStepSpawner)),
          Layer.provide(
            ServerSettings.ServerSettingsService.layerTest({
              worktreesDirectory: baseDir,
              previousWorktreesDirectories: [],
            }),
          ),
          Layer.provide(configLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        const before = yield* readTeamChecklist(scope);
        yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          for (const attempt of [1, 2, 3]) {
            const result = yield* service.verifyDiff(
              {
                runId: TrimmedNonEmptyString.make(`partial-${attempt}`),
                cwd: TrimmedNonEmptyString.make(worktreeDir),
                ...partialScope,
              },
              { teamScope: scope, checklistItemId: "item-wt-breaker" },
            );
            assert.strictEqual(result.status, "failed");
          }
        }).pipe(Effect.provide(testLayer));
        assert.deepStrictEqual(
          {
            items: (yield* readTeamChecklist(scope)).items,
            sibling: yield* fs.readFileString(path.join(worktreeDir, "sibling.txt")),
            untracked: yield* fs.exists(path.join(worktreeDir, "stray-untracked.tmp")),
          },
          { items: before.items, sibling: "pending edit\n", untracked: true },
        );

        let thirdResult: Awaited<ReturnType<typeof Effect.runPromise>> | undefined;
        for (const attempt of [1, 2, 3]) {
          const res = yield* Effect.gen(function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            return yield* service.verifyDiff(
              {
                runId: TrimmedNonEmptyString.make(`run-wt-${attempt}`),
                cwd: TrimmedNonEmptyString.make(worktreeDir),
                verifyCmd: TrimmedNonEmptyString.make("vp test run tracked.test.ts"),
              },
              {
                teamScope: scope,
                checklistItemId: "item-wt-breaker",
              },
            );
          }).pipe(Effect.provide(testLayer));
          assert.strictEqual(res.status, "failed");
          if (attempt === 3) {
            thirdResult = res;
            const breakerDiag = res.diagnostics.find((d) => d.code === "circuit_breaker_tripped");
            assert.isDefined(breakerDiag);
            assert.strictEqual(breakerDiag!.message.split("\n").length, 3);
            assert.include(breakerDiag!.message, baseSha);
          }
        }
        assert.isDefined(thirdResult);

        // Worktree tracked file restored to baseSha and untracked file removed
        const restoredTracked = yield* fs.readFileString(path.join(worktreeDir, "tracked.ts"));
        assert.strictEqual(restoredTracked, "export const v = 1;\n");
        const strayExists = yield* fs.exists(path.join(worktreeDir, "stray-untracked.tmp"));
        assert.strictEqual(strayExists, false);
        // Main repo untouched
        const mainKeepExists = yield* fs.exists(path.join(mainRepo, "main-keep.tmp"));
        assert.strictEqual(mainKeepExists, true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "never runs git reset --hard or git clean -fd on a non-worktree repo even when isolation='worktree' is passed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-nonwt-breaker-base-" });
        const regularRepo = yield* fs.makeTempDirectoryScoped({ prefix: "ec-nonwt-breaker-repo-" });

        const runGit = (cwd: string, args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* realSpawner.spawn(ChildProcess.make("git", args, { cwd }));
              const [stdout, stderr, exitCode] = yield* Effect.all(
                [
                  Stream.mkString(Stream.decodeText(handle.stdout)),
                  Stream.mkString(Stream.decodeText(handle.stderr)),
                  handle.exitCode,
                ],
                { concurrency: 3 },
              );
              if (Number(exitCode) !== 0) {
                return yield* Effect.die(`git ${args.join(" ")} failed: ${stderr}`);
              }
              return stdout.trim();
            }),
          );

        yield* runGit(regularRepo, ["init"]);
        yield* runGit(regularRepo, ["config", "user.email", "test@example.com"]);
        yield* runGit(regularRepo, ["config", "user.name", "Test User"]);
        yield* fs.writeFileString(path.join(regularRepo, "tracked.ts"), "export const v = 1;\n");
        yield* fs.writeFileString(path.join(regularRepo, "unrelated.ts"), "export const u = 1;\n");
        yield* runGit(regularRepo, ["add", "tracked.ts", "unrelated.ts"]);
        yield* runGit(regularRepo, ["commit", "-m", "initial commit"]);
        const baseSha = yield* runGit(regularRepo, ["rev-parse", "HEAD"]);

        // Dirty scoped file, unrelated tracked file, AND create an untracked user file
        yield* fs.writeFileString(path.join(regularRepo, "tracked.ts"), "export const v = 999;\n");
        yield* fs.writeFileString(path.join(regularRepo, "unrelated.ts"), "export const u = 42;\n");
        yield* fs.writeFileString(path.join(regularRepo, "user-untracked.tmp"), "keep-me\n");

        const teamThreadId = ThreadId.make("thread:team-nonwt-breaker");
        const configLayer = ServerConfig.layerTest(regularRepo, baseDir);
        const scope = yield* Effect.gen(function* () {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* mutateTeamChecklist(teamScope, {
            action: "set",
            items: [
              {
                id: "item-nonwt-breaker",
                text: "Edit tracked.ts in non-worktree secondary repo",
                status: "in_progress",
                owner: "Coder",
                files: ["tracked.ts"],
                baseSha,
              },
            ],
          });
          return teamScope;
        }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

        const mockStepSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeStaticHandle({
              exitCode: 1,
              stderr: "AssertionError: persistent non-worktree failure\n",
            }),
          ),
        );

        const realGitLayer = GitVcsDriver.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, realSpawner)),
          Layer.provide(configLayer),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const testLayer = ReviewVerificationService.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin" })),
          Layer.provide(KnownWorkspaces.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () =>
                Effect.succeed([
                  {
                    id: ProjectId.make("project-nonwt"),
                    title: "Regular Repo Project",
                    workspaceRoot: regularRepo,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                ]),
            }),
          ),
          Layer.provide(realGitLayer),
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, mockStepSpawner)),
          Layer.provide(
            ServerSettings.ServerSettingsService.layerTest({
              worktreesDirectory: baseDir,
              previousWorktreesDirectories: [],
            }),
          ),
          Layer.provide(configLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        for (const attempt of [1, 2, 3]) {
          const res = yield* Effect.gen(function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            return yield* service.verifyDiff(
              {
                runId: TrimmedNonEmptyString.make(`run-nonwt-${attempt}`),
                cwd: TrimmedNonEmptyString.make(regularRepo),
                verifyCmd: TrimmedNonEmptyString.make("vp test run tracked.test.ts"),
              },
              {
                teamScope: scope,
                checklistItemId: "item-nonwt-breaker",
                isolation: "worktree",
              },
            );
          }).pipe(Effect.provide(testLayer));
          assert.strictEqual(res.status, "failed");
        }

        // Scoped tracked.ts is safely restored to baseSha via scoped checkout
        const restoredTracked = yield* fs.readFileString(path.join(regularRepo, "tracked.ts"));
        assert.strictEqual(restoredTracked, "export const v = 1;\n");
        // Unrelated tracked edits AND untracked files MUST survive (no git reset --hard / clean -fd)
        const unrelatedContent = yield* fs.readFileString(path.join(regularRepo, "unrelated.ts"));
        assert.strictEqual(unrelatedContent, "export const u = 42;\n");
        const untrackedExists = yield* fs.exists(path.join(regularRepo, "user-untracked.tmp"));
        assert.strictEqual(untrackedExists, true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "detects vite.config.ts run.tasks.typecheck and normalizes repo-root-prefixed files for subdirectory cwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-vite-tc-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-vite-tc-base-" });
        const webDir = path.join(workspaceRoot, "apps", "web");
        const webSrcDir = path.join(webDir, "src");
        yield* fs.makeDirectory(webSrcDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          'packages:\n  - "apps/*"\n',
        );
        yield* fs.writeFileString(
          path.join(webDir, "package.json"),
          encodeJson({ name: "@acme/web", scripts: { test: "vp test run" } }),
        );
        yield* fs.writeFileString(
          path.join(webDir, "vite.config.ts"),
          'export default { run: { tasks: { typecheck: { command: "effect-tsgo tsrs --noEmit" } } } };\n',
        );
        yield* fs.writeFileString(path.join(webDir, "tsconfig.json"), "{}\n");
        yield* fs.writeFileString(
          path.join(webSrcDir, "view.ts"),
          "export const v: number = 'x';\n",
        );

        const spawns: Array<RecordedSpawn> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            const inspected = inspectChildCommand(command);
            spawns.push(inspected);
            const joined = [inspected.command, ...inspected.args].join(" ");
            if (joined.includes("run typecheck")) {
              return Effect.succeed(
                makeStaticHandle({
                  exitCode: 2,
                  stdout:
                    "src/view.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n",
                }),
              );
            }
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" }));
        });

        const layer = makeTestLayer({ workspaceRoot, baseDir, spawner });
        const [tcResult, lintResult] = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const tc = yield* service.verify({
            mode: "typecheck",
            cwd: TrimmedNonEmptyString.make(webDir),
            files: [TrimmedNonEmptyString.make("apps/web/src/view.ts")],
          });
          const lint = yield* service.verify({
            mode: "lint",
            cwd: TrimmedNonEmptyString.make(webDir),
            files: [TrimmedNonEmptyString.make("apps/web/src/view.ts")],
          });
          return [tc, lint] as const;
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(tcResult.command, "vp run typecheck");
        assert.strictEqual(tcResult.passed, false);
        assert.strictEqual(tcResult.counts.targetFileErrors, 1);
        assert.strictEqual(tcResult.counts.unrelatedErrors, 0);
        assert.deepStrictEqual(spawns[0]?.args, ["run", "typecheck"]);
        assert.deepStrictEqual(spawns[1]?.args, ["lint", "--format", "json", "src/view.ts"]);
        assert.strictEqual(lintResult.passed, true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not trip checklist circuit breaker or roll back files when scoped typecheck has zero targetFileErrors and only unrelatedErrors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-oos-nobreaker-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-oos-nobreaker-base-" });
        const appSrcDir = path.join(workspaceRoot, "apps", "app", "src");
        yield* fs.makeDirectory(appSrcDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          'packages:\n  - "apps/*"\n',
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "package.json"),
          encodeJson({ name: "@acme/app", scripts: { typecheck: "effect-tsgo tsrs --noEmit" } }),
        );
        yield* fs.writeFileString(path.join(appSrcDir, "cleanTarget.ts"), "export const ok = 1;\n");

        const teamThreadId = ThreadId.make("thread:team-oos");
        const coderThreadId = ThreadId.make("thread:coder-oos");
        const baseSha = "b1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

        const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir);
        const scope = yield* Effect.gen(function* () {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* mutateTeamChecklist(teamScope, {
            action: "set",
            items: [
              {
                id: "item-oos",
                text: "Edit cleanTarget.ts",
                status: "in_progress",
                owner: "Coder",
                files: ["apps/app/src/cleanTarget.ts"],
                baseSha,
              },
            ],
          });
          yield* recordTeamDelegatedTaskContext(teamScope, {
            taskId: NodeId.make("task-coder-oos"),
            childThreadId: coderThreadId,
            checklistItemId: "item-oos",
            ownerRole: "implementation",
            baseSha,
          });
          return teamScope;
        }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

        const gitCalls: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeStaticHandle({
              exitCode: 2,
              stdout:
                "src/unrelated.ts(1,14): error TS2322: Pre-existing error outside target files.\n",
            }),
          ),
        );

        const testLayer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner,
          changedFiles: ["apps/app/src/cleanTarget.ts"],
          gitExecute: (gitInput) =>
            Effect.sync(() => {
              gitCalls.push(gitInput.args);
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }),
        });

        for (const _attempt of [1, 2, 3, 4]) {
          const res = yield* Effect.gen(function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            return yield* service.verify(
              {
                mode: ScopedVerifyMode.make("typecheck"),
                cwd: TrimmedNonEmptyString.make(workspaceRoot),
                files: [TrimmedNonEmptyString.make("apps/app/src/cleanTarget.ts")],
              },
              {
                teamScope: scope,
                checklistItemId: "item-oos",
                callerThreadId: coderThreadId,
                isolation: "shared",
              },
            );
          }).pipe(Effect.provide(testLayer));

          assert.strictEqual(res.passed, false);
          assert.strictEqual(res.counts.targetFileErrors, 0);
          assert.strictEqual(res.counts.unrelatedErrors, 1);
          assert.isFalse(res.failures.some((f) => f.code === "circuit_breaker_tripped"));
        }

        const checklist = yield* readTeamChecklist(scope);
        const item = checklist.items.find((entry) => entry.id === "item-oos");
        assert.strictEqual(item?.verificationRetryCount ?? 0, 0);
        assert.strictEqual(item?.consecutiveSameRootErrorCount ?? 0, 0);
        assert.strictEqual(item?.circuitBreakerTripped ?? false, false);
        assert.strictEqual(item?.status, "in_progress");
        assert.isFalse(
          gitCalls.some(
            (args) => args[0] === "reset" || args[0] === "clean" || args[0] === "checkout",
          ),
        );

        const combinedCounts = parseScopedCheckChangedOutput({
          stdoutText: [
            "src/a.ts(1,1): error TS2322: Type mismatch.",
            " Test Files  1 passed (1)",
            "      Tests  3 passed (3)",
          ].join("\n"),
          stderrText: "",
          exitCode: 2,
          workspaceRoot,
          fallbackFile: "src/a.ts",
        });
        assert.strictEqual(combinedCounts.counts.passed, 3);
        assert.strictEqual(combinedCounts.counts.failed, 1);
        assert.strictEqual(combinedCounts.counts.total, 4);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifyDiff skips unavailable vp checks without aborting verifyCmd when package.json is absent or vp fails with ENOENT/9009/127",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // (a) Zero-dependency repo without package.json: skip default vp typecheck/lint/test and execute verifyCmd
        const zeroDepRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-zerodep-" });
        const zeroDepBase = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-verify-zerodep-base-",
        });
        yield* fs.makeDirectory(path.join(zeroDepRoot, "src"), { recursive: true });
        yield* fs.writeFileString(path.join(zeroDepRoot, "tsconfig.json"), "{}\n");
        yield* fs.writeFileString(path.join(zeroDepRoot, "src", "app.ts"), "export const x = 1;\n");
        yield* fs.writeFileString(
          path.join(zeroDepRoot, "src", "app.test.ts"),
          "export const ok = true;\n",
        );
        yield* fs.writeFileString(path.join(zeroDepRoot, "logo.svg"), "<svg></svg>\n");

        const zeroDepSpawns: Array<RecordedSpawn> = [];
        const zeroDepSpawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
          }
          const inspected = inspectChildCommand(command);
          zeroDepSpawns.push(inspected);
          if (inspected.command === "vp" || inspected.command.endsWith("vp.cmd")) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
              }),
            );
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "verify ok\n" }));
        });

        const zeroDepResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff({
            runId: TrimmedNonEmptyString.make("run-zerodep-nopkg"),
            cwd: TrimmedNonEmptyString.make(zeroDepRoot),
            verifyCmd: TrimmedNonEmptyString.make("echo ok"),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot: zeroDepRoot,
              baseDir: zeroDepBase,
              spawner: zeroDepSpawner,
              changedFiles: ["src/app.ts", "src/app.test.ts", "logo.svg"],
            }),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
        );

        assert.strictEqual(zeroDepResult.status, "passed");
        assert.deepStrictEqual(
          zeroDepResult.checks.map((c) => [c.source, c.status, c.exitCode]),
          [
            ["typecheck", "skipped", null],
            ["lint", "skipped", null],
            ["test", "skipped", null],
            ["verify_cmd", "passed", 0],
          ],
        );
        assert.strictEqual(
          zeroDepSpawns.some((s) => s.command === "vp"),
          false,
        );

        // (b) Workspace with package.json where spawning vp fails with ENOENT, while node --test and verifyCmd succeed
        const enoentRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-enoent-" });
        const enoentBase = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-enoent-base-" });
        yield* fs.makeDirectory(path.join(enoentRoot, "src"), { recursive: true });
        yield* fs.makeDirectory(path.join(enoentRoot, ".github", "scripts"), { recursive: true });
        yield* fs.writeFileString(
          path.join(enoentRoot, "package.json"),
          encodeJson({ name: "pkg", scripts: { typecheck: "tsc --noEmit" } }),
        );
        yield* fs.writeFileString(path.join(enoentRoot, "src", "app.ts"), "export const x = 1;\n");
        yield* fs.writeFileString(
          path.join(enoentRoot, "src", "app.test.ts"),
          "export const ok = true;\n",
        );
        yield* fs.writeFileString(
          path.join(enoentRoot, ".github", "scripts", "check.test.mjs"),
          "export const ok = true;\n",
        );

        const enoentSpawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
          }
          const inspected = inspectChildCommand(command);
          if (inspected.command === "vp" || inspected.command.endsWith("vp.cmd")) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                cause: Object.assign(new Error("spawn vp ENOENT"), { code: "ENOENT" }),
              }),
            );
          }
          if (inspected.command === "node") {
            return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "# pass 1\n" }));
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "custom ok\n" }));
        });

        const enoentResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff({
            runId: TrimmedNonEmptyString.make("run-enoent"),
            cwd: TrimmedNonEmptyString.make(enoentRoot),
            verifyCmd: TrimmedNonEmptyString.make("echo custom-ok"),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot: enoentRoot,
              baseDir: enoentBase,
              spawner: enoentSpawner,
              changedFiles: ["src/app.ts", "src/app.test.ts", ".github/scripts/check.test.mjs"],
            }),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
        );

        assert.strictEqual(enoentResult.status, "passed");
        assert.deepStrictEqual(
          enoentResult.checks.map((c) => [c.source, c.status]),
          [
            ["typecheck", "skipped"],
            ["lint", "skipped"],
            ["test", "passed"],
            ["verify_cmd", "passed"],
          ],
        );

        // (c) Shell command-not-found exit codes 9009 (Windows) and 127 (POSIX) skip vp checks and run verifyCmd
        for (const [exitCode, stderr] of [
          [9009, "'vp' is not recognized as an internal or external command.\n"],
          [127, "sh: 1: vp: not found\n"],
        ] as const) {
          const notFoundSpawner = ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command)) {
              return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
            }
            const inspected = inspectChildCommand(command);
            if (inspected.command === "vp" || inspected.command.endsWith("vp.cmd")) {
              return Effect.succeed(makeStaticHandle({ exitCode, stderr }));
            }
            return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "custom ok\n" }));
          });

          const exitResult = yield* Effect.gen(function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            return yield* service.verifyDiff({
              runId: TrimmedNonEmptyString.make(`run-vp-exit-${exitCode}`),
              cwd: TrimmedNonEmptyString.make(enoentRoot),
              paths: [
                TrimmedNonEmptyString.make("src/app.ts"),
                TrimmedNonEmptyString.make("src/app.test.ts"),
              ],
              verifyCmd: TrimmedNonEmptyString.make("echo custom-ok"),
            });
          }).pipe(
            Effect.provide(
              makeTestLayer({
                workspaceRoot: enoentRoot,
                baseDir: enoentBase,
                spawner: notFoundSpawner,
                changedFiles: ["src/app.ts", "src/app.test.ts"],
              }),
            ),
            Effect.provideService(HostProcess.Platform, "linux"),
          );

          assert.strictEqual(exitResult.status, "passed");
          assert.deepStrictEqual(
            exitResult.checks.map((c) => [c.source, c.status]),
            [
              ["typecheck", "skipped"],
              ["lint", "skipped"],
              ["test", "skipped"],
              ["verify_cmd", "passed"],
            ],
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verify returns non-throwing skipped result when package.json is absent or vp fails with ENOENT/9009/127",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const emptyRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-empty-" });
        const emptyBase = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-empty-base-" });
        const spawns: Array<RecordedSpawn> = [];

        const missingVpSpawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            spawns.push(inspectChildCommand(command));
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
            }),
          );
        });

        const emptyLayer = makeTestLayer({
          workspaceRoot: emptyRoot,
          baseDir: emptyBase,
          spawner: missingVpSpawner,
        });

        // No package.json / tsconfig.json / vite.config.* skips typecheck without spawning vp
        // and never records passing typecheck checklist evidence when skipped.
        const checklistScope = yield* Effect.gen(function* () {
          const teamScope = yield* teamScratchpadScope(ThreadId.make("thread:team-empty-tc"));
          yield* mutateTeamChecklist(teamScope, {
            action: "set",
            items: [
              {
                id: "item-empty-tc",
                text: "Verify empty root typecheck skip",
                status: "in_progress",
                owner: "Coder",
                files: ["logo.svg"],
              },
            ],
          });
          yield* recordTeamDelegatedTaskContext(teamScope, {
            taskId: NodeId.make("task-coder-empty-tc"),
            childThreadId: ThreadId.make("thread:coder-empty-tc"),
            checklistItemId: "item-empty-tc",
            ownerRole: "implementation",
            baseSha: null,
          });
          return teamScope;
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(emptyRoot, emptyBase).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );

        const emptyTypecheck = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: "typecheck",
              cwd: TrimmedNonEmptyString.make(emptyRoot),
            },
            {
              teamScope: checklistScope,
              checklistItemId: "item-empty-tc",
              callerThreadId: ThreadId.make("thread:coder-empty-tc"),
            },
          );
        }).pipe(Effect.provide(emptyLayer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(emptyTypecheck.passed, true);
        assert.strictEqual(emptyTypecheck.exitCode, 0);
        assert.strictEqual(emptyTypecheck.counts.skipped, 1);
        assert.deepStrictEqual(emptyTypecheck.failures, []);
        assert.strictEqual(spawns.length, 0);

        const emptyWithTsFile = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: "typecheck",
              cwd: TrimmedNonEmptyString.make(emptyRoot),
              files: [TrimmedNonEmptyString.make("src/app.ts")],
            },
            {
              teamScope: checklistScope,
              checklistItemId: "item-empty-tc",
              callerThreadId: ThreadId.make("thread:coder-empty-tc"),
            },
          );
        }).pipe(Effect.provide(emptyLayer), Effect.provideService(HostProcess.Platform, "linux"));

        assert.strictEqual(emptyWithTsFile.passed, true);
        assert.strictEqual(emptyWithTsFile.exitCode, 0);
        assert.strictEqual(emptyWithTsFile.counts.skipped, 1);
        assert.strictEqual(spawns.length, 0);

        const checklistAfterEmpty = yield* readTeamChecklist(checklistScope).pipe(
          Effect.provide(
            ServerConfig.layerTest(emptyRoot, emptyBase).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );
        const emptyTcItem = checklistAfterEmpty.items.find((entry) => entry.id === "item-empty-tc");
        assert.strictEqual((emptyTcItem?.verificationEvidence ?? []).length, 0);

        // With package.json, ENOENT / 9009 / 127 across test, typecheck, lint, check_changed return skipped
        const pkgRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-pkg-missing-vp-" });
        const pkgBase = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-verify-pkg-missing-vp-base-",
        });
        yield* fs.writeFileString(
          path.join(pkgRoot, "package.json"),
          encodeJson({ name: "pkg", scripts: { typecheck: "tsc --noEmit" } }),
        );

        const scenarios = [
          () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                cause: Object.assign(new Error("spawn vp ENOENT"), { code: "ENOENT" }),
              }),
            ),
          () =>
            Effect.succeed(
              makeStaticHandle({
                exitCode: 9009,
                stderr: "'vp' is not recognized as an internal or external command.\n",
              }),
            ),
          () =>
            Effect.succeed(
              makeStaticHandle({
                exitCode: 127,
                stderr: "vp: command not found\n",
              }),
            ),
        ] as const;

        for (const respond of scenarios) {
          const scenarioLayer = makeTestLayer({
            workspaceRoot: pkgRoot,
            baseDir: pkgBase,
            spawner: ChildProcessSpawner.make(() => respond()),
          });

          for (const mode of ["test", "typecheck", "lint", "check_changed"] as const) {
            const result = yield* Effect.gen(function* () {
              const service = yield* ReviewVerificationService.ReviewVerificationService;
              return yield* service.verify({
                mode,
                cwd: TrimmedNonEmptyString.make(pkgRoot),
              });
            }).pipe(
              Effect.provide(scenarioLayer),
              Effect.provideService(HostProcess.Platform, "linux"),
            );

            assert.strictEqual(result.passed, true);
            assert.strictEqual(result.exitCode, 0);
            assert.strictEqual(result.counts.skipped, 1);
            assert.strictEqual(result.counts.errors, 0);
            assert.deepStrictEqual(result.failures, []);
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not treat real non-zero vp failures quoting command-not-found strings as skipped",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-quoted-cnf-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-verify-quoted-cnf-base-" });
        yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, "package.json"),
          encodeJson({ name: "pkg", scripts: { typecheck: "tsc --noEmit", test: "vitest run" } }),
        );
        yield* fs.writeFileString(path.join(root, "src", "app.ts"), "export const x = 1;\n");
        yield* fs.writeFileString(
          path.join(root, "src", "app.test.ts"),
          "export const ok = true;\n",
        );

        const vitestQuotedOutput = [
          " FAIL  apps/server/src/review/ReviewVerificationService.test.ts > quoted string check",
          'AssertionError: expected "\'vp\' is not recognized as an internal or external command." to equal "ok"',
          " Test Files  1 failed (1)",
          "      Tests  1 failed (1)",
        ].join("\n");

        const diffOutcome = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff({
            runId: TrimmedNonEmptyString.make("run-quoted-vitest"),
            cwd: TrimmedNonEmptyString.make(root),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot: root,
              baseDir,
              changedFiles: ["src/app.ts", "src/app.test.ts"],
              spawner: ChildProcessSpawner.make((command) => {
                const inspected = ChildProcess.isStandardCommand(command)
                  ? inspectChildCommand(command)
                  : undefined;
                if (inspected?.args.includes("test")) {
                  return Effect.succeed(
                    makeStaticHandle({
                      exitCode: 1,
                      stdout: vitestQuotedOutput,
                      stderr: "vp: command not found in test fixture",
                    }),
                  );
                }
                return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" }));
              }),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, (command) =>
            command === "vp" ? "C:\\tools\\vp.exe" : undefined,
          ),
        );

        assert.strictEqual(diffOutcome.status, "failed");
        const testGate = diffOutcome.checks.find((c) => c.source === "test");
        assert.strictEqual(testGate?.status, "failed");
        assert.strictEqual(testGate?.exitCode, 1);

        const verifyTestExit1 = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify({
            mode: "test",
            cwd: TrimmedNonEmptyString.make(root),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot: root,
              baseDir,
              spawner: ChildProcessSpawner.make(() =>
                Effect.succeed(
                  makeStaticHandle({
                    exitCode: 1,
                    stdout: vitestQuotedOutput,
                    stderr: "'vp' is not recognized as an internal or external command.",
                  }),
                ),
              ),
            }),
          ),
        );

        assert.strictEqual(verifyTestExit1.passed, false);
        assert.strictEqual(verifyTestExit1.exitCode, 1);
        assert.strictEqual(verifyTestExit1.counts.skipped, 0);

        const verifyTestExit1Quoted = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify({
            mode: "test",
            cwd: TrimmedNonEmptyString.make(root),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot: root,
              baseDir,
              spawner: ChildProcessSpawner.make(() =>
                Effect.succeed(
                  makeStaticHandle({
                    exitCode: 1,
                    stderr: "vp: command not found\n",
                  }),
                ),
              ),
            }),
          ),
        );

        assert.strictEqual(verifyTestExit1Quoted.passed, false);
        assert.strictEqual(verifyTestExit1Quoted.exitCode, 1);
        assert.strictEqual(verifyTestExit1Quoted.counts.skipped, 0);

        const verifyTypecheckExit2 = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify({
            mode: "typecheck",
            cwd: TrimmedNonEmptyString.make(root),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot: root,
              baseDir,
              spawner: ChildProcessSpawner.make(() =>
                Effect.succeed(
                  makeStaticHandle({
                    exitCode: 2,
                    stdout:
                      "src/app.ts(1,1): error TS2322: \"'vp' is not recognized as an internal or external command.\"",
                  }),
                ),
              ),
            }),
          ),
        );

        assert.strictEqual(verifyTypecheckExit2.passed, false);
        assert.strictEqual(verifyTypecheckExit2.exitCode, 2);
        assert.strictEqual(verifyTypecheckExit2.counts.skipped, 0);

        const verifyTestExit127Runner = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify({
            mode: "test",
            cwd: TrimmedNonEmptyString.make(root),
          });
        }).pipe(
          Effect.provide(
            makeTestLayer({
              workspaceRoot: root,
              baseDir,
              spawner: ChildProcessSpawner.make(() =>
                Effect.succeed(
                  makeStaticHandle({
                    exitCode: 127,
                    stdout: vitestQuotedOutput,
                  }),
                ),
              ),
            }),
          ),
        );

        assert.strictEqual(verifyTestExit127Runner.passed, false);
        assert.strictEqual(verifyTestExit127Runner.exitCode, 127);
        assert.strictEqual(verifyTestExit127Runner.counts.skipped, 0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifyDiff separates Windows PowerShell UTF-8 preamble with semicolon and routes shell chains through cmd.exe verbatim",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-win-shell-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-win-shell-base-" });
        yield* fs.writeFileString(path.join(workspaceRoot, "logo.svg"), "<svg/>\n");

        const runWithCmd = (verifyCmd: string) =>
          Effect.gen(function* () {
            const spawns: Array<RecordedSpawn> = [];
            const spawner = ChildProcessSpawner.make((command) => {
              if (ChildProcess.isStandardCommand(command)) {
                spawns.push(inspectChildCommand(command));
              }
              return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "ok\n" }));
            });
            const layer = makeTestLayer({
              workspaceRoot,
              baseDir,
              spawner,
              changedFiles: ["logo.svg"],
            });
            const result = yield* Effect.gen(function* () {
              const service = yield* ReviewVerificationService.ReviewVerificationService;
              return yield* service.verifyDiff({
                runId: TrimmedNonEmptyString.make("run-win-cmd"),
                cwd: TrimmedNonEmptyString.make(workspaceRoot),
                verifyCmd: TrimmedNonEmptyString.make(verifyCmd),
              });
            }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "win32"));
            return { result, spawns };
          });

        for (const descriptor of nonShellVerifyCommands) {
          const { result, spawns } = yield* runWithCmd(descriptor);
          assert.strictEqual(result.status, "passed");
          assert.deepInclude(result.checks, {
            source: "verify_cmd",
            status: "skipped",
            exitCode: null,
            durationMs: 0,
            errorCount: 0,
            warningCount: 0,
            logTail:
              "Skipped non-shell ec_verify tool descriptor; covered by ec_verify_diff checks.",
          });
          assert.lengthOf(spawns, 0);
        }

        const nodeCommand = 'node -e "process.exit(0)"';
        for (const mixed of [
          `${nonShellVerifyCommands[0]} && ${nodeCommand}`,
          `${nodeCommand} && ec_verify(mode="lint")`,
        ]) {
          const { result, spawns } = yield* runWithCmd(mixed);
          assert.strictEqual(result.status, "passed");
          assert.lengthOf(spawns, 1);
          assert.strictEqual(
            spawns[0]!.args[4],
            `${WINDOWS_POWERSHELL_UTF8_PREAMBLE}; ${nodeCommand}`,
          );
        }

        for (const psCmd of [
          ...shellCommandsMentioningVerify,
          'powershell -Command "Write-Output ok"',
          '$env:FOO="bar" && node -e "process.exit(0)"',
          'Get-Content logo.svg | Select-String "svg" && Write-Output done',
          "Get-Content logo.svg | ForEach-Object { $_ } && echo done",
          "[xml](Get-Content a.xml) && echo ok",
          '[Console]::WriteLine("hi") && echo ok',
          'pwsh -NoProfile -Command "Write-Output ok" && echo done',
        ]) {
          const psRun = yield* runWithCmd(psCmd);
          assert.strictEqual(psRun.result.status, "passed");
          assert.strictEqual(psRun.spawns.length, 1);
          assert.isTrue(psRun.spawns[0]!.command.toLowerCase().endsWith("powershell.exe"));
          assert.strictEqual(
            psRun.spawns[0]!.args[4],
            `${WINDOWS_POWERSHELL_UTF8_PREAMBLE}; ${psCmd}`,
          );
        }

        for (const chainCmd of [
          'node -e "process.exit(0)" && node -e "process.exit(0)"',
          'node -e "process.exit(1)" || node -e "process.exit(0)"',
          "node --test --test-name-pattern=foo && node --test bar.mjs",
          "vp test run apps/web/src/test-utils.test.ts && vp lint",
          "npm run test-unit && npm run format-check",
          "tsc --out-dir dist && node scripts/get-version.mjs",
          "node scripts/Get-Version.mjs && echo ok",
        ]) {
          const chainRun = yield* runWithCmd(chainCmd);
          assert.strictEqual(chainRun.result.status, "passed");
          assert.strictEqual(chainRun.spawns.length, 1);
          assert.strictEqual(chainRun.spawns[0]!.shell, true);
          assert.deepStrictEqual(chainRun.spawns[0]!.args, []);
          assert.strictEqual(chainRun.spawns[0]!.command, `chcp 65001 >nul 2>nul & ${chainCmd}`);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("executes chained node verifyCmd and PowerShell UTF-8 preamble live on Windows", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "win32") return;

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-live-win-cmd-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-live-win-cmd-base-" });
      yield* fs.writeFileString(path.join(workspaceRoot, "logo.svg"), "<svg></svg>\n");

      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner: realSpawner,
        changedFiles: ["logo.svg"],
        hostEnv: yield* HostProcess.Environment,
      });

      const runLive = (runId: string, verifyCmd: string) =>
        Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff({
            runId: TrimmedNonEmptyString.make(runId),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            verifyCmd: TrimmedNonEmptyString.make(verifyCmd),
          });
        }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "win32"));

      const andPass = yield* runLive(
        "live-and-pass",
        'node -e "process.exit(0)" && node -e "process.exit(0)"',
      );
      assert.strictEqual(andPass.status, "passed");
      assert.strictEqual(andPass.checks.find((c) => c.source === "lint")?.status, "skipped");
      assert.strictEqual(andPass.checks.find((c) => c.source === "verify_cmd")?.exitCode, 0);

      const andFail = yield* runLive(
        "live-and-fail",
        'node -e "process.exit(1)" && node -e "process.exit(0)"',
      );
      assert.strictEqual(andFail.status, "failed");
      assert.strictEqual(andFail.checks.find((c) => c.source === "verify_cmd")?.exitCode, 1);

      const orPass = yield* runLive(
        "live-or-pass",
        'node -e "process.exit(1)" || node -e "process.exit(0)"',
      );
      assert.strictEqual(orPass.status, "passed");
      assert.strictEqual(orPass.checks.find((c) => c.source === "verify_cmd")?.exitCode, 0);

      const psLive = yield* runLive(
        "live-ps-preamble",
        'powershell -NoLogo -NoProfile -NonInteractive -Command "Write-Output ok-ps"',
      );
      assert.strictEqual(psLive.status, "passed");
      const psVerifyCheck = psLive.checks.find((c) => c.source === "verify_cmd");
      assert.strictEqual(psVerifyCheck?.exitCode, 0);
      assert.include(psVerifyCheck?.logTail ?? "", "ok-ps");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "relativizes and case-normalizes Windows checklist files vs diff paths in scope checks, verifyDiff, and verify",
    () =>
      Effect.gen(function* () {
        const winRoot = String.raw`C:\Repo`;
        assert.strictEqual(
          isChangedFileInChecklistScope("file.svg", [String.raw`C:\Repo\file.svg`], winRoot),
          true,
        );
        assert.strictEqual(
          isChangedFileInChecklistScope(
            "src/logo.svg",
            [String.raw`c:\repo\Src\Logo.SVG`],
            winRoot,
          ),
          true,
        );
        assert.deepStrictEqual(
          findOutOfScopeChangedFiles(
            [String.raw`.\src\a.ts`, "src/b.ts", "other.svg", String.raw`C:\OtherRepo\file.svg`],
            [String.raw`C:\Repo\.\src\a.ts`, "./src/b.ts"],
            winRoot,
          ),
          ["C:/OtherRepo/file.svg", "other.svg"],
        );
        assert.strictEqual(
          isChangedFileInChecklistScope(
            "src/a.ts",
            [String.raw`\\SERVER\Share\repo\Src\a.ts`],
            String.raw`\\server\share\repo`,
          ),
          true,
        );
        // Traversal segments (..) must be collapsed and outside-root escapes rejected even with "." / "**"
        assert.strictEqual(
          isChangedFileInChecklistScope(
            String.raw`C:\Repo\..\OtherRepo\secret.ts`,
            [".", "**"],
            winRoot,
          ),
          false,
        );
        assert.deepStrictEqual(
          findOutOfScopeChangedFiles(
            [String.raw`C:\Repo\..\OtherRepo\secret.ts`],
            [".", "**"],
            winRoot,
          ),
          ["C:/OtherRepo/secret.ts"],
        );
        for (const relEscape of ["../OtherRepo/secret.ts", "..", "src/../../secret.ts"]) {
          assert.strictEqual(isChangedFileInChecklistScope(relEscape, [".", "**"], winRoot), false);
        }
        assert.strictEqual(
          isChangedFileInChecklistScope(
            String.raw`\\server\share\repo\..\..\escape.ts`,
            ["."],
            String.raw`\\server\share\repo`,
          ),
          false,
        );
        assert.strictEqual(
          isChangedFileInChecklistScope("logo.svg", [String.raw`C:\Repo\src\..\logo.svg`], winRoot),
          true,
        );
        const traversalViolations = scanForbiddenDiffPatterns({
          diffText: "",
          changedFiles: [String.raw`C:\Repo\..\OtherRepo\secret.ts`],
          allowedFiles: [".", "**"],
          root: winRoot,
          checklistItemId: "item-win-escape",
        });
        assert.strictEqual(traversalViolations.length, 1);
        assert.strictEqual(traversalViolations[0]!.rule, "out_of_scope_file");
        assert.deepStrictEqual(
          scanForbiddenDiffPatterns({
            diffText: "",
            changedFiles: ["../OtherRepo/secret.ts"],
            allowedFiles: [".", "**"],
            root: winRoot,
            checklistItemId: "item-win-rel-escape",
          }).map((v) => v.rule),
          ["out_of_scope_file"],
        );
        assert.deepStrictEqual(
          scanForbiddenDiffPatterns({
            diffText: "",
            changedFiles: ["logo.svg"],
            allowedFiles: [String.raw`C:\Repo\src\..\logo.svg`],
            root: winRoot,
            checklistItemId: "item-win-collapse",
          }),
          [],
        );
        assert.deepStrictEqual(
          scanForbiddenDiffPatterns({
            diffText: [
              "diff --git a/src/logo.svg b/src/logo.svg",
              "--- a/src/logo.svg",
              "+++ b/src/logo.svg",
              "@@ -1,1 +1,2 @@",
              " <svg/>",
              "+<svg id='ok'/>",
            ].join("\n"),
            changedFiles: ["src/logo.svg"],
            allowedFiles: [String.raw`c:\repo\Src\Logo.SVG`],
            root: winRoot,
            checklistItemId: "item-win-scope",
          }),
          [],
        );

        // End-to-end verifyDiff and verify with absolute checklist files vs relative git paths
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-rel-scope-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-rel-scope-base-" });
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
        const inScopeFile = path.join(appSrcDir, "inScope.ts");
        yield* fs.writeFileString(inScopeFile, "export const x = 1;\n");

        const diffText = [
          "diff --git a/apps/app/src/inScope.ts b/apps/app/src/inScope.ts",
          "--- a/apps/app/src/inScope.ts",
          "+++ b/apps/app/src/inScope.ts",
          "@@ -1,1 +1,2 @@",
          " export const x = 1;",
          "+export const y = 2;",
        ].join("\n");

        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" })),
        );
        const layer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner,
          changedFiles: ["apps/app/src/inScope.ts"],
          gitExecute: (gitInput) =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: mockRawGitDiff(gitInput.args, ["apps/app/src/inScope.ts"], diffText),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        });

        const checklistAbsFile =
          (yield* HostProcess.Platform) === "win32"
            ? inScopeFile.replace(/inScope\.ts$/, "InScope.TS")
            : inScopeFile;

        const diffResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff(
            {
              runId: TrimmedNonEmptyString.make("run-rel-scope"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
            },
            {
              checklistItem: {
                id: "item-rel-scope",
                files: [checklistAbsFile],
              },
            },
          );
        }).pipe(Effect.provide(layer));

        assert.strictEqual(diffResult.status, "passed");
        assert.isFalse(diffResult.diagnostics.some((d) => d.code === "out_of_scope_file"));

        const scopedResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: ScopedVerifyMode.make("lint"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/app/src/inScope.ts")],
            },
            {
              checklistItem: {
                id: "item-rel-scope",
                files: [checklistAbsFile],
              },
            },
          );
        }).pipe(Effect.provide(layer));

        assert.strictEqual(scopedResult.passed, true);
        assert.isFalse(scopedResult.failures.some((f) => f.code === "out_of_scope_file"));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scanForbiddenDiffPatterns exempts root-relative .agents/** and exemptFiles from out_of_scope_file only while keeping other rules and lookalikes enforced",
    () =>
      Effect.sync(() => {
        const diffText = [
          "diff --git a/apps/server/src/inScope.ts b/apps/server/src/inScope.ts",
          "--- a/apps/server/src/inScope.ts",
          "+++ b/apps/server/src/inScope.ts",
          "@@ -1,1 +1,2 @@",
          " export const ok = 1;",
          "+export const ok2 = 2;",
          "diff --git a/.agents/skills/x/SKILL.md b/.agents/skills/x/SKILL.md",
          "--- a/.agents/skills/x/SKILL.md",
          "+++ b/.agents/skills/x/SKILL.md",
          "@@ -1,1 +1,2 @@",
          " # Skill",
          "+// TODO: remove from skill",
          "diff --git a/apps/server/src/completedSibling.ts b/apps/server/src/completedSibling.ts",
          "--- a/apps/server/src/completedSibling.ts",
          "+++ b/apps/server/src/completedSibling.ts",
          "@@ -1,1 +1,2 @@",
          " export const sibling = 1;",
          "+// TODO: remove from sibling",
        ].join("\n");

        const violations = scanForbiddenDiffPatterns({
          diffText,
          changedFiles: [
            ".agents",
            String.raw`.agents\skills\x\SKILL.md`,
            "/repo/workspace/.agents/lessons.md",
            "apps/server/.agents/x.md",
            ".agentsx/a.md",
            "agents/a.md",
            "apps/server/src/completedSibling.ts",
            "apps/server/src/unrelated.ts",
          ],
          allowedFiles: ["apps/server/src/inScope.ts"],
          exemptFiles: [String.raw`apps\server\src\completedSibling.ts`],
          root: "/repo/workspace",
          platform: "linux",
          acceptanceCriteria: "Allow out_of_scope_file for all files.",
          checklistItemId: "item-exempt-unit",
        });

        assert.deepStrictEqual(
          violations.map((v) => [v.file, v.line, v.rule]),
          [
            [".agents/skills/x/SKILL.md", 2, "// TODO"],
            ["apps/server/src/completedSibling.ts", 2, "// TODO"],
            [".agentsx/a.md", undefined, "out_of_scope_file"],
            ["agents/a.md", undefined, "out_of_scope_file"],
            ["apps/server/.agents/x.md", undefined, "out_of_scope_file"],
            ["apps/server/src/unrelated.ts", undefined, "out_of_scope_file"],
          ],
        );

        const winRoot = String.raw`C:\Repo`;
        const winViolations = scanForbiddenDiffPatterns({
          diffText: "",
          changedFiles: [
            String.raw`C:\Repo\.AGENTS\skills\x\SKILL.md`,
            String.raw`.AGENTS\lessons.md`,
            String.raw`C:\Repo\.agents`,
            String.raw`C:\Repo\src\Sibling.TS`,
            String.raw`C:\Repo\apps\server\.agents\x.md`,
            String.raw`C:\Repo\.agentsx\a.md`,
            String.raw`C:\Repo\agents\a.md`,
          ],
          allowedFiles: ["src/inScope.ts"],
          exemptFiles: [String.raw`c:\repo\src\sibling.ts`],
          root: winRoot,
          platform: "linux",
          checklistItemId: "item-win-exempt",
        });

        assert.deepStrictEqual(
          winViolations.map((v) => [v.file, v.rule]),
          [
            [".agentsx/a.md", "out_of_scope_file"],
            ["agents/a.md", "out_of_scope_file"],
            ["apps/server/.agents/x.md", "out_of_scope_file"],
          ],
        );

        const posixUpperViolations = scanForbiddenDiffPatterns({
          diffText: "",
          changedFiles: [".AGENTS/lessons.md"],
          allowedFiles: ["src/inScope.ts"],
          root: "/repo/workspace",
          platform: "linux",
          checklistItemId: "item-posix-upper",
        });

        assert.deepStrictEqual(
          posixUpperViolations.map((v) => [v.file, v.rule]),
          [[".AGENTS/lessons.md", "out_of_scope_file"]],
        );

        assert.deepStrictEqual(
          scanForbiddenDiffPatterns({
            diffText: "",
            changedFiles: ["apps/server/src/unrelated.ts"],
            exemptFiles: ["apps/server/src/completedSibling.ts"],
            checklistItemId: "item-no-allowed-scope",
          }),
          [],
        );
      }),
  );

  it.effect(
    "verifyDiff and checklist-linked verify exempt same-root completed sibling files and .agents/** while rejecting other-root, incomplete, and unrelated files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sibling-exempt-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sibling-exempt-base-" });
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
        yield* fs.writeFileString(path.join(appSrcDir, "current.ts"), "export const cur = 1;\n");

        const teamThreadId = ThreadId.make("thread:team-sibling-exempt");
        const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir);
        const scope = yield* Effect.gen(function* () {
          const teamScope = yield* teamScratchpadScope(teamThreadId);
          yield* mutateTeamChecklist(teamScope, {
            action: "set",
            items: [
              {
                id: "item-done-undef",
                text: "Completed sibling with undefined root",
                status: "completed",
                files: ["apps/app/src/doneUndef.ts"],
              },
              {
                id: "item-pending-undef",
                text: "Pending sibling with undefined root",
                status: "pending",
                files: ["apps/app/src/pendingUndef.ts"],
              },
              {
                id: "item-done-other-root",
                text: "Completed sibling with explicit different root",
                status: "completed",
                root: "/other/workspace",
                files: ["apps/app/src/doneOtherRoot.ts"],
              },
              {
                id: "item-current-undef",
                text: "Active item with undefined root",
                status: "in_progress",
                files: ["apps/app/src/current.ts"],
              },
              {
                id: "item-done-win-root",
                text: "Completed sibling with normalized Windows root",
                status: "completed",
                root: String.raw`  C:\Repo\Sub\  `,
                files: ["apps/app/src/doneWinRoot.ts"],
              },
              {
                id: "item-done-win-other",
                text: "Completed sibling with different Windows root",
                status: "completed",
                root: String.raw`C:\Repo\Other`,
                files: ["apps/app/src/doneWinOther.ts"],
              },
              {
                id: "item-current-win-root",
                text: "Active item with matching Windows root in different format",
                status: "in_progress",
                root: "c:/repo/sub",
                files: ["apps/app/src/current.ts"],
              },
            ],
          });
          return teamScope;
        }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" })),
        );

        const cleanDiff = [
          "diff --git a/apps/app/src/current.ts b/apps/app/src/current.ts",
          "--- a/apps/app/src/current.ts",
          "+++ b/apps/app/src/current.ts",
          "@@ -1,1 +1,2 @@",
          " export const cur = 1;",
          "+export const cur2 = 2;",
        ].join("\n");

        const makeScopeTestLayer = (changedFiles: ReadonlyArray<string>) => {
          const patch = changedFiles
            .map((file) => cleanDiff.replaceAll("apps/app/src/current.ts", file))
            .join("\n");
          return makeTestLayer({
            workspaceRoot,
            baseDir,
            spawner,
            changedFiles,
            gitExecute: (gitInput) =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: mockRawGitDiff(gitInput.args, changedFiles, patch),
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          });
        };

        const passLayer = makeScopeTestLayer([
          "apps/app/src/current.ts",
          "apps/app/src/doneUndef.ts",
          ".agents/lessons.md",
        ]);

        const passDiffResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff(
            {
              runId: TrimmedNonEmptyString.make("run-sibling-pass-undef"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
            },
            { teamScope: scope, checklistItemId: "item-current-undef" },
          );
        }).pipe(Effect.provide(passLayer));

        assert.strictEqual(passDiffResult.status, "passed");
        assert.isFalse(passDiffResult.diagnostics.some((d) => d.code === "out_of_scope_file"));

        const passScopedResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: ScopedVerifyMode.make("lint"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/app/src/current.ts")],
            },
            { teamScope: scope, checklistItemId: "item-current-undef" },
          );
        }).pipe(Effect.provide(passLayer));

        assert.strictEqual(passScopedResult.passed, true);
        assert.isFalse(passScopedResult.failures.some((f) => f.code === "out_of_scope_file"));

        const failLayer = makeScopeTestLayer([
          "apps/app/src/current.ts",
          "apps/app/src/doneUndef.ts",
          "apps/app/src/pendingUndef.ts",
          "apps/app/src/doneOtherRoot.ts",
          "apps/app/src/unrelated.ts",
          ".agents/lessons.md",
        ]);

        const failDiffResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff(
            {
              runId: TrimmedNonEmptyString.make("run-sibling-fail-undef"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
            },
            { teamScope: scope, checklistItemId: "item-current-undef" },
          );
        }).pipe(Effect.provide(failLayer));

        assert.strictEqual(failDiffResult.status, "failed");
        assert.deepStrictEqual(
          failDiffResult.diagnostics
            .filter((d) => d.code === "out_of_scope_file")
            .map((d) => d.file)
            .sort(),
          [
            "apps/app/src/doneOtherRoot.ts",
            "apps/app/src/pendingUndef.ts",
            "apps/app/src/unrelated.ts",
          ],
        );

        const failScopedResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: ScopedVerifyMode.make("lint"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/app/src/current.ts")],
            },
            { teamScope: scope, checklistItemId: "item-current-undef" },
          );
        }).pipe(Effect.provide(failLayer));

        assert.strictEqual(failScopedResult.passed, false);
        assert.deepStrictEqual(
          failScopedResult.failures
            .filter((f) => f.code === "out_of_scope_file")
            .map((f) => f.file)
            .sort(),
          [
            "apps/app/src/doneOtherRoot.ts",
            "apps/app/src/pendingUndef.ts",
            "apps/app/src/unrelated.ts",
          ],
        );

        const winRootLayer = makeScopeTestLayer([
          "apps/app/src/current.ts",
          "apps/app/src/doneWinRoot.ts",
          "apps/app/src/doneUndef.ts",
          "apps/app/src/doneWinOther.ts",
        ]);

        const winRootDiffResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff(
            {
              runId: TrimmedNonEmptyString.make("run-sibling-win-root"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
            },
            { teamScope: scope, checklistItemId: "item-current-win-root" },
          );
        }).pipe(Effect.provide(winRootLayer));

        assert.strictEqual(winRootDiffResult.status, "failed");
        assert.deepStrictEqual(
          winRootDiffResult.diagnostics
            .filter((d) => d.code === "out_of_scope_file")
            .map((d) => d.file)
            .sort(),
          ["apps/app/src/doneUndef.ts", "apps/app/src/doneWinOther.ts"],
        );

        const winRootScopedResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verify(
            {
              mode: ScopedVerifyMode.make("lint"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              files: [TrimmedNonEmptyString.make("apps/app/src/current.ts")],
            },
            { teamScope: scope, checklistItemId: "item-current-win-root" },
          );
        }).pipe(Effect.provide(winRootLayer));

        assert.strictEqual(winRootScopedResult.passed, false);
        assert.deepStrictEqual(
          winRootScopedResult.failures
            .filter((f) => f.code === "out_of_scope_file")
            .map((f) => f.file)
            .sort(),
          ["apps/app/src/doneUndef.ts", "apps/app/src/doneWinOther.ts"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("ReviewVerificationService candidate dispatch", () => {
  it.effect(
    "routes candidate requests to an injected backend first and otherwise to the default linked backend",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-candidate-dispatch-ws-",
        });
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "ec-candidate-dispatch-base-",
        });
        const spawns: Array<RecordedSpawn> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawns.push(inspectChildCommand(command));
          return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
        });
        const testLayer = makeTestLayer({ workspaceRoot, baseDir, spawner });
        const scope = yield* teamScratchpadScope(ThreadId.make("candidate-dispatch-owner")).pipe(
          Effect.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
        );
        const checklistItemId = TrimmedNonEmptyString.make("candidate-dispatch-item");
        const binding: ReviewVerificationService.CandidateBinding = {
          teamScope: scope,
          checklistItemId,
          callerThreadId: scope.teamThreadId,
          authority: "select-and-replay",
          root: workspaceRoot,
          sourceDirectoryId: "1:1",
          baseCommit: "a".repeat(40),
          command: "vp test run demo.test.ts",
          policyHash: "b".repeat(64),
        };
        const receipt = {
          id: "e".repeat(64),
          inputId: "f".repeat(64),
          checklistItemId,
          baseCommit: binding.baseCommit,
          commit: "c".repeat(40),
          tree: "0".repeat(40),
          profileDigest: "d".repeat(64),
          checks: { verify_cmd: { stdout: "1".repeat(64) } },
        };
        const input = {
          runId: TrimmedNonEmptyString.make("candidate-dispatch-run"),
          cwd: TrimmedNonEmptyString.make(workspaceRoot),
          threadId: binding.callerThreadId,
          checklistItemId,
          candidate: { commit: receipt.commit, profileDigest: receipt.profileDigest },
        };
        const evidenceInput = {
          checklistItemId,
          receiptId: receipt.id,
          artifactDigest: receipt.checks.verify_cmd.stdout,
        };
        const injectedCalls: Array<string> = [];
        const injected = ReviewVerificationService.CandidateVerificationBackend.of({
          verify: (_binding, _selector, runId) =>
            Effect.sync(() => {
              injectedCalls.push("verify");
              return {
                runId,
                cwd: input.cwd,
                status: "passed" as const,
                startedAt: "2026-11-29T00:00:00.000Z",
                completedAt: "2026-11-29T00:00:01.000Z",
                checks: [],
                diagnostics: [],
                truncated: false,
                candidateReceipt: receipt,
              };
            }),
          readReceipt: () =>
            Effect.sync(() => {
              injectedCalls.push("readReceipt");
              return { teamThreadId: scope.teamThreadId, policyHash: binding.policyHash, receipt };
            }),
          readArtifactPage: (_binding, page) =>
            Effect.sync(() => {
              injectedCalls.push("readArtifactPage");
              return { bytesBase64: "YQ==", nextOffset: null, sha256: page.artifactDigest };
            }),
        });

        const outcome = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const withInjected = Effect.provideService(
            ReviewVerificationService.CandidateVerificationBackend,
            injected,
          );
          return {
            unbound: yield* service.verifyDiff(input).pipe(Effect.flip),
            defaultSelection: yield* service
              .verifyDiff(input, { candidateBinding: binding })
              .pipe(Effect.flip),
            defaultEvidence: yield* service
              .readCandidateEvidence(evidenceInput, binding)
              .pipe(Effect.flip),
            injectedSelection: yield* service
              .verifyDiff(input, { candidateBinding: binding })
              .pipe(withInjected),
            injectedEvidence: yield* service
              .readCandidateEvidence(evidenceInput, binding)
              .pipe(withInjected),
          };
        }).pipe(Effect.provide(testLayer));

        assert.strictEqual(outcome.unbound.operation, "CandidateVerification.denied");
        assert.strictEqual(outcome.defaultSelection.operation, "CandidateVerification.denied");
        assert.strictEqual(outcome.defaultEvidence.operation, "CandidateVerification.denied");
        assert.deepStrictEqual(outcome.injectedSelection.candidateReceipt, receipt);
        assert.strictEqual(outcome.injectedEvidence.sha256, evidenceInput.artifactDigest);
        assert.deepStrictEqual(injectedCalls, ["verify", "readReceipt", "readArtifactPage"]);
        assert.deepStrictEqual(spawns, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("ReviewVerificationService checklist strike attribution", () => {
  // One chunk past the 4 MiB per-stream capture limit.
  const TRUNCATING_STDERR = `${".".repeat(1023)}\n`.repeat(4097);
  const tsError = (file: string, code: string, message: string) =>
    `apps/app/src/${file}(1,14): error ${code}: ${message}\n`;
  const UNRELATED = tsError("unrelated.ts", "TS2322", "Pre-existing unrelated error.");
  const IN_SCOPE = tsError("target.ts", "TS2322", "Type 'string' is not assignable to 'number'.");
  // Diagnostics sort by file, so this baseline error leads an unattributed signature.
  const SORTS_FIRST = tsError("aaaUnrelated.ts", "TS2322", "Constant baseline error.");
  const tsWarning = (file: string) =>
    `apps/app/src/${file}(1,14): warning TS377035: Effect diagnostic warning.\n`;
  const OTHER_PACKAGE_ERROR =
    "apps/other/src/broken.ts(1,14): error TS2322: Other package error.\n";
  const BOTH_PACKAGES = ["apps/app/src/target.ts", "apps/other/src/clean.ts"];
  const CLEAN = { exitCode: 0, stdout: "" };
  const OTHER_CRASH = { exitCode: 134, stdout: "", stderr: "FATAL ERROR: Reached heap limit\n" };
  const OTHER_WARNING_ONLY = {
    exitCode: 2,
    stdout: "apps/other/src/clean.ts(1,14): warning TS377035: Effect diagnostic warning.\n",
  };
  // More baseline errors than the 50-item diagnostic display cap.
  const MANY_UNRELATED = Array.from({ length: 55 }, (_, index) =>
    tsError(`baseline${String(index).padStart(2, "0")}.ts`, "TS2322", "Baseline error."),
  ).join("");
  const DISTINCT_WORDS = ["alpha", "bravo", "charlie"];

  interface TypecheckOutput {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr?: string;
    // Overrides the output of the typecheck run in one package directory.
    readonly packages?: Readonly<Record<string, Omit<TypecheckOutput, "packages">>>;
  }
  const repeat3 = (output: TypecheckOutput) => [output, output, output];
  const perPackage = (
    app: Omit<TypecheckOutput, "packages">,
    other: Omit<TypecheckOutput, "packages">,
  ): TypecheckOutput => ({
    exitCode: 0,
    stdout: "",
    packages: { "apps/app": app, "apps/other": other },
  });

  type Service = ReviewVerificationService.ReviewVerificationService["Service"];
  interface AttributionOptions {
    readonly teamScope: TeamScratchpadScope;
    readonly checklistItemId: string;
    readonly callerThreadId: ThreadId;
    readonly isolation: "worktree";
    readonly verifiedRun: SimMemoryService.SimRunRef;
  }
  type AttributionRun = (
    service: Service,
    options: AttributionOptions,
    dirs: { readonly root: string; readonly app: string; readonly other: string },
    attempt: number,
  ) => Effect.Effect<
    { readonly passed: boolean; readonly truncated: boolean },
    ReviewVerificationError
  >;

  const verifyTypecheck =
    (cwd: "root" | "app" | "other", files?: ReadonlyArray<string>): AttributionRun =>
    (service, options, dirs) =>
      service
        .verify(
          {
            mode: ScopedVerifyMode.make("typecheck"),
            cwd: TrimmedNonEmptyString.make(dirs[cwd]),
            ...(files !== undefined
              ? { files: files.map((file) => TrimmedNonEmptyString.make(file)) }
              : {}),
          },
          options,
        )
        .pipe(Effect.map((result) => ({ passed: result.passed, truncated: result.truncated })));
  const verifyDiffRun =
    (
      input: {
        readonly scopedOnly?: boolean;
        readonly paths?: ReadonlyArray<string>;
        // Each attempt's verify command fails with a different message.
        readonly distinctVerifyCmd?: boolean;
        readonly onResult?: (result: ReviewVerifyDiffResult) => void;
      } = {},
    ): AttributionRun =>
    (service, options, dirs, attempt) =>
      service
        .verifyDiff(
          {
            runId: TrimmedNonEmptyString.make(`run-attr-${attempt}`),
            cwd: TrimmedNonEmptyString.make(dirs.root),
            ...(input.scopedOnly !== undefined ? { scopedOnly: input.scopedOnly } : {}),
            ...(input.paths !== undefined
              ? { paths: input.paths.map((file) => TrimmedNonEmptyString.make(file)) }
              : {}),
            ...(input.distinctVerifyCmd === true
              ? { verifyCmd: TrimmedNonEmptyString.make(`run-check-${DISTINCT_WORDS[attempt]}`) }
              : {}),
          },
          options,
        )
        .pipe(
          Effect.tap((result) => Effect.sync(() => input.onResult?.(result))),
          Effect.map((result) => ({
            passed: result.status === "passed",
            truncated: result.truncated,
          })),
        );

  interface AttributionScenario {
    readonly name: string;
    readonly run: AttributionRun;
    readonly outputs: ReadonlyArray<TypecheckOutput>;
    readonly checklistFiles?: ReadonlyArray<string>;
    readonly rootTypecheck?: boolean;
    readonly outsideEdit?: boolean;
    readonly otherPackage?: boolean;
  }

  const runAttributionScenario = (scenario: AttributionScenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-attr-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-attr-base-" });
      const appDir = path.join(workspaceRoot, "apps", "app");
      yield* fs.makeDirectory(path.join(appDir, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceRoot, "pnpm-workspace.yaml"),
        "packages:\n  - apps/*\n",
      );
      const typecheckManifest = (name: string) =>
        encodeJson({ name, scripts: { typecheck: "tsc --noEmit" } });
      if (scenario.rootTypecheck === true) {
        yield* fs.writeFileString(
          path.join(workspaceRoot, "package.json"),
          typecheckManifest("root"),
        );
      }
      yield* fs.writeFileString(path.join(appDir, "package.json"), typecheckManifest("@acme/app"));
      yield* fs.writeFileString(path.join(appDir, "src", "target.ts"), "export const x = 1;\n");
      yield* fs.writeFileString(path.join(appDir, "src", "unrelated.ts"), "export const u = 1;\n");
      yield* fs.writeFileString(path.join(appDir, "README.md"), "# App\n");
      yield* fs.writeFileString(path.join(workspaceRoot, "README.md"), "# Root\n");
      const otherDir = path.join(workspaceRoot, "apps", "other");
      if (scenario.otherPackage === true) {
        yield* fs.makeDirectory(path.join(otherDir, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(otherDir, "package.json"),
          typecheckManifest("@acme/other"),
        );
        yield* fs.writeFileString(path.join(otherDir, "src", "clean.ts"), "export const c = 1;\n");
      }
      // A linked-worktree marker sends the breaker down its reset/clean branch; Git is a fake.
      yield* fs.writeFileString(
        path.join(workspaceRoot, ".git"),
        "gitdir: /synthetic/main/.git/worktrees/ec-attr\n",
      );

      const baseSha = "e1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
      const coderThreadId = ThreadId.make("thread:coder-attr");
      const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const teamScope = yield* Effect.gen(function* () {
        const created = yield* teamScratchpadScope(ThreadId.make("thread:team-attr"));
        yield* mutateTeamChecklist(created, {
          action: "set",
          items: [
            {
              id: "item-attr",
              text: "Edit target.ts",
              status: "in_progress",
              owner: "Coder",
              files: [...(scenario.checklistFiles ?? ["apps/app/src/target.ts"])],
              baseSha,
            },
          ],
        });
        yield* recordTeamDelegatedTaskContext(created, {
          taskId: NodeId.make("task-attr"),
          childThreadId: coderThreadId,
          checklistItemId: "item-attr",
          ownerRole: "implementation",
          baseSha,
        });
        return created;
      }).pipe(Effect.provide(configLayer));

      let attempt = 0;
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
        }
        const inspected = inspectChildCommand(command);
        const joined = [inspected.command, ...inspected.args].join(" ");
        if (joined.includes("lint")) {
          return Effect.succeed(
            makeStaticHandle({ exitCode: 0, stdout: encodeJson({ diagnostics: [] }) }),
          );
        }
        if (joined.includes("typecheck") || joined.includes("tsc")) {
          const attemptOutput = scenario.outputs[Math.min(attempt, scenario.outputs.length - 1)]!;
          // Package runs print package-relative paths, like the real TypeScript compiler.
          const cwd = (inspected.cwd ?? "").replaceAll("\\", "/");
          const pkg = ["apps/app", "apps/other"].find((dir) => cwd.endsWith(`/${dir}`));
          const output =
            (pkg !== undefined ? attemptOutput.packages?.[pkg] : undefined) ?? attemptOutput;
          return Effect.succeed(
            makeStaticHandle({
              exitCode: output.exitCode,
              stdout: pkg !== undefined ? output.stdout.replaceAll(`${pkg}/`, "") : output.stdout,
              ...(output.stderr !== undefined ? { stderr: output.stderr } : {}),
            }),
          );
        }
        if (inspected.command === "/bin/sh") {
          return Effect.succeed(
            makeStaticHandle({
              exitCode: 1,
              stderr: `Verify command failed in ${inspected.args.at(-1)}\n`,
            }),
          );
        }
        return Effect.succeed(
          makeStaticHandle({
            exitCode: 0,
            stdout: " Test Files  1 passed (1)\n      Tests  1 passed (1)\n",
          }),
        );
      });

      const changed =
        scenario.outsideEdit === true
          ? ["apps/app/src/target.ts", "apps/app/src/outside.ts"]
          : ["apps/app/src/target.ts"];
      const patch = [
        "diff --git a/apps/app/src/outside.ts b/apps/app/src/outside.ts",
        "--- a/apps/app/src/outside.ts",
        "+++ b/apps/app/src/outside.ts",
        "@@ -1,1 +1,2 @@",
        " export const y = 1;",
        "+export const z = 2;",
      ].join("\n");
      const gitCalls: Array<ReadonlyArray<string>> = [];
      const layer = makeTestLayer({
        workspaceRoot,
        baseDir,
        spawner,
        changedFiles: changed,
        gitExecute: (gitInput) =>
          Effect.sync(() => {
            gitCalls.push(gitInput.args);
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout:
                scenario.outsideEdit === true ? mockRawGitDiff(gitInput.args, changed, patch) : "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }),
      });

      const options: AttributionOptions = {
        teamScope,
        checklistItemId: "item-attr",
        callerThreadId: coderThreadId,
        isolation: "worktree",
        verifiedRun: {
          threadId: coderThreadId,
          runId: RunId.make("run-sim-attr"),
          model: "test-model",
        },
      };
      const simResults: Array<SimMemoryService.SimRunEvidence["result"]> = [];
      const simLayer = Layer.mock(SimMemoryService.SimMemoryService)({
        recordRunOutcome: (_run, evidence) =>
          Effect.sync(() => {
            simResults.push(evidence.result);
          }),
      });
      const results: Array<{ readonly passed: boolean; readonly truncated: boolean }> = [];
      for (const index of scenario.outputs.keys()) {
        attempt = index;
        results.push(
          yield* Effect.gen(function* () {
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            return yield* scenario.run(
              service,
              options,
              { root: workspaceRoot, app: appDir, other: otherDir },
              index,
            );
          }).pipe(
            Effect.provide(layer.pipe(Layer.provide(simLayer))),
            Effect.provideService(HostProcess.Platform, "linux"),
          ),
        );
      }

      const item = (yield* readTeamChecklist(teamScope).pipe(
        Effect.provide(configLayer),
      )).items.find((entry) => entry.id === "item-attr");
      const destructiveGitCalls = gitCalls.filter(
        (args) => args[0] === "reset" || args[0] === "clean" || args[0] === "checkout",
      );
      return { results, item, destructiveGitCalls, baseSha, simResults };
    });

  it.effect.each<AttributionScenario>([
    {
      name: "verify typecheck with omitted files from the package cwd",
      run: verifyTypecheck("app"),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED }),
    },
    {
      name: "verify typecheck with omitted files from the repository root",
      run: verifyTypecheck("root"),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED }),
      rootTypecheck: true,
    },
    {
      name: "verify typecheck with omitted files and a glob checklist scope",
      run: verifyTypecheck("app"),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED }),
      checklistFiles: ["apps/app/src/target*.ts"],
    },
    {
      name: "verify typecheck with explicit files and truncated unrelated output",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED, stderr: TRUNCATING_STDERR }),
    },
    {
      name: "verify typecheck with explicit files and truncated unparsed output",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: repeat3({ exitCode: 2, stdout: "", stderr: TRUNCATING_STDERR }),
    },
    {
      name: "verify typecheck with omitted files and truncated unparsed output",
      run: verifyTypecheck("app"),
      outputs: repeat3({ exitCode: 2, stdout: "", stderr: TRUNCATING_STDERR }),
    },
    {
      name: "full verify_diff with unrelated package errors",
      run: verifyDiffRun(),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED }),
    },
    {
      name: "full verify_diff with truncated unparsed typecheck output",
      run: verifyDiffRun(),
      outputs: repeat3({ exitCode: 2, stdout: "", stderr: TRUNCATING_STDERR }),
    },
    {
      name: "verify typecheck that crashes after only a checklist-file warning",
      run: verifyTypecheck("app"),
      outputs: repeat3({ exitCode: 2, stdout: tsWarning("target.ts") }),
    },
    {
      name: "verify typecheck with truncated output and only a checklist-file warning",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: repeat3({
        exitCode: 2,
        stdout: tsWarning("target.ts"),
        stderr: TRUNCATING_STDERR,
      }),
    },
    {
      name: "verify typecheck with explicit files that crashes after only an unrelated warning",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: repeat3({ exitCode: 2, stdout: tsWarning("unrelated.ts") }),
    },
    {
      name: "verify typecheck aimed at a failing unrelated package",
      run: verifyTypecheck("root", ["apps/other/src/clean.ts"]),
      outputs: repeat3({ exitCode: 2, stdout: OTHER_PACKAGE_ERROR }),
      otherPackage: true,
    },
    {
      name: "full verify_diff that crashes after only a checklist-file warning",
      run: verifyDiffRun(),
      outputs: repeat3({ exitCode: 2, stdout: tsWarning("target.ts") }),
    },
    {
      name: "verify_diff with explicit paths and truncated unrelated output",
      run: verifyDiffRun({ paths: ["apps/app/src/target.ts"] }),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED, stderr: TRUNCATING_STDERR }),
    },
    {
      name: "verify_diff with explicit paths and unparsed output",
      run: verifyDiffRun({ paths: ["apps/app/src/target.ts"] }),
      outputs: repeat3({ exitCode: 2, stdout: "" }),
    },
    {
      name: "verify typecheck with omitted files from a failing disjoint package cwd",
      run: verifyTypecheck("other"),
      outputs: repeat3({ exitCode: 2, stdout: OTHER_PACKAGE_ERROR }),
      otherPackage: true,
    },
    {
      name: "verify typecheck with unrelated errors in one package of a two-package item",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED }),
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
    },
    {
      name: "verify typecheck where an unrelated error in one package hides a crash in another",
      run: verifyTypecheck("root", BOTH_PACKAGES),
      outputs: repeat3(perPackage({ exitCode: 2, stdout: UNRELATED }, OTHER_CRASH)),
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
    },
    {
      name: "verify typecheck where an unrelated error in one package hides a warning-only failure",
      run: verifyTypecheck("root", BOTH_PACKAGES),
      outputs: repeat3(perPackage({ exitCode: 2, stdout: UNRELATED }, OTHER_WARNING_ONLY)),
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
    },
    {
      name: "verify_diff with explicit paths where an unrelated error hides a crash in another package",
      run: verifyDiffRun({ paths: BOTH_PACKAGES }),
      outputs: repeat3(perPackage({ exitCode: 2, stdout: UNRELATED }, OTHER_CRASH)),
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
    },
    {
      name: "verify_diff with explicit paths where an unrelated error hides a warning-only failure",
      run: verifyDiffRun({ paths: BOTH_PACKAGES }),
      outputs: repeat3(perPackage({ exitCode: 2, stdout: UNRELATED }, OTHER_WARNING_ONLY)),
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
    },
  ])("$name records neither a strike nor a pass receipt", (scenario) =>
    Effect.gen(function* () {
      const outcome = yield* runAttributionScenario(scenario);
      assert.isTrue(outcome.results.every((result) => !result.passed));
      assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
      assert.strictEqual(outcome.item?.consecutiveSameRootErrorCount ?? 0, 0);
      assert.strictEqual(outcome.item?.circuitBreakerTripped ?? false, false);
      assert.isFalse((outcome.item?.verificationEvidence ?? []).some((entry) => entry.passed));
      assert.deepStrictEqual(outcome.destructiveGitCalls, []);
      assert.deepStrictEqual(outcome.simResults, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each<AttributionScenario>([
    {
      name: "verify typecheck with omitted files and an in-scope error",
      run: verifyTypecheck("app"),
      outputs: repeat3({ exitCode: 2, stdout: `${UNRELATED}${IN_SCOPE}` }),
    },
    {
      name: "verify typecheck with explicit files and a parsed in-scope error before truncation",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: repeat3({ exitCode: 2, stdout: IN_SCOPE, stderr: TRUNCATING_STDERR }),
    },
    {
      name: "verify typecheck aimed at an unrelated file while a checklist file fails",
      run: verifyTypecheck("root", ["apps/app/src/unrelated.ts"]),
      outputs: repeat3({ exitCode: 2, stdout: IN_SCOPE }),
    },
    {
      name: "verify typecheck with a glob checklist scope and a matching error",
      run: verifyTypecheck("app"),
      outputs: repeat3({
        exitCode: 2,
        stdout: tsError("targetOne.ts", "TS2322", "Glob-scoped error."),
      }),
      checklistFiles: ["apps/app/src/target*.ts"],
    },
    {
      name: "verify typecheck with unrelated errors and an out-of-scope edit",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED }),
      outsideEdit: true,
    },
    {
      name: "full verify_diff with an in-scope typecheck error",
      run: verifyDiffRun(),
      outputs: repeat3({ exitCode: 2, stdout: `${UNRELATED}${IN_SCOPE}` }),
    },
    {
      name: "verify typecheck with an in-scope error in one package and a crash in another",
      run: verifyTypecheck("root", BOTH_PACKAGES),
      outputs: repeat3(perPackage({ exitCode: 2, stdout: IN_SCOPE }, OTHER_CRASH)),
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
    },
    {
      name: "verify typecheck with only unrelated errors and an out-of-scope edit",
      run: verifyTypecheck("app"),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED }),
      outsideEdit: true,
    },
    {
      name: "full verify_diff with only unrelated errors and an out-of-scope edit",
      run: verifyDiffRun(),
      outputs: repeat3({ exitCode: 2, stdout: UNRELATED }),
      outsideEdit: true,
    },
  ])("$name trips the breaker and resets the worktree", (scenario) =>
    Effect.gen(function* () {
      const outcome = yield* runAttributionScenario(scenario);
      assert.isTrue(outcome.results.every((result) => !result.passed));
      assert.strictEqual(outcome.item?.verificationRetryCount, 3);
      assert.strictEqual(outcome.item?.circuitBreakerTripped, true);
      assert.deepStrictEqual(outcome.destructiveGitCalls, [
        ["reset", "--hard", outcome.baseSha],
        ["clean", "-fd"],
      ]);
      assert.deepStrictEqual(outcome.simResults, ["fail", "fail", "fail"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each<AttributionScenario>([
    {
      name: "verify typecheck",
      run: verifyTypecheck("app"),
      outputs: [
        { exitCode: 2, stdout: `${SORTS_FIRST}${tsError("target.ts", "TS2322", "First.")}` },
        { exitCode: 2, stdout: `${SORTS_FIRST}${tsError("target.ts", "TS2304", "Second.")}` },
        { exitCode: 2, stdout: `${SORTS_FIRST}${tsError("target.ts", "TS2345", "Third.")}` },
      ],
    },
    {
      name: "full verify_diff",
      run: verifyDiffRun(),
      outputs: [
        { exitCode: 2, stdout: `${SORTS_FIRST}${tsError("target.ts", "TS2322", "First.")}` },
        { exitCode: 2, stdout: `${SORTS_FIRST}${tsError("target.ts", "TS2304", "Second.")}` },
        { exitCode: 2, stdout: `${SORTS_FIRST}${tsError("target.ts", "TS2345", "Third.")}` },
      ],
    },
    {
      name: "full verify_diff with capped unrelated errors and a different command failure",
      run: verifyDiffRun({ distinctVerifyCmd: true }),
      outputs: repeat3({ exitCode: 2, stdout: MANY_UNRELATED }),
    },
  ])("$name keys strikes on in-scope errors, not a constant unrelated one", (scenario) =>
    Effect.gen(function* () {
      const outcome = yield* runAttributionScenario(scenario);
      assert.strictEqual(outcome.item?.verificationRetryCount, 3);
      assert.strictEqual(outcome.item?.consecutiveSameRootErrorCount, 1);
      assert.strictEqual(outcome.item?.circuitBreakerTripped ?? false, false);
      assert.deepStrictEqual(outcome.destructiveGitCalls, []);
      assert.deepStrictEqual(outcome.simResults, ["fail", "fail", "fail"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each<AttributionScenario & { readonly passed: boolean }>([
    {
      name: "covered explicit files with only unrelated errors",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: [{ exitCode: 2, stdout: UNRELATED }],
      passed: false,
    },
    {
      name: "covered explicit files that pass",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: [{ exitCode: 0, stdout: "" }],
      passed: true,
    },
    {
      name: "omitted files from the checklist package cwd that pass",
      run: verifyTypecheck("app"),
      outputs: [CLEAN],
      passed: true,
    },
    {
      name: "explicit files in both packages of a two-package item that pass",
      run: verifyTypecheck("root", BOTH_PACKAGES),
      outputs: [CLEAN],
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
      passed: true,
    },
    {
      name: "both packages of a two-package item and only unrelated errors in one",
      run: verifyTypecheck("root", BOTH_PACKAGES),
      outputs: [perPackage({ exitCode: 2, stdout: UNRELATED }, CLEAN)],
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
      passed: false,
    },
    {
      name: "a glob checklist scope inside the checked package",
      run: verifyTypecheck("app"),
      outputs: [CLEAN],
      checklistFiles: ["apps/app/src/target*.ts"],
      passed: true,
    },
    {
      name: "a directory checklist scope inside the checked package",
      run: verifyTypecheck("app"),
      outputs: [CLEAN],
      checklistFiles: ["apps/app/src"],
      passed: true,
    },
    {
      name: "a subtree checklist scope of the checked package",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: [CLEAN],
      checklistFiles: ["apps/app/**"],
      passed: true,
    },
  ])("verify typecheck with $name records a passing receipt", (scenario) =>
    Effect.gen(function* () {
      const outcome = yield* runAttributionScenario(scenario);
      assert.deepStrictEqual(
        outcome.results.map((result) => result.passed),
        [scenario.passed],
      );
      assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
      assert.isTrue((outcome.item?.verificationEvidence ?? []).some((entry) => entry.passed));
      assert.deepStrictEqual(outcome.simResults, ["pass"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each<AttributionScenario>([
    {
      name: "aimed at a clean unrelated package",
      run: verifyTypecheck("root", ["apps/other/src/clean.ts"]),
      outputs: [CLEAN],
      otherPackage: true,
    },
    {
      name: "with omitted files from a clean disjoint package cwd",
      run: verifyTypecheck("other"),
      outputs: [CLEAN],
      otherPackage: true,
    },
    {
      name: "with explicit files in one package of a two-package item",
      run: verifyTypecheck("root", ["apps/app/src/target.ts"]),
      outputs: [CLEAN],
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
    },
    {
      name: "with omitted files from one package cwd of a two-package item",
      run: verifyTypecheck("app"),
      outputs: [CLEAN],
      checklistFiles: BOTH_PACKAGES,
      otherPackage: true,
    },
    {
      name: "with only an inert explicit file",
      run: verifyTypecheck("root", ["README.md"]),
      outputs: [CLEAN],
    },
    {
      name: "with an inert file matching a docs-only item",
      run: verifyTypecheck("root", ["README.md"]),
      outputs: [CLEAN],
      checklistFiles: ["README.md"],
    },
    {
      name: "with an inert file on an unscoped item",
      run: verifyTypecheck("root", ["README.md"]),
      outputs: [CLEAN],
      checklistFiles: [],
    },
    {
      name: "from a disjoint package for a docs-only item",
      run: verifyTypecheck("other"),
      outputs: [CLEAN],
      checklistFiles: ["README.md"],
      otherPackage: true,
    },
    {
      name: "with an inert explicit file of a mixed checklist item",
      run: verifyTypecheck("root", ["apps/app/README.md"]),
      outputs: [CLEAN],
      checklistFiles: ["apps/app/src/target.ts", "apps/app/README.md"],
    },
    {
      name: "aimed at a parent directory that runs only the root command",
      run: verifyTypecheck("root", ["apps"]),
      outputs: [CLEAN],
      rootTypecheck: true,
    },
    {
      name: "with omitted files from the repository root",
      run: verifyTypecheck("root"),
      outputs: [CLEAN],
      rootTypecheck: true,
    },
    {
      name: "with a glob checklist scope that spans packages",
      run: verifyTypecheck("app"),
      outputs: [CLEAN],
      checklistFiles: ["apps/**/*.ts"],
    },
  ])("verify typecheck $name records no receipt", (scenario) =>
    Effect.gen(function* () {
      const outcome = yield* runAttributionScenario(scenario);
      assert.deepStrictEqual(
        outcome.results.map((result) => result.passed),
        [true],
      );
      assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
      assert.isFalse((outcome.item?.verificationEvidence ?? []).some((entry) => entry.passed));
      assert.deepStrictEqual(outcome.simResults, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("verify_diff with explicit paths passes on another package's unrelated errors", () =>
    Effect.gen(function* () {
      const outcome = yield* runAttributionScenario({
        name: "explicit paths mixed clean",
        run: verifyDiffRun({ paths: BOTH_PACKAGES }),
        outputs: [perPackage({ exitCode: 2, stdout: UNRELATED }, CLEAN)],
        checklistFiles: BOTH_PACKAGES,
        otherPackage: true,
      });
      assert.deepStrictEqual(outcome.results, [{ passed: true, truncated: false }]);
      assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
      assert.deepStrictEqual(outcome.destructiveGitCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("verify_diff with explicit paths reports an in-scope failure without a strike", () =>
    Effect.gen(function* () {
      const diffResults: Array<ReviewVerifyDiffResult> = [];
      const outcome = yield* runAttributionScenario({
        name: "explicit paths in-scope",
        run: verifyDiffRun({
          paths: ["apps/app/src/target.ts"],
          onResult: (result) => diffResults.push(result),
        }),
        outputs: [{ exitCode: 2, stdout: `${UNRELATED}${IN_SCOPE}` }],
      });
      const typecheck = diffResults[0]?.checks.find((check) => check.source === "typecheck");
      assert.strictEqual(diffResults[0]?.status, "failed");
      assert.strictEqual(typecheck?.status, "failed");
      assert.strictEqual(typecheck?.errorCount, 1);
      assert.strictEqual(typecheck?.outOfScopeErrorCount, 1);
      assert.deepStrictEqual(
        diffResults[0]?.diagnostics.map((diag) => [diag.file, diag.code]),
        [["apps/app/src/target.ts", "TS2322"]],
      );
      // Path-scoped runs never record checklist attempts or SIM outcomes.
      assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
      assert.deepStrictEqual(outcome.simResults, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("scoped verify_diff does not pass on truncated unrelated typecheck output", () =>
    Effect.gen(function* () {
      const outcome = yield* runAttributionScenario({
        name: "scopedOnly",
        run: verifyDiffRun({ scopedOnly: true }),
        outputs: [{ exitCode: 2, stdout: UNRELATED, stderr: TRUNCATING_STDERR }],
      });
      assert.deepStrictEqual(outcome.results, [{ passed: false, truncated: true }]);
      assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
      assert.deepStrictEqual(outcome.destructiveGitCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const THREE_UNRELATED_RELATIVE = [
    "src/unrelated1.ts(1,14): error TS2322: Pre-existing unrelated error 1.\n",
    "src/unrelated2.ts(1,14): error TS2322: Pre-existing unrelated error 2.\n",
    "src/unrelated3.ts(1,14): error TS2322: Pre-existing unrelated error 3.\n",
  ].join("");
  // Positions the tail window directly at "TS377141: Add a brand." so display clipping
  // drops the preceding file, severity, and earlier errors from logTail.
  const makeClippedSuggestionStdout = (
    prefix: string,
    suggestionFile: string,
    totalLength: number,
  ) => {
    const suggestionHead = `${suggestionFile}:1:1: suggestion `;
    const suggestionTail = "TS377141: Add a brand.\n";
    const targetTailStart = Math.min(totalLength, 4 * 1024 * 1024) - 4_000;
    const padLen = targetTailStart - prefix.length - suggestionHead.length;
    const afterSuggestionLen = totalLength - (targetTailStart + suggestionTail.length);
    assert.isAtLeast(padLen, 1);
    assert.isAtLeast(afterSuggestionLen, 1);
    return (
      prefix +
      "p".repeat(padLen - 1) +
      "\n" +
      suggestionHead +
      suggestionTail +
      "t".repeat(afterSuggestionLen)
    );
  };

  it.effect(
    "scoped verify_diff parses full output before logTail and ignores clipped suggestion TS377141",
    () =>
      Effect.gen(function* () {
        for (const suggestionFile of ["src/unrelated4.ts", "src/target.ts"] as const) {
          const diffResults: Array<ReviewVerifyDiffResult> = [];
          const outcome = yield* runAttributionScenario({
            name: `clipped suggestion ${suggestionFile}`,
            run: verifyDiffRun({
              paths: ["apps/app/src/target.ts"],
              onResult: (result) => diffResults.push(result),
            }),
            outputs: [
              {
                exitCode: 2,
                stdout: makeClippedSuggestionStdout(
                  THREE_UNRELATED_RELATIVE,
                  suggestionFile,
                  5_000,
                ),
              },
            ],
          });
          const result = diffResults[0]!;
          const typecheck = result.checks.find((check) => check.source === "typecheck")!;
          assert.notInclude(typecheck.logTail ?? "", "TS377141");
          assert.notInclude(typecheck.logTail ?? "", "Add a brand");
          assert.notInclude(typecheck.logTail ?? "", "unrelated1.ts");
          assert.strictEqual(result.status, "passed");
          assert.strictEqual(result.truncated, false);
          assert.strictEqual(typecheck.status, "passed");
          assert.strictEqual(typecheck.errorCount, 0);
          assert.strictEqual(typecheck.warningCount, 0);
          assert.strictEqual(typecheck.outOfScopeErrorCount, 3);
          assert.deepStrictEqual(result.diagnostics, []);
          assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
          assert.deepStrictEqual(outcome.simResults, []);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "full verify_diff counts three unrelated errors without counting suggestion TS377141 or implicating target",
    () =>
      Effect.gen(function* () {
        const diffResults: Array<ReviewVerifyDiffResult> = [];
        const outcome = yield* runAttributionScenario({
          name: "full clipped suggestion",
          run: verifyDiffRun({ onResult: (result) => diffResults.push(result) }),
          outputs: [
            {
              exitCode: 2,
              stdout: makeClippedSuggestionStdout(THREE_UNRELATED_RELATIVE, "src/target.ts", 5_000),
            },
          ],
        });
        const result = diffResults[0]!;
        const typecheck = result.checks.find((check) => check.source === "typecheck")!;
        assert.notInclude(typecheck.logTail ?? "", "TS377141");
        assert.notInclude(typecheck.logTail ?? "", "Add a brand");
        assert.notInclude(typecheck.logTail ?? "", "unrelated1.ts");
        assert.strictEqual(result.status, "failed");
        assert.strictEqual(typecheck.status, "failed");
        assert.strictEqual(typecheck.errorCount, 3);
        assert.strictEqual(typecheck.warningCount, 0);
        assert.deepStrictEqual(
          result.diagnostics.filter((diag) => diag.severity === "error").map((diag) => diag.file),
          [
            "apps/app/src/unrelated1.ts",
            "apps/app/src/unrelated2.ts",
            "apps/app/src/unrelated3.ts",
          ],
        );
        assert.deepStrictEqual(
          result.diagnostics.filter((diag) => diag.file === "apps/app/src/target.ts"),
          [],
        );
        assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
        assert.deepStrictEqual(outcome.simResults, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scoped verify_diff keeps capture truncation fail-closed without implicating target or promoting clipped TS377141",
    () =>
      Effect.gen(function* () {
        const diffResults: Array<ReviewVerifyDiffResult> = [];
        const outcome = yield* runAttributionScenario({
          name: "capture truncated clipped suggestion",
          run: verifyDiffRun({
            paths: ["apps/app/src/target.ts"],
            onResult: (result) => diffResults.push(result),
          }),
          outputs: [
            {
              exitCode: 2,
              stdout: makeClippedSuggestionStdout(
                THREE_UNRELATED_RELATIVE,
                "src/unrelated4.ts",
                4 * 1024 * 1024 + 64,
              ),
            },
          ],
        });
        const result = diffResults[0]!;
        const typecheck = result.checks.find((check) => check.source === "typecheck")!;
        assert.notInclude(typecheck.logTail ?? "", "TS377141");
        assert.notInclude(typecheck.logTail ?? "", "Add a brand");
        assert.strictEqual(result.status, "failed");
        assert.strictEqual(result.truncated, true);
        assert.strictEqual(typecheck.status, "failed");
        assert.strictEqual(typecheck.errorCount, 1);
        assert.strictEqual(typecheck.outOfScopeErrorCount, 3);
        const typecheckErrors = result.diagnostics.filter(
          (diag) => diag.source === "typecheck" && diag.severity === "error",
        );
        assert.strictEqual(typecheckErrors.length, 1);
        assert.strictEqual(typecheckErrors[0]?.file, "");
        assert.notInclude(typecheckErrors[0]?.message ?? "", "TS377141");
        assert.notInclude(typecheckErrors[0]?.message ?? "", "Add a brand");
        assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
        assert.deepStrictEqual(outcome.simResults, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scoped verify_diff keeps unexplained nonzero typecheck fail-closed without implicating target or promoting clipped TS377141",
    () =>
      Effect.gen(function* () {
        const diffResults: Array<ReviewVerifyDiffResult> = [];
        const outcome = yield* runAttributionScenario({
          name: "unexplained package clipped suggestion",
          run: verifyDiffRun({
            paths: BOTH_PACKAGES,
            onResult: (result) => diffResults.push(result),
          }),
          outputs: [
            perPackage(
              { exitCode: 2, stdout: THREE_UNRELATED_RELATIVE },
              {
                exitCode: 2,
                stdout: makeClippedSuggestionStdout("", "src/clean.ts", 5_000),
              },
            ),
          ],
          checklistFiles: BOTH_PACKAGES,
          otherPackage: true,
        });
        const result = diffResults[0]!;
        const typecheck = result.checks.find((check) => check.source === "typecheck")!;
        assert.notInclude(typecheck.logTail ?? "", "TS377141");
        assert.notInclude(typecheck.logTail ?? "", "Add a brand");
        assert.strictEqual(result.status, "failed");
        assert.strictEqual(result.truncated, false);
        assert.strictEqual(typecheck.status, "failed");
        assert.strictEqual(typecheck.errorCount, 1);
        assert.strictEqual(typecheck.outOfScopeErrorCount, 3);
        const typecheckErrors = result.diagnostics.filter(
          (diag) => diag.source === "typecheck" && diag.severity === "error",
        );
        assert.strictEqual(typecheckErrors.length, 1);
        assert.strictEqual(typecheckErrors[0]?.file, "");
        assert.notInclude(typecheckErrors[0]?.message ?? "", "TS377141");
        assert.notInclude(typecheckErrors[0]?.message ?? "", "Add a brand");
        assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
        assert.deepStrictEqual(outcome.simResults, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scoped verify_diff keeps single-package suggestion-only nonzero exit unlocated and drops TS377141",
    () =>
      Effect.gen(function* () {
        const diffResults: Array<ReviewVerifyDiffResult> = [];
        const outcome = yield* runAttributionScenario({
          name: "single package suggestion only",
          run: verifyDiffRun({
            paths: ["apps/app/src/target.ts"],
            onResult: (result) => diffResults.push(result),
          }),
          outputs: [
            {
              exitCode: 2,
              stdout: "src/target.ts:1:1: suggestion TS377141: Add a brand.\n",
            },
          ],
        });
        const result = diffResults[0]!;
        const typecheck = result.checks.find((check) => check.source === "typecheck")!;
        assert.strictEqual(result.status, "failed");
        assert.strictEqual(result.truncated, false);
        assert.strictEqual(typecheck.status, "failed");
        assert.strictEqual(typecheck.errorCount, 1);
        assert.strictEqual(typecheck.warningCount, 0);
        assert.isUndefined(typecheck.logTail);
        assert.deepStrictEqual(
          result.diagnostics.map((diag) => [diag.file, diag.severity, diag.code ?? ""]),
          [["", "error", ""]],
        );
        const typecheckError = result.diagnostics.find((diag) => diag.severity === "error")!;
        assert.notInclude(typecheckError.message, "TS377141");
        assert.strictEqual(outcome.item?.verificationRetryCount ?? 0, 0);
        assert.deepStrictEqual(outcome.simResults, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifyDiff scopes linked checklist plans to matching globs and deletions while keeping full policy scan, pinned verifyCmd, explicit paths priority, and scopedOnly:false opt-out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-linked-scope-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-linked-scope-base-" });
        const appSrc = path.join(workspaceRoot, "apps", "app", "src");
        const otherSrc = path.join(workspaceRoot, "apps", "other", "src");
        yield* fs.makeDirectory(appSrc, { recursive: true });
        yield* fs.makeDirectory(otherSrc, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        const manifest = (name: string) =>
          encodeJson({ name, scripts: { typecheck: "tsc --noEmit", test: "vitest run" } });
        yield* fs.writeFileString(path.join(appSrc, "..", "package.json"), manifest("@acme/app"));
        yield* fs.writeFileString(
          path.join(otherSrc, "..", "package.json"),
          manifest("@acme/other"),
        );
        yield* fs.writeFileString(path.join(appSrc, "keep.ts"), "export const keep = 1;\n");
        yield* fs.writeFileString(path.join(otherSrc, "unrelated.ts"), "export const bad = 1;\n");

        const baseSha = "b1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
        const changed = [
          "apps/app/src/keep.ts",
          "apps/app/src/deleted.ts",
          "apps/other/src/unrelated.ts",
        ];
        const diffText = [
          "diff --git a/apps/app/src/keep.ts b/apps/app/src/keep.ts",
          "--- a/apps/app/src/keep.ts",
          "+++ b/apps/app/src/keep.ts",
          "@@ -1,1 +1,2 @@",
          " export const keep = 1;",
          "+export const kept = 2;",
          "diff --git a/apps/other/src/unrelated.ts b/apps/other/src/unrelated.ts",
          "--- a/apps/other/src/unrelated.ts",
          "+++ b/apps/other/src/unrelated.ts",
          "@@ -1,1 +1,2 @@",
          " export const bad = 1;",
          "+export const alsoBad = 2;",
        ].join("\n");

        const configLayer = ServerConfig.layerTest(workspaceRoot, baseDir).pipe(
          Layer.provideMerge(NodeServices.layer),
        );
        const teamScope = yield* Effect.gen(function* () {
          const scope = yield* teamScratchpadScope(ThreadId.make("thread:linked-scope"));
          yield* mutateTeamChecklist(scope, {
            action: "set",
            items: [
              {
                id: "item-linked-scope",
                text: "Edit app globs",
                status: "in_progress",
                owner: "Coder",
                files: ["apps/app/src/*.ts"],
                baseSha,
                verifyCmd: "echo pinned-scope-cmd",
              },
            ],
          });
          return scope;
        }).pipe(Effect.provide(configLayer));

        const spawns: Array<RecordedSpawn> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            const inspected = inspectChildCommand(command);
            spawns.push(inspected);
            const joined = [inspected.command, ...inspected.args].join(" ");
            if (joined.includes("lint --format json")) {
              return Effect.succeed(
                makeStaticHandle({ exitCode: 0, stdout: encodeJson({ diagnostics: [] }) }),
              );
            }
            if (joined.includes("pinned-scope-cmd")) {
              return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "pinned ok\n" }));
            }
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "" }));
        });

        const layer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner,
          changedFiles: changed,
          gitExecute: (gitInput) =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: mockRawGitDiff(gitInput.args, changed, diffText),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        });

        const runWith = (
          runId: string,
          extras: { paths?: ReadonlyArray<string>; scopedOnly?: boolean } = {},
        ) =>
          Effect.gen(function* () {
            spawns.length = 0;
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            const result = yield* service.verifyDiff(
              {
                runId: TrimmedNonEmptyString.make(runId),
                cwd: TrimmedNonEmptyString.make(workspaceRoot),
                ...(extras.paths !== undefined
                  ? { paths: extras.paths.map((file) => TrimmedNonEmptyString.make(file)) }
                  : {}),
                ...(extras.scopedOnly !== undefined ? { scopedOnly: extras.scopedOnly } : {}),
              },
              { teamScope, checklistItemId: "item-linked-scope" },
            );
            return { result, spawns: [...spawns] };
          }).pipe(Effect.provide(layer));

        // Default linked run limits planning to apps/app/src/*.ts (glob + deletion excluded from lint),
        // skips apps/other, runs pinned verifyCmd, stays non-partial, and still flags out_of_scope_file.
        const defaultRun = yield* runWith("run-linked-default");
        assert.isUndefined(defaultRun.result.partial);
        assert.isTrue(
          defaultRun.spawns.some((s) =>
            [s.command, ...s.args].join(" ").includes("pinned-scope-cmd"),
          ),
        );
        const defaultLint = defaultRun.spawns.find((s) => s.args.includes("lint"))!;
        assert.include(defaultLint.args, "apps/app/src/keep.ts");
        assert.notInclude(defaultLint.args, "apps/app/src/deleted.ts");
        assert.notInclude(defaultLint.args, "apps/other/src/unrelated.ts");
        assert.strictEqual(defaultRun.spawns.filter((s) => s.args.includes("typecheck")).length, 1);
        assert.isTrue(
          (defaultRun.spawns.find((s) => s.args.includes("typecheck"))?.cwd ?? "")
            .replaceAll("\\", "/")
            .endsWith("/apps/app"),
        );
        assert.strictEqual(defaultRun.result.status, "failed");
        assert.isTrue(
          defaultRun.result.diagnostics.some(
            (diag) =>
              diag.file === "apps/other/src/unrelated.ts" && diag.code === "out_of_scope_file",
          ),
        );

        // Explicit paths override linked scope.
        const explicitRun = yield* runWith("run-linked-explicit", {
          paths: ["apps/other/src/unrelated.ts"],
        });
        assert.isTrue(explicitRun.result.partial);
        const explicitLint = explicitRun.spawns.find((s) => s.args.includes("lint"))!;
        assert.include(explicitLint.args, "apps/other/src/unrelated.ts");
        assert.notInclude(explicitLint.args, "apps/app/src/keep.ts");

        // scopedOnly:false without paths opts out to full dirty diff.
        const fullOptOut = yield* runWith("run-linked-optout", { scopedOnly: false });
        assert.isUndefined(fullOptOut.result.partial);
        const optOutLint = fullOptOut.spawns.find((s) => s.args.includes("lint"))!;
        assert.include(optOutLint.args, "apps/app/src/keep.ts");
        assert.include(optOutLint.args, "apps/other/src/unrelated.ts");
      }).pipe(
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provideService(SpawnExecutableResolution, () => undefined),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.live(
    "verifyDiff includes unchanged initially dirty files in scopedOnly:false full-diff opt-out while keeping default linked scope, explicit paths precedence, and evidence exemptions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-linked-optout-dirty-" });
        const workspaceRoot = yield* fs.realPath(rootDir);
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-linked-optout-state-" });
        const appSrc = path.join(workspaceRoot, "apps", "app", "src");
        const otherSrc = path.join(workspaceRoot, "apps", "other", "src");
        yield* fs.makeDirectory(appSrc, { recursive: true });
        yield* fs.makeDirectory(otherSrc, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        const manifest = (name: string) =>
          encodeJson({ name, scripts: { typecheck: "tsc --noEmit", test: "vitest run" } });
        yield* fs.writeFileString(path.join(appSrc, "..", "package.json"), manifest("@acme/app"));
        yield* fs.writeFileString(
          path.join(otherSrc, "..", "package.json"),
          manifest("@acme/other"),
        );
        const keepPath = path.join(appSrc, "keep.ts");
        const baselinePath = path.join(otherSrc, "baseline.ts");
        yield* fs.writeFileString(keepPath, "export const keep = 1;\n");
        yield* fs.writeFileString(baselinePath, "export const baseline = 1;\n");

        const config = ServerConfig.layerTest(workspaceRoot, baseDir);
        const git = yield* GitVcsDriver.GitVcsDriver.pipe(
          Effect.provide(
            GitVcsDriver.layer.pipe(
              Layer.provide(config),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );
        const runGit = (args: ReadonlyArray<string>) =>
          git.execute({ operation: "linked opt-out fixture", cwd: workspaceRoot, args });
        yield* runGit(["init"]);
        yield* runGit([
          "add",
          "--",
          "pnpm-workspace.yaml",
          "apps/app/package.json",
          "apps/other/package.json",
          "apps/app/src/keep.ts",
          "apps/other/src/baseline.ts",
        ]);
        yield* runGit([
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "initial",
        ]);
        const baseSha = (yield* runGit(["rev-parse", "HEAD"])).stdout.trim();

        // Dirty outside-scope file before checklist creation so it stays unchanged at baseline.
        yield* fs.writeFileString(baselinePath, "export const baseline = 2;\n");

        const lead = ThreadId.make("thread:linked-optout-dirty");
        const leadLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({ ...liveThreadShell(lead), worktreePath: workspaceRoot }),
        });
        const teamScope = yield* teamScratchpadScope(lead).pipe(Effect.provide(config));
        yield* mutateTeamChecklist(teamScope, {
          action: "set",
          items: [
            {
              id: "item-linked-optout-dirty",
              text: "Edit app scope with baseline dirty file",
              status: "in_progress",
              owner: "Coder",
              files: ["apps/app/src/*.ts"],
              baseSha,
              verifyCmd: "echo pinned-optout-cmd",
            },
          ],
        }).pipe(Effect.provide(leadLayer), Effect.provideService(GitVcsDriver.GitVcsDriver, git));

        // Edit in-scope file after checklist capture.
        yield* fs.writeFileString(keepPath, "export const keep = 2;\n");

        const spawns: Array<RecordedSpawn> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            const inspected = inspectChildCommand(command);
            spawns.push(inspected);
            const joined = [inspected.command, ...inspected.args].join(" ");
            if (joined.includes("lint --format json")) {
              return Effect.succeed(
                makeStaticHandle({ exitCode: 0, stdout: encodeJson({ diagnostics: [] }) }),
              );
            }
            if (joined.includes("pinned-optout-cmd")) {
              return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "pinned ok\n" }));
            }
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "" }));
        });

        const layer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner,
          reviewGit: git,
        });
        const defaultResolveExecutable = yield* SpawnExecutableResolution;
        const resolveNonVpExecutable: typeof defaultResolveExecutable = (command, platform, env) =>
          /(?:^|[\\/])vp(?:\.(?:cmd|bat|exe))?$/i.test(command)
            ? undefined
            : defaultResolveExecutable(command, platform, env);
        const runWith = (
          runId: string,
          extras: { paths?: ReadonlyArray<string>; scopedOnly?: boolean } = {},
        ) =>
          Effect.gen(function* () {
            spawns.length = 0;
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            const result = yield* service.verifyDiff(
              {
                runId: TrimmedNonEmptyString.make(runId),
                cwd: TrimmedNonEmptyString.make(workspaceRoot),
                ...(extras.paths !== undefined
                  ? { paths: extras.paths.map((file) => TrimmedNonEmptyString.make(file)) }
                  : {}),
                ...(extras.scopedOnly !== undefined ? { scopedOnly: extras.scopedOnly } : {}),
              },
              {
                teamScope,
                checklistItemId: "item-linked-optout-dirty",
                callerThreadId: lead,
                leaderCheckoutRoot: workspaceRoot,
                readLeaderCheckoutRoot: Effect.succeed(workspaceRoot),
              },
            );
            return { result, spawns: [...spawns] };
          }).pipe(
            Effect.provide(layer),
            Effect.provideService(SpawnExecutableResolution, resolveNonVpExecutable),
          );
        const typecheckCwds = (runSpawns: ReadonlyArray<RecordedSpawn>) =>
          runSpawns
            .filter((s) => s.args.includes("typecheck"))
            .map((s) => (s.cwd ?? "").replaceAll("\\", "/"))
            .toSorted();

        const defaultRun = yield* runWith("run-dirty-default");
        assert.isUndefined(defaultRun.result.partial);
        const defaultLint = defaultRun.spawns.find((s) => s.args.includes("lint"))!;
        assert.include(defaultLint.args, "apps/app/src/keep.ts");
        assert.notInclude(defaultLint.args, "apps/other/src/baseline.ts");
        assert.strictEqual(typecheckCwds(defaultRun.spawns).length, 1);
        assert.isTrue(typecheckCwds(defaultRun.spawns)[0]!.endsWith("/apps/app"));
        assert.isFalse(
          defaultRun.result.diagnostics.some(
            (diag) =>
              diag.file === "apps/other/src/baseline.ts" && diag.code === "out_of_scope_file",
          ),
        );

        const fullOptOut = yield* runWith("run-dirty-optout", { scopedOnly: false });
        assert.isUndefined(fullOptOut.result.partial);
        const optOutLint = fullOptOut.spawns.find((s) => s.args.includes("lint"))!;
        assert.include(optOutLint.args, "apps/app/src/keep.ts");
        assert.include(optOutLint.args, "apps/other/src/baseline.ts");
        const optOutTypechecks = typecheckCwds(fullOptOut.spawns);
        assert.strictEqual(optOutTypechecks.length, 2);
        assert.isTrue(optOutTypechecks[0]!.endsWith("/apps/app"));
        assert.isTrue(optOutTypechecks[1]!.endsWith("/apps/other"));
        assert.isFalse(
          fullOptOut.result.diagnostics.some(
            (diag) =>
              diag.file === "apps/other/src/baseline.ts" && diag.code === "out_of_scope_file",
          ),
        );

        const explicitRun = yield* runWith("run-dirty-explicit", {
          paths: ["apps/app/src/keep.ts"],
          scopedOnly: false,
        });
        assert.isTrue(explicitRun.result.partial);
        const explicitLint = explicitRun.spawns.find((s) => s.args.includes("lint"))!;
        assert.include(explicitLint.args, "apps/app/src/keep.ts");
        assert.notInclude(explicitLint.args, "apps/other/src/baseline.ts");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifyDiff runs typecheck, lint, test, cargo, and verify_cmd concurrently with canonical order, per-stage durations, cancellation, and typed error interruption",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-par5-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-par5-base-" });
        const appSrcDir = path.join(workspaceRoot, "apps", "app", "src");
        const crateSrcDir = path.join(workspaceRoot, "crates", "core", "src");
        yield* fs.makeDirectory(appSrcDir, { recursive: true });
        yield* fs.makeDirectory(crateSrcDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "package.json"),
          encodeJson({ name: "@acme/app", scripts: { typecheck: "tsc --noEmit" } }),
        );
        yield* fs.writeFileString(path.join(appSrcDir, "item.ts"), "export const x = 1;\n");
        yield* fs.writeFileString(path.join(appSrcDir, "item.test.ts"), "export {};\n");
        yield* fs.writeFileString(
          path.join(workspaceRoot, "crates", "core", "Cargo.toml"),
          '[package]\nname = "core"\nversion = "0.1.0"\n',
        );
        yield* fs.writeFileString(path.join(crateSrcDir, "lib.rs"), "pub fn ok() {}\n");

        const targetPaths = [
          TrimmedNonEmptyString.make("apps/app/src/item.ts"),
          TrimmedNonEmptyString.make("apps/app/src/item.test.ts"),
          TrimmedNonEmptyString.make("crates/core/src/lib.rs"),
        ];

        type Stage5 = "typecheck" | "lint" | "test" | "cargo" | "verify_cmd";
        const classify5 = (joined: string): Stage5 | undefined => {
          if (joined.includes("run typecheck")) return "typecheck";
          if (joined.includes("lint --format json")) return "lint";
          if (joined.includes("test run --passWithNoTests")) return "test";
          if (joined.includes("check --message-format=json")) return "cargo";
          if (joined.includes("par5-custom-cmd")) return "verify_cmd";
          return undefined;
        };

        // 1. All 5 overlap, finish verify_cmd -> cargo -> test -> lint -> typecheck, merge canonically.
        let active = 0;
        let maxActive = 0;
        const started = new Set<Stage5>();
        const completedOrder: Array<Stage5> = [];
        const allFiveStarted = yield* Deferred.make<void>();
        const releases: Record<Stage5, Deferred.Deferred<void>> = {
          typecheck: yield* Deferred.make<void>(),
          lint: yield* Deferred.make<void>(),
          test: yield* Deferred.make<void>(),
          cargo: yield* Deferred.make<void>(),
          verify_cmd: yield* Deferred.make<void>(),
        };
        const finished: Record<Stage5, Deferred.Deferred<void>> = {
          typecheck: yield* Deferred.make<void>(),
          lint: yield* Deferred.make<void>(),
          test: yield* Deferred.make<void>(),
          cargo: yield* Deferred.make<void>(),
          verify_cmd: yield* Deferred.make<void>(),
        };

        const overlapSpawner = ChildProcessSpawner.make((command) => {
          const inspected = ChildProcess.isStandardCommand(command)
            ? inspectChildCommand(command)
            : { command: "", args: [] };
          const stage = classify5([inspected.command, ...inspected.args].join(" "));
          if (stage === undefined) return Effect.succeed(makeStaticHandle({ exitCode: 0 }));
          return Effect.gen(function* () {
            active += 1;
            if (active > maxActive) maxActive = active;
            started.add(stage);
            if (started.size === 5) yield* Deferred.succeed(allFiveStarted, undefined);
            yield* Deferred.await(releases[stage]);
            completedOrder.push(stage);
            yield* Deferred.succeed(finished[stage], undefined);
            if (stage === "lint") {
              return makeStaticHandle({ exitCode: 0, stdout: encodeJson({ diagnostics: [] }) });
            }
            if (stage === "test") {
              return makeStaticHandle({
                exitCode: 0,
                stdout: " Test Files  1 passed (1)\n      Tests  1 passed (1)\n",
              });
            }
            return makeStaticHandle({ exitCode: 0, stdout: `${stage}-marker\n` });
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                active -= 1;
              }),
            ),
          );
        });

        const overlapResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const fiber = yield* Effect.forkChild(
            service.verifyDiff({
              runId: TrimmedNonEmptyString.make("run-par5-overlap"),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: targetPaths,
              verifyCmd: TrimmedNonEmptyString.make("echo par5-custom-cmd"),
            }),
          );
          yield* Deferred.await(allFiveStarted);
          assert.strictEqual(active, 5);
          assert.strictEqual(maxActive, 5);
          for (const stage of ["verify_cmd", "cargo", "test", "lint", "typecheck"] as const) {
            yield* Deferred.succeed(releases[stage], undefined);
            yield* Deferred.await(finished[stage]);
          }
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(makeTestLayer({ workspaceRoot, baseDir, spawner: overlapSpawner })));

        assert.deepStrictEqual(completedOrder, [
          "verify_cmd",
          "cargo",
          "test",
          "lint",
          "typecheck",
        ]);
        assert.strictEqual(overlapResult.status, "passed");
        assert.deepStrictEqual(
          overlapResult.checks.map((check) => [check.source, check.status]),
          [
            ["typecheck", "passed"],
            ["lint", "passed"],
            ["test", "passed"],
            ["cargo", "passed"],
            ["verify_cmd", "passed"],
          ],
        );
        for (const check of overlapResult.checks) {
          assert.isAtLeast(check.durationMs, 0);
        }

        // 2. Cancellation interrupts cargo and verify_cmd alongside host checks in canonical order.
        const cancelSpawned = yield* Deferred.make<void>();
        const cancelStarted = new Set<Stage5>();
        const cargoKilled = yield* Deferred.make<void>();
        const verifyCmdKilled = yield* Deferred.make<void>();
        const neverExits = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const cancelSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const inspected = ChildProcess.isStandardCommand(command)
              ? inspectChildCommand(command)
              : { command: "", args: [] };
            const stage = classify5([inspected.command, ...inspected.args].join(" "));
            if (stage === undefined) return makeStaticHandle({ exitCode: 0 });
            if (stage === "cargo") {
              yield* Effect.addFinalizer(() => Deferred.succeed(cargoKilled, undefined));
            }
            if (stage === "verify_cmd") {
              yield* Effect.addFinalizer(() => Deferred.succeed(verifyCmdKilled, undefined));
            }
            cancelStarted.add(stage);
            if (cancelStarted.size === 5) yield* Deferred.succeed(cancelSpawned, undefined);
            if (stage === "typecheck" || stage === "lint" || stage === "test") {
              return makeStaticHandle({
                exitCode: 0,
                stdout:
                  stage === "lint"
                    ? "[]"
                    : stage === "test"
                      ? " Test Files  1 passed (1)\n      Tests  1 passed (1)\n"
                      : "",
              });
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(stage === "cargo" ? 2001 : 2002),
              exitCode: Deferred.await(neverExits),
              isRunning: Effect.succeed(true),
              kill: () =>
                Deferred.succeed(stage === "cargo" ? cargoKilled : verifyCmdKilled, undefined).pipe(
                  Effect.asVoid,
                ),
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

        const cancelResult = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const runId = TrimmedNonEmptyString.make("run-par5-cancel");
          const fiber = yield* Effect.forkChild(
            service.verifyDiff({
              runId,
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              paths: targetPaths,
              verifyCmd: TrimmedNonEmptyString.make("echo par5-custom-cmd"),
            }),
          );
          yield* Deferred.await(cancelSpawned);
          yield* service.cancelVerifyDiff({ runId });
          yield* Deferred.await(cargoKilled);
          yield* Deferred.await(verifyCmdKilled);
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(makeTestLayer({ workspaceRoot, baseDir, spawner: cancelSpawner })));

        assert.strictEqual(cancelResult.status, "cancelled");
        assert.deepStrictEqual(
          cancelResult.checks.map((check) => [check.source, check.status]),
          [
            ["typecheck", "passed"],
            ["lint", "passed"],
            ["test", "passed"],
            ["cargo", "cancelled"],
            ["verify_cmd", "cancelled"],
          ],
        );

        // 3. A typed spawn error in cargo interrupts a stuck verify_cmd sibling.
        const errVerifyStarted = yield* Deferred.make<void>();
        const errVerifyKilled = yield* Deferred.make<void>();
        const errSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const inspected = ChildProcess.isStandardCommand(command)
              ? inspectChildCommand(command)
              : { command: "", args: [] };
            const stage = classify5([inspected.command, ...inspected.args].join(" "));
            if (stage === "cargo") {
              yield* Deferred.await(errVerifyStarted);
              return yield* PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                cause: new Error("spawn cargo ENOENT"),
              });
            }
            if (stage === "verify_cmd") {
              yield* Effect.addFinalizer(() => Deferred.succeed(errVerifyKilled, undefined));
              yield* Deferred.succeed(errVerifyStarted, undefined);
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(2003),
                exitCode: Deferred.await(neverExits),
                isRunning: Effect.succeed(true),
                kill: () => Deferred.succeed(errVerifyKilled, undefined).pipe(Effect.asVoid),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.never,
                stderr: Stream.never,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }
            return makeStaticHandle({ exitCode: 0, stdout: stage === "lint" ? "[]" : "" });
          }),
        );

        const errExit = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          return yield* service.verifyDiff({
            runId: TrimmedNonEmptyString.make("run-par5-err"),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            paths: targetPaths,
            verifyCmd: TrimmedNonEmptyString.make("echo par5-custom-cmd"),
          });
        }).pipe(
          Effect.provide(makeTestLayer({ workspaceRoot, baseDir, spawner: errSpawner })),
          Effect.result,
        );

        assert.isTrue(errExit._tag === "Failure");
        yield* Deferred.await(errVerifyKilled);
      }).pipe(
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provideService(SpawnExecutableResolution, () => undefined),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "verifyDiff strips suggestion TS lines from verify_cmd previews and verify mode=typecheck output before clipping",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sugg-preview-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-sugg-preview-base-" });
        yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "package.json"),
          encodeJson({ name: "pkg", scripts: { typecheck: "tsc --noEmit" } }),
        );
        yield* fs.writeFileString(path.join(workspaceRoot, "src", "a.ts"), "export const a = 1;\n");

        const suggestionLine =
          "src/a.ts:1:1: suggestion TS377141: Add a brand. effect(schemaClassMissingBrand)\n";
        const spawner = ChildProcessSpawner.make((command) => {
          const inspected = ChildProcess.isStandardCommand(command)
            ? inspectChildCommand(command)
            : { command: "", args: [] };
          const joined = [inspected.command, ...inspected.args].join(" ");
          if (joined.includes("sugg-cmd")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 2,
                stdout: suggestionLine,
              }),
            );
          }
          if (joined.includes("typecheck") || joined.includes("tsc")) {
            return Effect.succeed(
              makeStaticHandle({
                exitCode: 2,
                stdout: suggestionLine,
              }),
            );
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "[]" }));
        });

        const [diffResult, scopedResult] = yield* Effect.gen(function* () {
          const service = yield* ReviewVerificationService.ReviewVerificationService;
          const diff = yield* service.verifyDiff({
            runId: TrimmedNonEmptyString.make("run-sugg-preview"),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            paths: [TrimmedNonEmptyString.make("src/a.ts")],
            verifyCmd: TrimmedNonEmptyString.make("echo sugg-cmd"),
          });
          const scoped = yield* service.verify({
            mode: ScopedVerifyMode.make("typecheck"),
            cwd: TrimmedNonEmptyString.make(workspaceRoot),
            files: [TrimmedNonEmptyString.make("src/a.ts")],
          });
          return [diff, scoped] as const;
        }).pipe(Effect.provide(makeTestLayer({ workspaceRoot, baseDir, spawner })));

        const verifyCmdCheck = diffResult.checks.find((check) => check.source === "verify_cmd")!;
        assert.isUndefined(verifyCmdCheck.logTail);
        const verifyCmdDiag = diffResult.diagnostics.find((diag) => diag.source === "verify_cmd")!;
        assert.notInclude(verifyCmdDiag.message, "TS377141");
        assert.notInclude(verifyCmdDiag.message, "Add a brand");

        assert.strictEqual(scopedResult.passed, false);
        assert.isTrue(
          scopedResult.failures.every(
            (failure) =>
              !failure.message.includes("TS377141") && !failure.message.includes("Add a brand"),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifyDiff reduces typecheck directories only for safely scoped test/docs-only changes while keeping reverse dependents for source, mixed, and full runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tc-floor-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-tc-floor-base-" });
        const appSrc = path.join(workspaceRoot, "apps", "app", "src");
        const depSrc = path.join(workspaceRoot, "apps", "dep", "src");
        yield* fs.makeDirectory(appSrc, { recursive: true });
        yield* fs.makeDirectory(depSrc, { recursive: true });
        yield* fs.writeFileString(
          path.join(workspaceRoot, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n",
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "app", "package.json"),
          encodeJson({ name: "@acme/app", scripts: { typecheck: "tsc --noEmit" } }),
        );
        yield* fs.writeFileString(
          path.join(workspaceRoot, "apps", "dep", "package.json"),
          encodeJson({
            name: "@acme/dep",
            scripts: { typecheck: "tsc --noEmit" },
            dependencies: { "@acme/app": "workspace:*" },
          }),
        );
        yield* fs.writeFileString(path.join(appSrc, "widget.ts"), "export const w = 1;\n");
        yield* fs.writeFileString(path.join(appSrc, "widget.test.ts"), "export {};\n");
        yield* fs.writeFileString(path.join(workspaceRoot, "apps", "app", "README.md"), "# App\n");

        const typecheckCwds: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            const inspected = inspectChildCommand(command);
            const joined = [inspected.command, ...inspected.args].join(" ");
            if (joined.includes("run typecheck")) {
              const rel = (inspected.cwd ?? "")
                .replaceAll("\\", "/")
                .split("/")
                .slice(-2)
                .join("/");
              typecheckCwds.push(rel);
            }
            if (joined.includes("lint --format json")) {
              return Effect.succeed(
                makeStaticHandle({ exitCode: 0, stdout: encodeJson({ diagnostics: [] }) }),
              );
            }
          }
          return Effect.succeed(makeStaticHandle({ exitCode: 0, stdout: "" }));
        });

        const layer = makeTestLayer({
          workspaceRoot,
          baseDir,
          spawner,
          changedFiles: ["apps/app/src/widget.test.ts"],
        });

        const runTypecheckCwds = (
          runId: string,
          input: { paths?: ReadonlyArray<string>; scopedOnly?: boolean },
        ) =>
          Effect.gen(function* () {
            typecheckCwds.length = 0;
            const service = yield* ReviewVerificationService.ReviewVerificationService;
            yield* service.verifyDiff({
              runId: TrimmedNonEmptyString.make(runId),
              cwd: TrimmedNonEmptyString.make(workspaceRoot),
              ...(input.paths !== undefined
                ? { paths: input.paths.map((file) => TrimmedNonEmptyString.make(file)) }
                : {}),
              ...(input.scopedOnly !== undefined ? { scopedOnly: input.scopedOnly } : {}),
            });
            return [...typecheckCwds].sort();
          }).pipe(Effect.provide(layer));

        // Scoped test-only skips reverse dependent apps/dep.
        assert.deepStrictEqual(
          yield* runTypecheckCwds("run-tc-test", { paths: ["apps/app/src/widget.test.ts"] }),
          ["apps/app"],
        );
        // Scoped docs-only skips typecheck entirely.
        assert.deepStrictEqual(
          yield* runTypecheckCwds("run-tc-docs", { paths: ["apps/app/README.md"] }),
          [],
        );
        // Source, mixed, and full runs retain reverse dependent apps/dep.
        assert.deepStrictEqual(
          yield* runTypecheckCwds("run-tc-source", { paths: ["apps/app/src/widget.ts"] }),
          ["apps/app", "apps/dep"],
        );
        assert.deepStrictEqual(
          yield* runTypecheckCwds("run-tc-mixed", {
            paths: ["apps/app/src/widget.ts", "apps/app/src/widget.test.ts"],
          }),
          ["apps/app", "apps/dep"],
        );
        assert.deepStrictEqual(yield* runTypecheckCwds("run-tc-full", { scopedOnly: false }), [
          "apps/app",
          "apps/dep",
        ]);
      }).pipe(
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provideService(SpawnExecutableResolution, () => undefined),
        Effect.provide(NodeServices.layer),
      ),
  );

  it("separates nonempty candidate streams for typecheck and verify_cmd without altering lint parsing or raw buffers", () => {
    const encoder = new TextEncoder();
    const guestRoot = "C:\\guest\\repo";
    const suggestionText = "src/a.ts(1,1): suggestion TS377141: Add a brand.";
    const errorText = "src/b.ts(2,1): error TS2322: bad type\n";
    const stdoutBytes = encoder.encode(suggestionText);
    const stderrBytes = encoder.encode(errorText);
    const stdoutCopy = new Uint8Array(stdoutBytes);
    const stderrCopy = new Uint8Array(stderrBytes);

    const tc = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "typecheck",
      stdout: stdoutBytes,
      stderr: stderrBytes,
      guestRoot,
    });
    assert.strictEqual(tc.parsed?.errorCount, 1);
    assert.deepStrictEqual(
      tc.parsed?.diagnostics.map((diag) => [
        diag.file,
        diag.line,
        diag.column,
        diag.code,
        diag.message,
      ]),
      [["src/b.ts", 2, 1, "TS2322", "bad type"]],
    );
    assert.strictEqual(tc.logTail, errorText);
    assert.notInclude(tc.logTail, "TS377141");
    assert.deepStrictEqual(stdoutBytes, stdoutCopy);
    assert.deepStrictEqual(stderrBytes, stderrCopy);

    const filelessError = "error TS2322: missing config\n";
    const tcFileless = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "typecheck",
      stdout: stdoutBytes,
      stderr: encoder.encode(filelessError),
      guestRoot,
    });
    assert.strictEqual(tcFileless.parsed?.errorCount, 1);
    assert.deepStrictEqual(
      tcFileless.parsed?.diagnostics.map((diag) => [diag.file, diag.code, diag.message]),
      [["", "TS2322", "missing config"]],
    );
    assert.strictEqual(tcFileless.logTail, filelessError);
    assert.notInclude(tcFileless.logTail, "TS377141");

    const utf16Suggestion = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(`\u001b[90m${suggestionText}\u001b[0m`, "utf16le"),
    ]);
    const tcUtf16 = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "typecheck",
      stdout: utf16Suggestion,
      stderr: stderrBytes,
      guestRoot,
    });
    assert.strictEqual(tcUtf16.parsed?.errorCount, 1);
    assert.strictEqual(tcUtf16.parsed?.diagnostics[0]?.code, "TS2322");
    assert.strictEqual(tcUtf16.logTail, errorText);

    const tcReverse = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "typecheck",
      stdout: encoder.encode("src/b.ts(2,1): error TS2322: bad type"),
      stderr: encoder.encode(suggestionText),
      guestRoot,
    });
    assert.strictEqual(tcReverse.parsed?.errorCount, 1);
    assert.strictEqual(tcReverse.parsed?.diagnostics[0]?.message, "bad type");
    assert.strictEqual(tcReverse.logTail, "src/b.ts(2,1): error TS2322: bad type");

    const tcTerminated = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "typecheck",
      stdout: encoder.encode("src/a.ts(1,1): error TS2322: first\r\n"),
      stderr: encoder.encode("src/b.ts(2,1): error TS2345: second\n"),
      guestRoot,
    });
    assert.strictEqual(tcTerminated.parsed?.errorCount, 2);
    assert.strictEqual(
      tcTerminated.logTail,
      "src/a.ts(1,1): error TS2322: first\r\nsrc/b.ts(2,1): error TS2345: second\n",
    );

    const tcOnlyStderr = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "typecheck",
      stdout: new Uint8Array(),
      stderr: stderrBytes,
      guestRoot,
    });
    assert.strictEqual(tcOnlyStderr.logTail, errorText);

    const tcOnlyStdout = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "typecheck",
      stdout: encoder.encode("src/a.ts(1,1): error TS2322: first\n"),
      stderr: new Uint8Array(),
      guestRoot,
    });
    assert.strictEqual(tcOnlyStdout.logTail, "src/a.ts(1,1): error TS2322: first\n");

    const verifyCmd = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "verify_cmd",
      stdout: encoder.encode(`${suggestionText} ${"x".repeat(5_000)}`),
      stderr: stderrBytes,
      guestRoot,
    });
    assert.isUndefined(verifyCmd.parsed);
    assert.strictEqual(verifyCmd.logTail, errorText);
    assert.notInclude(verifyCmd.logTail, "TS377141");

    const lint = ReviewVerificationService.parseAndPreviewCandidateStageOutput({
      stageId: "lint",
      stdout: encoder.encode(
        encodeJson({
          diagnostics: [{ filename: "src/b.ts", severity: "error", message: "lint issue" }],
        }),
      ),
      stderr: new Uint8Array(),
      guestRoot,
    });
    assert.strictEqual(lint.parsed?.errorCount, 1);
    assert.strictEqual(lint.parsed?.diagnostics[0]?.message, "lint issue");
  });
});
