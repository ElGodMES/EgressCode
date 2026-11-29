import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CompletionReceiptSummary,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ReviewVerificationError,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type CandidateSelector,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@egresscode/contracts";
import * as IdAllocator from "@egresscode/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { candidateReviewerVerdictGuidance } from "../mcp/delegatedTaskModes.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { AuthenticatedDelegation } from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  mutateTeamChecklist,
  readTeamCandidateIndex,
  readTeamChecklist,
  readTeamDelegatedTaskContext,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  settleTeamDelegatedTask,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { candidatePolicyHash, readCandidateAttempts } from "./candidateReceiptStore.ts";
import { CandidateGuestAdapter, type CandidateGuestReport } from "./candidateRunner.ts";
import { CandidateSnapshotStore, digestCandidateProfile } from "./candidateSnapshot.ts";
import * as ReviewVerificationService from "./ReviewVerificationService.ts";

const runtime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const GUEST_ROOT = "C:\\workspace";
const VERIFY_COMMAND = "node check.mjs";
const CARGO_COMMAND = "node cargo-probe.mjs";
const STAGE_OUTPUT_BYTES = 1024 * 1024;
const hex = (character: string) => character.repeat(64);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const snapshotManifest = {
  guestRoot: GUEST_ROOT,
  imageDigest: hex("1"),
  verifierDigest: hex("2"),
  toolchainDigest: hex("3"),
  environmentDigest: hex("4"),
  externalInputs: [],
};

const execStage = (command: string) => ({
  launch: {
    kind: "exec",
    executable: "C:\\Windows\\System32\\cmd.exe",
    argv: ["/d", "/s", "/c", command],
    cwd: GUEST_ROOT,
    env: {
      SYSTEMROOT: "C:\\Windows",
      TEMP: "S:\\scratch",
      TMP: "S:\\scratch",
      CARGO_TARGET_DIR: "S:\\scratch\\target",
      CARGO_NET_OFFLINE: "true",
    },
  },
  timeoutMs: 60_000,
  maxOutputBytes: STAGE_OUTPUT_BYTES,
});

const runnerManifest = encoder.encode(
  JSON.stringify({
    version: 1,
    externalServices: "none",
    imageDigest: hex("1"),
    guestHelperDigest: hex("5"),
    supervisorDigest: hex("6"),
    windowsRoot: "C:\\Windows",
    scratchRoot: "S:\\scratch",
    stages: {
      verify_cmd: execStage(VERIFY_COMMAND),
      cargo: execStage(CARGO_COMMAND),
      probe_manifest: {
        launch: { kind: "read", path: `${GUEST_ROOT}\\Cargo.toml` },
        timeoutMs: 60_000,
        maxOutputBytes: STAGE_OUTPUT_BYTES,
      },
    },
  }),
);

const CHECK_SCRIPT = [
  'import { existsSync, readFileSync } from "node:fs";',
  'process.stdout.write(`manifest:${readFileSync("Cargo.toml", "utf8")}`);',
  'if (existsSync("live-only.ts")) { process.stderr.write("error: live file leaked\\n"); process.exit(2); }',
  'if (existsSync("fail.flag")) { process.stderr.write("error: forced candidate failure\\n"); process.exit(1); }',
  "",
].join("\n");

const CARGO_SCRIPT = [
  'import { readFileSync } from "node:fs";',
  'process.stdout.write(`toml:${readFileSync("Cargo.toml", "utf8")}lock:${readFileSync("Cargo.lock", "utf8")}`);',
  "",
].join("\n");

const ScopeReport = Schema.fromJsonString(
  Schema.Struct({
    inventory: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        change: Schema.String,
        previousPath: Schema.optional(Schema.String),
      }),
    ),
    findings: Schema.Array(Schema.Struct({ file: Schema.String, rule: Schema.String })),
  }),
);
const decodeScopeReport = Schema.decodeUnknownSync(ScopeReport);
const Provenance = Schema.fromJsonString(
  Schema.Struct({
    exitCode: Schema.Number,
    vmId: Schema.String,
    launch: Schema.Struct({ argv: Schema.Array(Schema.String), cwd: Schema.String }),
    rootMapping: Schema.Struct({ hostRoot: Schema.String, guestRoot: Schema.String }),
    stdoutDigest: Schema.String,
  }),
);
const decodeProvenance = Schema.decodeUnknownSync(Provenance);
const decodeCompletionReceiptSummary = Schema.decodeUnknownSync(CompletionReceiptSummary);
const isReviewVerificationError = Schema.is(ReviewVerificationError);

const fixtureFailure = (detail: string, cause?: unknown) =>
  new ReviewVerificationError({
    operation: "candidateVerificationFixture",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const fixture = Effect.fn("CandidateVerificationTest.fixture")(function* (options?: {
  readonly files?: ReadonlyArray<string>;
  readonly teamThreadId?: string;
  readonly baseFiles?: Readonly<Record<string, string>>;
  readonly maxEvidenceBytes?: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ec-candidate-verify-" });
  const checkout = path.join(directory, "checkout");
  yield* fs.makeDirectory(checkout);
  const root = yield* fs.realPath(checkout);
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-candidate-state-" });

  const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(Array.from(chunks))));
  const git = Effect.fn("CandidateVerificationTest.git")(function* (...args: string[]) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make("git", args, { cwd: root }));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collect(child.stdout), collect(child.stderr), child.exitCode],
          { concurrency: 3 },
        );
        if (exitCode !== 0) return yield* fixtureFailure(decoder.decode(stderr));
        return decoder.decode(stdout).trim();
      }),
    );
  });
  const write = Effect.fn("CandidateVerificationTest.write")(function* (
    file: string,
    content: string,
  ) {
    const destination = path.join(root, file);
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
    yield* fs.writeFileString(destination, content);
  });
  const commit = Effect.fn("CandidateVerificationTest.commit")(function* (message: string) {
    yield* git("add", "-A");
    yield* git(
      "-c",
      "user.name=Candidate",
      "-c",
      "user.email=candidate@example.test",
      "commit",
      "-qm",
      message,
    );
    return yield* git("rev-parse", "HEAD");
  });
  const liveState = () =>
    git("status", "--porcelain=v1", "--untracked-files=all").pipe(
      Effect.zip(git("rev-parse", "HEAD")),
    );

  yield* git("init", "-q", "-b", "main", "--object-format=sha1");
  yield* git("config", "core.autocrlf", "false");
  yield* write("check.mjs", CHECK_SCRIPT);
  yield* write("cargo-probe.mjs", CARGO_SCRIPT);
  yield* write("Cargo.toml", 'name = "base"\n');
  yield* write("Cargo.lock", "base lock\n");
  yield* write("src/lib.rs", "pub fn base() {}\n");
  yield* write("src/a.ts", "export const a = 1;\n");
  yield* write("src/b.ts", "export const b = 1;\n");
  yield* write("scripts/run.ps1", "Write-Output base\n");
  for (const [file, content] of Object.entries(options?.baseFiles ?? {}))
    yield* write(file, content);
  const baseCommit = yield* commit("base");

  const teamThreadId = ThreadId.make(options?.teamThreadId ?? "candidate-verify-owner");
  const openScope = () =>
    teamScratchpadScope(teamThreadId).pipe(
      Effect.provide(ServerConfig.ServerConfig.layerTest(root, stateDir)),
    );
  const scope = yield* openScope();
  const addItem = Effect.fn("CandidateVerificationTest.addItem")(function* (
    files: ReadonlyArray<string>,
  ) {
    const checklist = yield* mutateTeamChecklist(scope, {
      action: "add",
      items: [
        {
          text: `Candidate item for ${files.join(", ")}`,
          root,
          baseSha: baseCommit,
          verifyCmd: VERIFY_COMMAND,
          files: [...files],
        },
      ],
      authorizedCandidateRoots: new Map([[root, root]]),
    });
    return TrimmedNonEmptyString.make(checklist.items.at(-1)!.id);
  });
  const itemId = yield* addItem(options?.files ?? ["src/a.ts", "src/b.ts"]);

  const bindingFor = Effect.fn("CandidateVerificationTest.bindingFor")(function* (
    callerThreadId: ThreadId,
    authority: "select-and-replay" | "replay",
    checklistItemId = itemId,
  ) {
    const checklist = yield* readTeamChecklist(scope, {
      strict: true,
      candidateItemId: checklistItemId,
    });
    const item = checklist.items.find(({ id }) => id === checklistItemId)!;
    const source = checklist.candidateSource!;
    return {
      teamScope: scope,
      checklistItemId,
      callerThreadId,
      authority,
      root: source.root,
      sourceDirectoryId: source.directoryId,
      baseCommit,
      command: VERIFY_COMMAND,
      policyHash: candidatePolicyHash({
        teamThreadId,
        checklistItemId,
        configuredRoot: item.root!,
        root: source.root,
        sourceDirectoryId: source.directoryId,
        baseCommit,
        command: VERIFY_COMMAND,
        text: item.text,
        acceptanceCriteria: item.acceptanceCriteria,
        files: item.files,
      }),
    } satisfies ReviewVerificationService.CandidateBinding;
  });

  const store = ReviewVerificationService.teamCandidateSnapshotStore(scope, fs, path);
  const readBlob = (digest: string) =>
    collect(store.get(digest)).pipe(Effect.provideService(CandidateSnapshotStore, store));
  const calls: Array<string> = [];
  const guestDirectories: Array<string> = [];
  let vmCount = 0;
  const executeGuest = Effect.fn("CandidateVerificationTest.executeGuest")(function* (
    request: Parameters<CandidateGuestAdapter["Service"]["execute"]>[0],
  ) {
    calls.push(request.stageId);
    const { stage, ...identity } = request;
    const media = yield* ReviewVerificationService.readCandidateMediaFiles(
      request.media.find(({ kind }) => kind === "candidate")!.digest,
    ).pipe(Effect.provideService(CandidateSnapshotStore, store));
    const observed = {
      ...identity,
      launch: stage.launch,
      hypervisor: "hyper-v" as const,
      vmId: `00000000-0000-4000-8000-${(++vmCount).toString(16).padStart(12, "0")}`,
      osDisk: "fresh-differencing" as const,
      scratchDisk: "fresh-private" as const,
      mediaAccess: "read-only" as const,
      mediaBacking: "hyper-v-virtual-dvd" as const,
      networkAdapters: 0 as const,
      hostShares: 0 as const,
      cleanup: "destroyed" as const,
      output: "complete" as const,
    };
    const launch = stage.launch;
    if (launch.kind === "read") {
      const file = media.files.find(({ guestPath }) => guestPath === launch.path);
      if (file === undefined) return yield* fixtureFailure("Read path is not sealed.");
      return {
        ...observed,
        guestToken: "local-system",
        writableScope: "not-enforced",
        ambientCredentials: "not-evaluated",
        exitCode: 0,
        stdout: yield* readBlob(file.digest),
        stderr: new Uint8Array(),
      } satisfies CandidateGuestReport;
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const guest = yield* fs.makeTempDirectoryScoped({ prefix: "ec-candidate-guest-" });
        guestDirectories.push(guest);
        for (const file of media.files) {
          const relative = file.guestPath.slice(GUEST_ROOT.length + 1).replaceAll("\\", "/");
          const destination = path.join(guest, relative);
          yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
          yield* fs.writeFile(destination, yield* readBlob(file.digest));
        }
        const [command, ...args] = launch.argv[3]!.split(" ");
        const child = yield* spawner.spawn(ChildProcess.make(command!, args, { cwd: guest }));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collect(child.stdout), collect(child.stderr), child.exitCode],
          { concurrency: 3 },
        );
        return {
          ...observed,
          guestToken: "restricted",
          writableScope: "scratch-only",
          ambientCredentials: "absent",
          exitCode,
          stdout,
          stderr,
        } satisfies CandidateGuestReport;
      }),
    );
  });
  const adapter = CandidateGuestAdapter.of({
    execute: (request) =>
      executeGuest(request).pipe(
        Effect.mapError((cause) =>
          isReviewVerificationError(cause) ? cause : fixtureFailure("Fake guest failed.", cause),
        ),
      ),
    abort: () => Effect.void,
  });

  const profileDigest = yield* digestCandidateProfile(snapshotManifest);
  const profile: ReviewVerificationService.CandidateExecutionProfile = {
    snapshot: {
      manifest: snapshotManifest,
      readExternalBlob: (digest) => Stream.fail(fixtureFailure(`No external input ${digest}.`)),
    },
    runnerManifest,
    ...(options?.maxEvidenceBytes === undefined
      ? {}
      : { maxEvidenceBytes: options.maxEvidenceBytes }),
    baseGuestRoot: "C:\\base",
    dependencyGuestRoot: "C:\\deps",
    verifier: { kind: "verifier", digest: hex("2"), sizeBytes: 1, guestRoot: "C:\\verifier" },
    toolchain: { kind: "toolchain", digest: hex("3"), sizeBytes: 1, guestRoot: "C:\\toolchain" },
  };
  const identify = Effect.fn("CandidateVerificationTest.identify")(function* (target: string) {
    const canonical = yield* fs.realPath(target);
    const info = yield* fs.lstat(canonical);
    return { path: canonical, directoryId: `${info.dev}:${Option.getOrThrow(info.ino)}` };
  });
  const host = ReviewVerificationService.CandidateExecutionHost.of({
    resolveProfile: (_binding, digest) =>
      Effect.succeed(digest === profileDigest ? profile : undefined),
    resolveSelection: (_binding, selected) =>
      Effect.gen(function* () {
        return {
          gitDirectory: yield* identify(yield* git("rev-parse", "--absolute-git-dir")),
          commonDirectory: yield* identify(
            yield* git("rev-parse", "--path-format=absolute", "--git-common-dir"),
          ),
          candidateProvenance: { authorizedTip: selected, ancestry: [selected] },
        };
      }).pipe(Effect.mapError((cause) => fixtureFailure("Registrar lookup failed.", cause))),
  });
  const backend = yield* ReviewVerificationService.makeCandidateVerificationBackend;
  const verifyRaw = (
    binding: ReviewVerificationService.CandidateBinding,
    candidate: CandidateSelector,
    runId: string,
  ) =>
    ReviewVerificationService.verifyCandidateDiff(
      {
        runId: TrimmedNonEmptyString.make(runId),
        cwd: TrimmedNonEmptyString.make(binding.root),
        threadId: binding.callerThreadId,
        checklistItemId: binding.checklistItemId,
        candidate,
      },
      binding,
      backend,
    );
  const verify = (
    binding: ReviewVerificationService.CandidateBinding,
    candidate: CandidateSelector,
    runId: string,
  ) =>
    verifyRaw(binding, candidate, runId).pipe(
      Effect.provideService(ReviewVerificationService.CandidateExecutionHost, host),
      Effect.provideService(CandidateGuestAdapter, adapter),
    );
  const readEvidence = Effect.fn("CandidateVerificationTest.readEvidence")(function* (
    binding: ReviewVerificationService.CandidateBinding,
    receiptId: string,
    artifactDigest: string,
  ) {
    const pages: Array<Buffer> = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page: Effect.Success<
        ReturnType<typeof ReviewVerificationService.readCandidateEvidence>
      > = yield* ReviewVerificationService.readCandidateEvidence(
        { checklistItemId: binding.checklistItemId, receiptId, artifactDigest, offset },
        binding,
        backend,
      );
      pages.push(Buffer.from(page.bytesBase64, "base64"));
      offset = page.nextOffset;
    }
    return decoder.decode(Buffer.concat(pages));
  });
  const assignReviewer = Effect.fn("CandidateVerificationTest.assignReviewer")(function* (
    label: string,
    checklistItemId = itemId,
  ) {
    const taskId = NodeId.make(label);
    const callerThreadId = ThreadId.make(label);
    yield* recordTeamDelegatedTaskContext(scope, {
      taskId,
      childThreadId: callerThreadId,
      checklistItemId,
      registrationState: "bound",
      ownerRole: "reviewer",
      baseSha: baseCommit,
    });
    return { taskId, callerThreadId, binding: yield* bindingFor(callerThreadId, "replay") };
  });
  const owner = yield* bindingFor(teamThreadId, "select-and-replay");
  return {
    fs,
    path,
    root,
    stateDir,
    directory,
    scope,
    openScope,
    teamThreadId,
    itemId,
    baseCommit,
    git,
    write,
    commit,
    liveState,
    addItem,
    bindingFor,
    owner,
    profileDigest,
    calls,
    guestDirectories,
    verify,
    verifyRaw,
    readEvidence,
    assignReviewer,
    host,
    adapter,
    select: (commitId: string, runId: string, binding = owner) =>
      verify(binding, { commit: commitId, profileDigest }, runId),
  };
});

const settle = (
  scope: Effect.Success<ReturnType<typeof fixture>>["scope"],
  taskId: NodeId,
  verbatimSummary: string | null | undefined,
  receiptFinalized: boolean | "not_applicable",
) =>
  settleTeamDelegatedTask(scope, {
    taskId,
    terminalRunId: RunId.make(taskId),
    terminalStatus: "completed",
    verbatimSummary,
    receiptFinalized,
  });

const candidateCommit = Effect.fn("CandidateVerificationTest.candidateCommit")(function* (
  f: Effect.Success<ReturnType<typeof fixture>>,
  extra: ReadonlyArray<readonly [string, string]> = [],
) {
  yield* f.write("src/a.ts", "export const a = 2;\n");
  yield* f.write("src/b.ts", "export const b = 2;\n");
  for (const [file, content] of extra) yield* f.write(file, content);
  return yield* f.commit("candidate");
});

describe("sealed unified diff", () => {
  const marker = "// oxlint-disable-next-line example";
  const large = ("// " + "x".repeat(1020) + "\n").repeat(4097);

  it.live("reports the new location of a relocated suppression", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const middle = Array.from({ length: 20 }, (_, index) => `  work(${index});`).join("\n");
        const first = "function first() {\n";
        const last = "\n}\nfunction second() {\n";
        const f = yield* fixture({
          baseFiles: { "src/a.ts": first + marker + "\n" + middle + last + "}\n" },
        });
        yield* f.write("src/a.ts", first + middle + last + marker + "\n}\n");
        const result = yield* f.select(yield* f.commit("relocated"), "relocated");
        const manifest = (yield* readCandidateAttempts(f.scope, f.itemId)).attempts[0]!.manifest;
        expect(manifest.checkStatuses.diff_scope).toBe("failed");
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({ file: "src/a.ts", line: 24, code: "oxlint-disable" }),
        );
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live("retains deletion, mode and rename evidence and checks both renamed paths", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const original =
          marker + "\n" + Array.from({ length: 15 }, (_, i) => `work(${i});\n`).join("");
        const f = yield* fixture({
          files: ["src/b.ts", "src/deleted.ts", "src/old.ts", "scripts/moved.ps1", "added.ts"],
          baseFiles: { "src/deleted.ts": "deleted();\n", "src/old.ts": original },
        });
        yield* f.write("added.ts", "added();\n");
        yield* f.git("rm", "src/deleted.ts");
        yield* f.git("mv", "src/old.ts", "src/moved.ts");
        yield* f.git("mv", "scripts/run.ps1", "scripts/moved.ps1");
        yield* f.write("src/moved.ts", original + marker + "\n");
        yield* f.git("config", "core.filemode", "false");
        yield* f.git("update-index", "--chmod=+x", "src/b.ts");
        const result = yield* f.select(yield* f.commit("renames"), "renames");
        const manifest = (yield* readCandidateAttempts(f.scope, f.itemId)).attempts[0]!.manifest;
        expect(manifest.checkStatuses.diff_scope).toBe("failed");
        const artifacts = manifest.checks.diff_scope!;
        const evidence = (digest: string) =>
          f.readEvidence(f.owner, result.candidateReceipt!.id, digest);
        const report = decodeScopeReport(yield* evidence(artifacts.report!));
        expect(report.inventory).toEqual(
          expect.arrayContaining([
            { path: "src/deleted.ts", change: "deleted" },
            { path: "src/b.ts", change: "mode" },
            { path: "src/moved.ts", previousPath: "src/old.ts", change: "renamed" },
            { path: "scripts/moved.ps1", previousPath: "scripts/run.ps1", change: "renamed" },
          ]),
        );
        expect(report.findings).toEqual(
          expect.arrayContaining([
            { file: "scripts/run.ps1", rule: "out_of_scope_file" },
            { file: "src/moved.ts", rule: "out_of_scope_file" },
          ]),
        );
        expect(result.diagnostics.filter(({ code }) => code === "oxlint-disable")).toEqual([
          expect.objectContaining({ file: "src/moved.ts", line: 17 }),
        ]);
        const patch = yield* evidence(artifacts.patch!);
        expect(patch).toContain("new file mode 100644");
        expect(patch).toContain("--- /dev/null\n+++ b/added.ts\n@@ -0,0 +1 @@\n+added();");
        expect(patch).toContain("deleted file mode 100644");
        expect(patch).toContain("--- a/src/deleted.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-deleted();");
        expect(patch).toContain("old mode 100644\nnew mode 100755");
        expect(patch).toContain("rename from scripts/run.ps1\nrename to scripts/moved.ps1");
        expect(patch).toContain("--- a/src/old.ts\n+++ b/src/moved.ts\n@@ ");
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live.each([false, true])("scans the end of large sealed text (addition %s)", (added) =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture({
          files: ["large.ts"],
          baseFiles: added ? {} : { "large.ts": large },
        });
        yield* f.write("large.ts", large + (added ? marker : "clean();") + "\n");
        const result = yield* f.select(yield* f.commit("large"), "large");
        if (added) {
          expect(result.diagnostics).toContainEqual(
            expect.objectContaining({ file: "large.ts", line: 4098, code: "oxlint-disable" }),
          );
        } else {
          expect(result.status).toBe("passed");
        }
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live("fails closed when the patch exceeds the evidence cap", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture({ files: ["large.ts"], maxEvidenceBytes: 48_000 });
        yield* f.write("large.ts", "x\n".repeat(20_000));
        const result = yield* f.select(yield* f.commit("cap"), "cap");
        const manifest = (yield* readCandidateAttempts(f.scope, f.itemId)).attempts[0]!.manifest;
        expect(result.status).toBe("failed");
        expect(manifest.checkStatuses.diff_scope).toBe("failed");
      }),
    ).pipe(Effect.provide(runtime)),
  );
});

describe("immutable candidate verification", () => {
  it.live(
    "fails a genuine third file in the candidate commit even when the live tree is clean",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture();
          const selected = yield* candidateCommit(f, [["elsewhere/third.ts", "export {};\n"]]);
          const before = yield* f.liveState();
          expect(before[0]).toBe("");
          const result = yield* f.select(selected, "scope-third-file");
          expect(yield* f.liveState()).toEqual(before);
          expect(result.status).toBe("failed");
          expect(result.diagnostics).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ source: "lint", file: "elsewhere/third.ts" }),
            ]),
          );
          expect(result.checks).toEqual(
            expect.arrayContaining([expect.objectContaining({ source: "lint", status: "failed" })]),
          );
          const attempts = yield* readCandidateAttempts(f.scope, f.itemId);
          const manifest = attempts.attempts[0]!.manifest;
          expect(manifest.checkStatuses).toMatchObject({
            diff_scope: "failed",
            verify_cmd: "passed",
            cargo: "skipped",
            probe_manifest: "passed",
          });
          const report = decodeScopeReport(
            yield* f.readEvidence(
              f.owner,
              result.candidateReceipt!.id,
              manifest.checks.diff_scope!.report!,
            ),
          );
          expect(report.inventory.map(({ path }) => path)).toEqual([
            "elsewhere/third.ts",
            "src/a.ts",
            "src/b.ts",
          ]);
          expect(report.findings).toEqual([
            { file: "elsewhere/third.ts", rule: "out_of_scope_file" },
          ]);
          expect(attempts.selectedReceiptId).toBe(result.candidateReceipt!.id);
        }),
      ).pipe(Effect.provide(runtime)),
  );

  it.live("excludes a dirty unrelated live neighbor and runs only sealed candidate inputs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const selected = yield* candidateCommit(f);
        yield* f.write("live-only.ts", "// TODO leaked from the live tree\n");
        yield* f.write("Cargo.toml", 'name = "live"\n');
        const before = yield* f.liveState();
        const result = yield* f.select(selected, "dirty-neighbor");
        expect(yield* f.liveState()).toEqual(before);
        expect(result.status).toBe("passed");
        const manifest = (yield* readCandidateAttempts(f.scope, f.itemId)).attempts[0]!.manifest;
        const stdout = yield* f.readEvidence(
          f.owner,
          result.candidateReceipt!.id,
          manifest.checks.verify_cmd!.stdout!,
        );
        expect(stdout).toBe('manifest:name = "base"\n');
        const report = decodeScopeReport(
          yield* f.readEvidence(
            f.owner,
            result.candidateReceipt!.id,
            manifest.checks.diff_scope!.report!,
          ),
        );
        expect(report.inventory.map(({ path }) => path)).toEqual(["src/a.ts", "src/b.ts"]);
        expect(f.guestDirectories.length).toBeGreaterThan(0);
        for (const directory of f.guestDirectories) {
          expect(yield* f.fs.exists(directory)).toBe(false);
        }
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live(
    "records both sides of a moved historical wrapper and denies a replaced source directory",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture({ files: ["src/a.ts", "src/b.ts", "scripts/moved.ps1"] });
          yield* f.git("mv", "scripts/run.ps1", "scripts/moved.ps1");
          const selected = yield* candidateCommit(f, [
            ["scripts/moved.ps1", "Write-Output moved\n"],
          ]);
          const result = yield* f.select(selected, "moved-wrapper");
          expect(result.status).toBe("failed");
          const manifest = (yield* readCandidateAttempts(f.scope, f.itemId)).attempts[0]!.manifest;
          const report = decodeScopeReport(
            yield* f.readEvidence(
              f.owner,
              result.candidateReceipt!.id,
              manifest.checks.diff_scope!.report!,
            ),
          );
          expect(report.inventory).toEqual(
            expect.arrayContaining([
              { path: "scripts/run.ps1", change: "deleted" },
              { path: "scripts/moved.ps1", change: "added" },
            ]),
          );
          expect(report.findings).toEqual([{ file: "scripts/run.ps1", rule: "out_of_scope_file" }]);

          const callsBefore = f.calls.length;
          yield* f.fs.rename(f.root, f.path.join(f.directory, "previous"));
          yield* f.fs.makeDirectory(f.root);
          const denied = yield* Effect.flip(f.select(selected, "replaced-source"));
          expect(denied.operation).toBe("CandidateVerification.denied");
          const evidence = yield* Effect.flip(
            f.readEvidence(
              f.owner,
              result.candidateReceipt!.id,
              manifest.checks.verify_cmd!.stdout!,
            ),
          );
          expect(evidence.operation).toBe("CandidateVerification.denied");
          expect(f.calls).toHaveLength(callsBefore);
        }),
      ).pipe(Effect.provide(runtime)),
  );

  it.live("reads altered Cargo inputs from the sealed candidate instead of the live tree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture({
          files: ["src/a.ts", "src/b.ts", "Cargo.toml", "Cargo.lock", "src/lib.rs"],
        });
        const selected = yield* candidateCommit(f, [
          ["Cargo.toml", 'name = "candidate"\n'],
          ["Cargo.lock", "candidate lock\n"],
          ["src/lib.rs", "pub fn candidate() {}\n"],
        ]);
        yield* f.write("Cargo.toml", 'name = "live"\n');
        yield* f.write("Cargo.lock", "live lock\n");
        const result = yield* f.select(selected, "cargo-inputs");
        expect(result.status).toBe("passed");
        const receipt = result.candidateReceipt!;
        const manifest = (yield* readCandidateAttempts(f.scope, f.itemId)).attempts[0]!.manifest;
        expect(manifest.checkStatuses).toMatchObject({ cargo: "passed", probe_manifest: "passed" });
        expect(yield* f.readEvidence(f.owner, receipt.id, manifest.checks.cargo!.stdout!)).toBe(
          'toml:name = "candidate"\nlock:candidate lock\n',
        );
        expect(
          yield* f.readEvidence(f.owner, receipt.id, manifest.checks.probe_manifest!.stdout!),
        ).toBe('name = "candidate"\n');
        const provenance = decodeProvenance(
          yield* f.readEvidence(f.owner, receipt.id, manifest.checks.cargo!.provenance!),
        );
        expect(provenance).toMatchObject({
          exitCode: 0,
          launch: { argv: ["/d", "/s", "/c", CARGO_COMMAND], cwd: GUEST_ROOT },
          rootMapping: { hostRoot: f.root, guestRoot: GUEST_ROOT },
          stdoutDigest: manifest.checks.cargo!.stdout,
        });
        expect(yield* f.fs.readFileString(f.path.join(f.root, "Cargo.toml"))).toBe(
          'name = "live"\n',
        );
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live(
    "persists failed check evidence and trips the breaker without touching the live tree",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture({ files: ["src/a.ts", "src/b.ts", "fail.flag"] });
          const selected = yield* candidateCommit(f, [["fail.flag", "fail\n"]]);
          yield* f.write("src/a.ts", "export const a = 'live edit';\n");
          const before = yield* f.liveState();
          const results = [];
          for (const runId of ["fail-1", "fail-2", "fail-3"]) {
            results.push(yield* f.select(selected, runId));
          }
          expect(results.map(({ status }) => status)).toEqual(["failed", "failed", "failed"]);
          expect(new Set(results.map(({ candidateReceipt }) => candidateReceipt!.id)).size).toBe(3);
          expect(yield* f.liveState()).toEqual(before);
          expect(yield* f.fs.readFileString(f.path.join(f.root, "src/a.ts"))).toBe(
            "export const a = 'live edit';\n",
          );
          const item = (yield* readTeamChecklist(f.scope)).items.find(({ id }) => id === f.itemId)!;
          expect(item).toMatchObject({
            verificationRetryCount: 3,
            consecutiveSameRootErrorCount: 3,
            circuitBreakerTripped: true,
            status: "blocked",
          });
          const last = (yield* readCandidateAttempts(f.scope, f.itemId)).attempts.at(-1)!;
          expect(last.manifest).toMatchObject({
            status: "failed",
            checkStatuses: { verify_cmd: "failed", diff_scope: "passed" },
          });
          expect(last.manifest.rootErrorSignature).toContain("verify_cmd");
          expect(Object.keys(last.manifest.checks.verify_cmd!).toSorted()).toEqual([
            "diagnostics",
            "provenance",
            "stderr",
            "stdout",
          ]);
          const receiptId = last.receipt.id;
          expect(
            yield* f.readEvidence(f.owner, receiptId, last.manifest.checks.verify_cmd!.stderr!),
          ).toBe("error: forced candidate failure\n");
          expect(
            decodeProvenance(
              yield* f.readEvidence(
                f.owner,
                receiptId,
                last.manifest.checks.verify_cmd!.provenance!,
              ),
            ).exitCode,
          ).toBe(1);
          expect(results[2]!.checks).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ source: "verify_cmd", status: "failed", exitCode: 1 }),
            ]),
          );
          for (const directory of f.guestDirectories) {
            expect(yield* f.fs.exists(directory)).toBe(false);
          }
        }),
      ).pipe(Effect.provide(runtime)),
  );

  it.live("fails closed without a configured runner and never runs live verification", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const selected = yield* candidateCommit(f);
        const before = yield* f.liveState();
        const selector = { commit: selected, profileDigest: f.profileDigest };
        const unconfigured = yield* Effect.flip(f.verifyRaw(f.owner, selector, "no-host"));
        const hostOnly = yield* Effect.flip(
          f
            .verifyRaw(f.owner, selector, "no-adapter")
            .pipe(Effect.provideService(ReviewVerificationService.CandidateExecutionHost, f.host)),
        );
        const adapterOnly = yield* Effect.flip(
          f
            .verifyRaw(f.owner, selector, "no-profile")
            .pipe(Effect.provideService(CandidateGuestAdapter, f.adapter)),
        );
        const noBackend = yield* Effect.flip(
          ReviewVerificationService.verifyCandidateDiff(
            {
              runId: TrimmedNonEmptyString.make("no-backend"),
              cwd: TrimmedNonEmptyString.make(f.owner.root),
              threadId: f.owner.callerThreadId,
              checklistItemId: f.itemId,
              candidate: selector,
            },
            f.owner,
          ),
        );
        for (const failure of [unconfigured, hostOnly, adapterOnly, noBackend]) {
          expect(failure.operation).toBe("CandidateVerification.unavailable");
          expect(failure.detail).toContain("Live verification was not run.");
        }
        expect(f.calls).toEqual([]);
        expect(yield* readTeamCandidateIndex(f.scope, f.itemId)).toBeUndefined();
        expect(yield* f.liveState()).toEqual(before);
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live("rejects foreign team, item, policy, and base receipts before replay or evidence", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const selected = yield* candidateCommit(f);
        const own = yield* f.select(selected, "own-selection");
        const ownReceipt = own.candidateReceipt!;
        const artifact = Object.values(ownReceipt.checks.verify_cmd!)[0]!;

        const otherItem = yield* f.addItem(["src/a.ts", "src/b.ts"]);
        const otherBinding = yield* f.bindingFor(f.teamThreadId, "select-and-replay", otherItem);
        const otherSelection = yield* f.select(selected, "other-item-selection", otherBinding);

        const other = yield* fixture({ teamThreadId: "candidate-verify-foreign-team" });
        const foreignCommit = yield* candidateCommit(other);
        const foreign = yield* other.select(foreignCommit, "foreign-selection");

        const callsBefore = f.calls.length;
        const reviewer = yield* f.assignReviewer("foreign-reviewer");
        const denials = [
          yield* Effect.flip(
            f.verify(reviewer.binding, { receiptId: foreign.candidateReceipt!.id }, "foreign-team"),
          ),
          yield* Effect.flip(
            f.verify(
              reviewer.binding,
              { receiptId: otherSelection.candidateReceipt!.id },
              "foreign-item",
            ),
          ),
          yield* Effect.flip(
            f.verify(
              { ...reviewer.binding, policyHash: hex("9") },
              { receiptId: ownReceipt.id },
              "foreign-policy",
            ),
          ),
          yield* Effect.flip(
            f.verify(
              { ...reviewer.binding, baseCommit: "f".repeat(40) },
              { receiptId: ownReceipt.id },
              "foreign-base",
            ),
          ),
          yield* Effect.flip(
            f.readEvidence({ ...reviewer.binding, policyHash: hex("9") }, ownReceipt.id, artifact),
          ),
          yield* Effect.flip(
            f.readEvidence(reviewer.binding, foreign.candidateReceipt!.id, artifact),
          ),
          yield* Effect.flip(
            f.verify(
              reviewer.binding,
              { commit: selected, profileDigest: f.profileDigest },
              "reviewer-select",
            ),
          ),
        ];
        for (const denial of denials) {
          expect(denial.operation).toBe("CandidateVerification.denied");
        }
        expect(f.calls).toHaveLength(callsBefore);
        expect((yield* readCandidateAttempts(f.scope, f.itemId)).attempts).toHaveLength(1);
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live("replays the same sealed input as an independent attempt with a new receipt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const selected = yield* candidateCommit(f);
        const target = (yield* f.select(selected, "target-selection")).candidateReceipt!;
        yield* f.fs.remove(f.path.join(f.root, ".git"), { recursive: true });
        const reviewer = yield* f.assignReviewer("independent-replay");
        const callsBefore = f.calls.length;
        const replay = yield* f.verify(reviewer.binding, { receiptId: target.id }, "replay-run");
        expect(replay.status).toBe("passed");
        const receipt = replay.candidateReceipt!;
        expect(receipt.id).not.toBe(target.id);
        expect(receipt).toMatchObject({
          inputId: target.inputId,
          commit: target.commit,
          tree: target.tree,
          profileDigest: target.profileDigest,
          baseCommit: target.baseCommit,
        });
        expect(f.calls.length).toBeGreaterThan(callsBefore);
        const attempts = yield* readCandidateAttempts(f.scope, f.itemId);
        expect(attempts.selectedReceiptId).toBe(target.id);
        const replayRecord = attempts.attempts.find(
          ({ receipt: entry }) => entry.id === receipt.id,
        )!;
        expect(replayRecord.manifest).toMatchObject({
          targetReceiptId: target.id,
          reviewerTaskId: reviewer.taskId,
          callerThreadId: reviewer.callerThreadId,
        });
        const targetStdout = yield* f.readEvidence(
          reviewer.binding,
          target.id,
          target.checks.verify_cmd!.stdout!,
        );
        expect(
          yield* f.readEvidence(reviewer.binding, receipt.id, receipt.checks.verify_cmd!.stdout!),
        ).toBe(targetStdout);
        const provenance = decodeProvenance(
          yield* f.readEvidence(
            reviewer.binding,
            receipt.id,
            receipt.checks.verify_cmd!.provenance!,
          ),
        );
        const targetProvenance = decodeProvenance(
          yield* f.readEvidence(reviewer.binding, target.id, target.checks.verify_cmd!.provenance!),
        );
        expect(provenance.vmId).not.toBe(targetProvenance.vmId);
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live(
    "binds selection, replay, evidence, and settlement to one policy digest including item text",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture();
          const selected = yield* candidateCommit(f);
          const target = (yield* f.select(selected, "policy-selection")).candidateReceipt!;
          const reviewer = yield* f.assignReviewer("policy-reviewer");
          const replay = (yield* f.verify(
            reviewer.binding,
            { receiptId: target.id },
            "policy-replay",
          )).candidateReceipt!;
          const attempts = yield* readCandidateAttempts(f.scope, f.itemId);
          expect(attempts.attempts.map(({ policyHash }) => policyHash)).toEqual([
            f.owner.policyHash,
            f.owner.policyHash,
          ]);
          expect(reviewer.binding.policyHash).toBe(f.owner.policyHash);

          yield* mutateTeamChecklist(f.scope, {
            action: "update_item",
            id: f.itemId,
            text: "Reworded candidate item",
          });
          const reworded = yield* f.bindingFor(reviewer.callerThreadId, "replay");
          expect(reworded.policyHash).not.toBe(f.owner.policyHash);
          const callsBefore = f.calls.length;
          for (const binding of [reviewer.binding, reworded]) {
            const replayDenied = yield* Effect.flip(
              f.verify(binding, { receiptId: target.id }, `stale-${binding.policyHash}`),
            );
            const evidenceDenied = yield* Effect.flip(
              f.readEvidence(binding, target.id, target.checks.verify_cmd!.stdout!),
            );
            expect([replayDenied.operation, evidenceDenied.operation]).toEqual([
              "CandidateVerification.denied",
              "CandidateVerification.denied",
            ]);
          }
          expect(f.calls).toHaveLength(callsBefore);
          yield* settle(
            f.scope,
            reviewer.taskId,
            `PASS\nCandidate receipt: ${target.id}`,
            "not_applicable",
          );
          const item = (yield* readTeamChecklist(f.scope)).items.find(({ id }) => id === f.itemId)!;
          expect(item.status).not.toBe("completed");
          expect(replay.id).not.toBe(target.id);
        }),
      ).pipe(Effect.provide(runtime)),
  );
});

describe("candidate delegated-result settlement", () => {
  const prepared = Effect.fn("CandidateVerificationTest.prepared")(function* (label: string) {
    const f = yield* fixture();
    const selected = yield* candidateCommit(f);
    const target = (yield* f.select(selected, `${label}-selection`)).candidateReceipt!;
    const reviewer = yield* f.assignReviewer(`${label}-reviewer`);
    const replay = (yield* f.verify(reviewer.binding, { receiptId: target.id }, `${label}-replay`))
      .candidateReceipt!;
    return { f, selected, target, reviewer, replay };
  });
  const itemStatus = (f: Effect.Success<ReturnType<typeof fixture>>) =>
    readTeamChecklist(f.scope).pipe(
      Effect.map(({ items }) => items.find(({ id }) => id === f.itemId)?.status),
    );

  it.live("completes on the exact verdict naming target A with independent replay B", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { f, target, reviewer, replay } = yield* prepared("settle-pass");
        yield* settle(
          f.scope,
          reviewer.taskId,
          `PASS\nCandidate receipt: ${target.id}\n`,
          "not_applicable",
        );
        expect(yield* itemStatus(f)).toBe("completed");
        const attempts = yield* readCandidateAttempts(f.scope, f.itemId);
        expect(attempts.reviewOutcomes).toMatchObject([
          { outcome: "pass", targetReceiptId: target.id, replayReceiptId: replay.id },
        ]);
        const evidence = (yield* readTeamChecklist(f.scope)).items.find(
          ({ id }) => id === f.itemId,
        )!.verificationEvidence!;
        expect(evidence).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: "independent_review", candidateReceiptId: replay.id }),
          ]),
        );
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live("defers a PASS until the completion receipt is finalized", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { f, target, reviewer, replay } = yield* prepared("settle-deferred");
        const report = `PASS\nCandidate receipt: ${target.id}`;
        yield* settle(f.scope, reviewer.taskId, report, false);
        expect(yield* itemStatus(f)).not.toBe("completed");
        expect((yield* readCandidateAttempts(f.scope, f.itemId)).reviewOutcomes).toEqual([]);
        yield* recordTeamCompletionReceipt(
          f.scope,
          decodeCompletionReceiptSummary({
            id: `rcpt_${reviewer.taskId}`,
            taskId: reviewer.taskId,
            childThreadId: reviewer.callerThreadId,
            checklistItemId: f.itemId,
            ownerRole: "reviewer",
            baseSha: f.baseCommit,
            headSha: null,
            root: f.owner.root,
            files: [],
            additions: 0,
            deletions: 0,
            status: "passed",
            checks: [{ source: "verify_cmd", exitCode: 0, errorCount: 0, warningCount: 0 }],
            completedAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        yield* settle(f.scope, reviewer.taskId, report, true);
        expect(yield* itemStatus(f)).toBe("completed");
        expect((yield* readCandidateAttempts(f.scope, f.itemId)).reviewOutcomes).toMatchObject([
          { outcome: "pass", targetReceiptId: target.id, replayReceiptId: replay.id },
        ]);
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live.each([
    { label: "verdict-only", report: () => "PASS" },
    {
      label: "replay-receipt",
      report: (_target: string, replay: string) => `PASS\nCandidate receipt: ${replay}`,
    },
    {
      label: "extra-findings",
      report: (target: string) => `PASS\nCandidate receipt: ${target}\nLooks good.`,
    },
    { label: "wrong-receipt", report: () => `PASS\nCandidate receipt: ${hex("e")}` },
  ])("rejects a malformed or mismatched report ($label)", ({ label, report }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { f, target, reviewer, replay } = yield* prepared(`settle-${label}`);
        yield* settle(f.scope, reviewer.taskId, report(target.id, replay.id), "not_applicable");
        expect(yield* itemStatus(f)).not.toBe("completed");
        const outcomes = (yield* readCandidateAttempts(f.scope, f.itemId)).reviewOutcomes;
        expect(outcomes.some(({ outcome }) => outcome === "pass")).toBe(false);
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live("rejects a PASS without an independent replay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const selected = yield* candidateCommit(f);
        const target = (yield* f.select(selected, "no-replay-selection")).candidateReceipt!;
        const reviewer = yield* f.assignReviewer("no-replay-reviewer");
        yield* settle(
          f.scope,
          reviewer.taskId,
          `PASS\nCandidate receipt: ${target.id}`,
          "not_applicable",
        );
        expect(yield* itemStatus(f)).not.toBe("completed");
        expect((yield* readCandidateAttempts(f.scope, f.itemId)).reviewOutcomes).toMatchObject([
          { outcome: "rejected", targetReceiptId: target.id },
        ]);
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live("rejects a stale verdict after the lead selects a newer candidate", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { f, target, reviewer } = yield* prepared("settle-stale");
        yield* f.write("src/b.ts", "export const b = 3;\n");
        const newer = yield* f.commit("newer candidate");
        const latest = (yield* f.select(newer, "settle-stale-newer")).candidateReceipt!;
        expect((yield* readCandidateAttempts(f.scope, f.itemId)).selectedReceiptId).toBe(latest.id);
        yield* settle(
          f.scope,
          reviewer.taskId,
          `PASS\nCandidate receipt: ${target.id}`,
          "not_applicable",
        );
        expect(yield* itemStatus(f)).not.toBe("completed");
      }),
    ).pipe(Effect.provide(runtime)),
  );
});

describe("OrchestratorMcpService candidate production callers", () => {
  const environmentId = EnvironmentId.make("environment:candidate-prod");
  const projectId = ProjectId.make("project:candidate-prod");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const codexDriver = ProviderDriverKind.make("codex");
  const baseTime = DateTime.makeUnsafe("2026-10-15T12:00:00.000Z");

  const readyProvider: ServerProvider = {
    instanceId: codexInstanceId,
    driver: codexDriver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-15T12:00:00.000Z",
    models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["approval-required", "auto", "full-access"],
  };

  interface ChildMockState {
    readonly taskId: NodeId;
    readonly runId: RunId;
    status: "running" | "completed" | "failed";
    assistantText?: string | undefined;
  }

  const makeOrchestratorHarness = Effect.fn("CandidateVerificationTest.makeOrchestratorHarness")(
    function* (f: Effect.Success<ReturnType<typeof fixture>>) {
      const parentThreadId = f.teamThreadId;
      const parentRunId = RunId.make("run:candidate-parent-1");
      const parentNodeId = NodeId.make("node:candidate-parent-root");
      const acceptedCommandIds = new Set<string>();
      const subagents: Array<OrchestrationV2Subagent> = [];
      const launchedPrompts = new Map<NodeId, string>();
      const remoteTasks: Array<string> = [];
      const children = new Map<ThreadId, ChildMockState>();
      const domainEventsQueue = yield* Queue.unbounded<OrchestrationV2StoredEvent["event"]>();
      const settledBarrierGate = yield* Ref.make<Deferred.Deferred<void> | null>(null);
      let dispatchCount = 0;

      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session:candidate-prod",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:candidate-prod",
          providerInstanceId: codexInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      const makeThreadShell = (threadId: ThreadId) => ({
        id: threadId,
        projectId,
        title: threadId === parentThreadId ? "Candidate Lead" : "Candidate Reviewer",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        lineage:
          threadId === parentThreadId
            ? { parentThreadId: null, relationshipToParent: null, rootThreadId: parentThreadId }
            : {
                parentThreadId,
                relationshipToParent: "subagent" as const,
                rootThreadId: parentThreadId,
              },
        archivedAt: null,
        deletedAt: null,
        providerInstanceId: codexInstanceId,
        createdAt: baseTime,
        updatedAt: baseTime,
      });

      const makeChildProjection = (
        childThreadId: ThreadId,
        state: ChildMockState,
      ): OrchestrationV2ThreadProjection => {
        const completedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(baseTime) + 1_500);
        const messageId = MessageId.make(`msg:${state.taskId}`);
        const turnItemId = TurnItemId.make(`item:${state.taskId}`);
        const messages: Array<OrchestrationV2ConversationMessage> =
          state.assistantText !== undefined
            ? [
                {
                  createdBy: "agent",
                  creationSource: "provider",
                  id: messageId,
                  threadId: childThreadId,
                  runId: state.runId,
                  nodeId: state.taskId,
                  role: "assistant",
                  text: state.assistantText,
                  attachments: [],
                  streaming: false,
                  createdAt: completedAt,
                  updatedAt: completedAt,
                },
              ]
            : [];
        const turnItems: Array<OrchestrationV2TurnItem> =
          state.assistantText !== undefined
            ? [
                {
                  id: turnItemId,
                  threadId: childThreadId,
                  runId: state.runId,
                  nodeId: state.taskId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  streaming: false,
                  messageId,
                  text: state.assistantText,
                  startedAt: completedAt,
                  completedAt,
                  updatedAt: completedAt,
                },
              ]
            : [];
        return {
          thread: makeThreadShell(childThreadId),
          runs: [
            {
              id: state.runId,
              ordinal: 1,
              delegatedTaskId: state.taskId,
              status: state.status,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              providerInstanceId: codexInstanceId,
              requestedAt: baseTime,
              startedAt: baseTime,
              completedAt: state.status === "running" ? null : completedAt,
            },
          ],
          messages,
          turnItems,
          contextTransfers: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          nodes: [],
        } as unknown as OrchestrationV2ThreadProjection;
      };

      const makeParentProjection = (): OrchestrationV2ThreadProjection =>
        ({
          thread: makeThreadShell(parentThreadId),
          runs: [
            {
              id: parentRunId,
              ordinal: 1,
              status: "running",
              rootNodeId: parentNodeId,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              providerInstanceId: codexInstanceId,
              requestedAt: baseTime,
              startedAt: baseTime,
              completedAt: null,
            },
          ],
          subagents: [...subagents],
          messages: [],
          turnItems: [],
          contextTransfers: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          nodes: [],
        }) as unknown as OrchestrationV2ThreadProjection;

      const projectionFor = (threadId: ThreadId) => {
        if (threadId === parentThreadId) return makeParentProjection();
        const state = children.get(threadId) ?? {
          taskId: NodeId.make(`node:unknown-${threadId}`),
          runId: RunId.make(`run:unknown-${threadId}`),
          status: "running" as const,
        };
        return makeChildProjection(threadId, state);
      };

      const deps = Layer.mergeAll(
        NodeCrypto.layer,
        ServerConfig.ServerConfig.layerTest(f.root, f.stateDir),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: (commandId) => Effect.sync(() => acceptedCommandIds.has(commandId)),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          streamDomainEvents: Stream.fromQueue(domainEventsQueue).pipe(
            Stream.rechunk(1),
            Stream.tap((event) =>
              event.type === "run.updated"
                ? Ref.get(settledBarrierGate).pipe(
                    Effect.flatMap((gate) =>
                      gate === null
                        ? Effect.void
                        : Deferred.succeed(gate, void 0).pipe(Effect.asVoid),
                    ),
                  )
                : Effect.void,
            ),
          ),
          getThreadShell: (threadId) => Effect.sync(() => makeThreadShell(threadId) as never),
          getThreadRecords: (threadId) => Effect.sync(() => projectionFor(threadId)),
          getProjectThreadRecords: ({ threadId }) => Effect.sync(() => projectionFor(threadId)),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "delegated_task.request") {
                return { sequence: dispatchCount, storedEvents: [] } as never;
              }
              const taskId = IdAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
              const existing = subagents.find((entry) => entry.id === taskId);
              if (existing !== undefined) {
                return {
                  sequence: dispatchCount,
                  storedEvents: [{ event: { type: "subagent.updated", payload: existing } }],
                } as never;
              }
              dispatchCount += 1;
              acceptedCommandIds.add(command.commandId);
              const childThreadId = IdAllocator.derive.delegatedTaskThread({
                commandId: command.commandId,
              });
              const delegation = yield* Effect.serviceOption(AuthenticatedDelegation);
              const localLaunch = Option.isSome(delegation)
                ? delegation.value?.localLaunch
                : undefined;
              const launchedPrompt = localLaunch?.childMessage ?? command.task;
              const assignedRole = localLaunch?.assignedRole;
              launchedPrompts.set(taskId, launchedPrompt);
              const timestamp = DateTime.makeUnsafe(
                DateTime.toEpochMillis(baseTime) + dispatchCount * 1_000,
              );
              const subagent: OrchestrationV2Subagent = {
                id: taskId,
                threadId: parentThreadId,
                runId: command.parentRunId,
                parentNodeId: command.parentNodeId,
                origin: "app_owned",
                createdBy: "agent",
                childThreadId,
                providerInstanceId: codexInstanceId,
                driver: codexDriver,
                model: "gpt-5.4",
                providerThreadId: null,
                nativeTaskRef: null,
                prompt: launchedPrompt,
                title: command.title ?? null,
                ...(assignedRole === undefined ? {} : { assignedRole }),
                modelSelection: command.modelSelection,
                status: "running",
                result: null,
                startedAt: timestamp,
                completedAt: null,
                updatedAt: timestamp,
              };
              subagents.push(subagent);
              children.set(childThreadId, {
                taskId,
                runId: RunId.make(`run:${taskId}`),
                status: "running",
              });
              return {
                sequence: dispatchCount,
                storedEvents: [{ event: { type: "subagent.updated", payload: subagent } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([readyProvider]),
          refreshInstance: () => Effect.succeed([readyProvider]),
        }),
        Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed([codexInstanceId]),
            get: (instanceId) =>
              instanceId === codexInstanceId
                ? Effect.succeed({ instanceId } as never)
                : Effect.fail(
                    new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                  ),
          }),
        ),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            id === projectId
              ? Effect.succeedSome({
                  id: projectId,
                  title: "Candidate Project",
                  workspaceRoot: f.root,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-15T12:00:00.000Z",
                  updatedAt: "2026-10-15T12:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveCommit: () => Effect.succeed({ commitSha: f.baseCommit }),
          execute: () =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          pendingRunId: () => Effect.undefined,
          // Captures the forwarded child task, then refuses so no linked launch is modelled.
          delegate: (_scope, input) =>
            Effect.sync(() => remoteTasks.push(input.task)).pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Linked launch captured by the test.",
                  }),
                ),
              ),
            ),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      const serviceContext = yield* Layer.build(
        OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps)),
      );
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(serviceContext),
      );

      return {
        service,
        scope,
        getLaunchedPrompt: (taskId: NodeId) => launchedPrompts.get(taskId),
        remoteTasks,
        completeTask: (
          taskId: NodeId,
          update: {
            readonly status: "completed" | "failed";
            readonly result: string | null;
            readonly leaveSubagentRunning?: boolean;
            readonly childAssistantText?: string;
          },
        ) => {
          const index = subagents.findIndex((entry) => entry.id === taskId);
          expect(index).toBeGreaterThanOrEqual(0);
          const current = subagents[index]!;
          const completedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(current.updatedAt) + 500);
          if (current.childThreadId !== null) {
            const child = children.get(current.childThreadId)!;
            children.set(current.childThreadId, {
              ...child,
              status: update.status,
              assistantText: update.childAssistantText ?? update.result ?? undefined,
            });
          }
          subagents[index] = {
            ...current,
            status: update.leaveSubagentRunning === true ? "running" : update.status,
            result: update.leaveSubagentRunning === true ? null : update.result,
            completedAt: update.leaveSubagentRunning === true ? null : completedAt,
            updatedAt: completedAt,
          };
        },
        emitSubagentUpdatedAndDrain: Effect.fn(
          "CandidateVerificationTest.emitSubagentUpdatedAndDrain",
        )(function* (taskId: NodeId) {
          const current = subagents.find((entry) => entry.id === taskId);
          expect(current).toBeDefined();
          const gate = yield* Deferred.make<void>();
          yield* Ref.set(settledBarrierGate, gate);
          yield* Queue.offer(domainEventsQueue, {
            id: EventId.make(`event:subagent-${taskId}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: current!.updatedAt,
            payload: current!,
          } as unknown as OrchestrationV2StoredEvent["event"]);
          yield* Queue.offer(domainEventsQueue, {
            id: EventId.make(`event:barrier-${taskId}`),
            type: "run.updated",
            threadId: parentThreadId,
            occurredAt: current!.updatedAt,
            payload: {
              id: parentRunId,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            },
          } as unknown as OrchestrationV2StoredEvent["event"]);
          yield* Deferred.await(gate);
          yield* Ref.set(settledBarrierGate, null);
        }),
      };
    },
  );

  const launchAndReplay = Effect.fn("CandidateVerificationTest.launchAndReplay")(function* (
    label: string,
    options?: { readonly skipReplay?: boolean },
  ) {
    const f = yield* fixture({ teamThreadId: `candidate-prod-${label}` });
    const selected = yield* candidateCommit(f);
    const target = (yield* f.select(selected, `${label}-selection`)).candidateReceipt!;
    const harness = yield* makeOrchestratorHarness(f);
    const launched = yield* harness.service.delegateTask(harness.scope, {
      role: "review",
      checklistItemId: f.itemId,
      title: `Review ${label}`,
      task: "Audit the selected candidate.",
      mode: "async",
      clientRequestId: `rev-${label}`,
    });
    expect(launched.childThreadId).not.toBeNull();
    const reviewerBinding = yield* f.bindingFor(launched.childThreadId!, "replay");
    const replay =
      options?.skipReplay === true
        ? undefined
        : (yield* f.verify(reviewerBinding, { receiptId: target.id }, `${label}-replay`))
            .candidateReceipt!;
    return { f, harness, target, launched, replay };
  });

  const itemAfter = (f: Effect.Success<ReturnType<typeof fixture>>) =>
    readTeamChecklist(f.scope).pipe(
      Effect.map(({ items }) => items.find(({ id }) => id === f.itemId)!),
    );

  it.live(
    "injects candidate-only two-line verdict guidance naming receipt A via delegateTask and omits it without a selection",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* fixture({ teamThreadId: "candidate-prod-launch" });
          const plainItemId = yield* f.addItem(["src/lib.rs"]);
          const selected = yield* candidateCommit(f);
          const target = (yield* f.select(selected, "launch-selection")).candidateReceipt!;
          const harness = yield* makeOrchestratorHarness(f);

          const selectedReview = yield* harness.service.delegateTask(harness.scope, {
            role: "review",
            checklistItemId: f.itemId,
            title: "Candidate reviewer",
            task: "Verify the selected candidate.",
            mode: "async",
            clientRequestId: "launch-selected-review",
          });
          const selectedPrompt = harness.getLaunchedPrompt(selectedReview.taskId)!;
          const expectedGuidance = candidateReviewerVerdictGuidance(target.id);
          expect(selectedPrompt).toContain(expectedGuidance);
          expect(selectedPrompt).toContain(`PASS\nCandidate receipt: ${target.id}`);
          expect(selectedPrompt).toContain(`FAIL\nCandidate receipt: ${target.id}`);

          const ordinaryReview = yield* harness.service.delegateTask(harness.scope, {
            role: "review",
            checklistItemId: plainItemId,
            title: "Ordinary reviewer",
            task: "Verify the ordinary item.",
            mode: "async",
            clientRequestId: "launch-plain-review",
          });
          const ordinaryPrompt = harness.getLaunchedPrompt(ordinaryReview.taskId)!;
          expect(ordinaryPrompt).not.toContain("Candidate receipt:");
          expect(ordinaryPrompt).not.toContain("Candidate-only review");

          const coderLaunch = yield* harness.service.delegateTask(harness.scope, {
            role: "implementation",
            checklistItemId: f.itemId,
            title: "Candidate coder",
            task: "Continue work on the item.",
            mode: "async",
            clientRequestId: "launch-selected-coder",
          });
          const coderPrompt = harness.getLaunchedPrompt(coderLaunch.taskId)!;
          expect(coderPrompt).not.toContain("Candidate receipt:");
          expect(coderPrompt).not.toContain("Candidate-only review");
        }),
      ).pipe(Effect.provide(runtime)),
  );

  it.live("forwards the same candidate verdict guidance to a linked reviewer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture({ teamThreadId: "candidate-prod-linked-launch" });
        const selected = yield* candidateCommit(f);
        const target = (yield* f.select(selected, "linked-selection")).candidateReceipt!;
        const harness = yield* makeOrchestratorHarness(f);
        const linked = { environmentId: EnvironmentId.make("environment:candidate-peer") };

        yield* harness.service
          .delegateTask(harness.scope, {
            role: "review",
            checklistItemId: f.itemId,
            title: "Linked candidate reviewer",
            task: "Verify the selected candidate.",
            mode: "async",
            clientRequestId: "linked-selected-review",
            target: linked,
          })
          .pipe(Effect.flip);
        yield* harness.service
          .delegateTask(harness.scope, {
            role: "implementation",
            checklistItemId: f.itemId,
            title: "Linked candidate coder",
            task: "Continue work on the item.",
            mode: "async",
            clientRequestId: "linked-selected-coder",
            target: linked,
          })
          .pipe(Effect.flip);

        expect(harness.remoteTasks).toHaveLength(2);
        const [reviewerTask, coderTask] = harness.remoteTasks;
        expect(reviewerTask).toContain(candidateReviewerVerdictGuidance(target.id));
        expect(reviewerTask!.endsWith("Verify the selected candidate.")).toBe(true);
        expect(coderTask).not.toContain("Candidate-only review");
      }),
    ).pipe(Effect.provide(runtime)),
  );

  it.live(
    "settles a candidate PASS through OrchestratorMcpService settleProjectedTask with evidence naming replay B",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { f, harness, target, launched, replay } = yield* launchAndReplay("projected");
          expect(replay!.id).not.toBe(target.id);

          harness.completeTask(launched.taskId, {
            status: "completed",
            result: `PASS\nCandidate receipt: ${target.id}`,
          });
          yield* harness.emitSubagentUpdatedAndDrain(launched.taskId);

          const item = yield* itemAfter(f);
          expect(item.status).toBe("completed");
          expect(item.verificationEvidence).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: "independent_review",
                passed: true,
                candidateReceiptId: replay!.id,
              }),
            ]),
          );
          const attempts = yield* readCandidateAttempts(f.scope, f.itemId);
          expect(attempts.reviewOutcomes).toMatchObject([
            { outcome: "pass", targetReceiptId: target.id, replayReceiptId: replay!.id },
          ]);
        }),
      ).pipe(Effect.provide(runtime)),
  );

  it.live(
    "settles a candidate PASS through OrchestratorMcpService readTask direct settleTeamDelegatedTask branch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { f, harness, target, launched, replay } = yield* launchAndReplay("readtask-pass");
          expect(replay!.id).not.toBe(target.id);

          harness.completeTask(launched.taskId, {
            status: "completed",
            result: `PASS\nCandidate receipt: ${target.id}`,
            leaveSubagentRunning: true,
            childAssistantText: `PASS\nCandidate receipt: ${target.id}`,
          });
          const status = yield* harness.service.taskStatus(harness.scope, launched.taskId);
          expect(status.status).toBe("completed");
          expect(status.summary).toBe(`PASS\nCandidate receipt: ${target.id}`);

          const item = yield* itemAfter(f);
          expect(item.status).toBe("completed");
          expect(item.verificationEvidence).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: "independent_review",
                passed: true,
                candidateReceiptId: replay!.id,
              }),
            ]),
          );
          const attempts = yield* readCandidateAttempts(f.scope, f.itemId);
          expect(attempts.reviewOutcomes).toMatchObject([
            { outcome: "pass", targetReceiptId: target.id, replayReceiptId: replay!.id },
          ]);
        }),
      ).pipe(Effect.provide(runtime)),
  );

  it.live.each([
    { label: "verdict-only", report: () => "PASS", skipReplay: false },
    {
      label: "replay-receipt",
      report: (_target: string, replay: string | undefined) => `PASS\nCandidate receipt: ${replay}`,
      skipReplay: false,
    },
    {
      label: "extra-lines",
      report: (target: string) => `PASS\nCandidate receipt: ${target}\nLooks good.`,
      skipReplay: false,
    },
    {
      label: "wrong-receipt",
      report: () => `PASS\nCandidate receipt: ${hex("e")}`,
      skipReplay: false,
    },
    {
      label: "missing-replay",
      report: (target: string) => `PASS\nCandidate receipt: ${target}`,
      skipReplay: true,
    },
  ])(
    "rejects invalid candidate verdict through OrchestratorMcpService readTask ($label)",
    ({ label, report, skipReplay }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { f, harness, target, launched, replay } = yield* launchAndReplay(
            `readtask-${label}`,
            { skipReplay },
          );
          const verdict = report(target.id, replay?.id);
          harness.completeTask(launched.taskId, {
            status: "completed",
            result: verdict,
            leaveSubagentRunning: true,
            childAssistantText: verdict,
          });
          const status = yield* harness.service.taskStatus(harness.scope, launched.taskId);
          expect(status.status).toBe("completed");
          expect((yield* itemAfter(f)).status).not.toBe("completed");
          const outcomes = (yield* readCandidateAttempts(f.scope, f.itemId)).reviewOutcomes;
          expect(outcomes.some(({ outcome }) => outcome === "pass")).toBe(false);
          if (skipReplay) {
            expect(outcomes).toMatchObject([{ outcome: "rejected", targetReceiptId: target.id }]);
          }
        }),
      ).pipe(Effect.provide(runtime)),
  );

  it.live(
    "defers candidate PASS through OrchestratorMcpService until receipt finalization succeeds",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { f, harness, target, launched, replay } = yield* launchAndReplay("deferred");
          const priorContext = (yield* readTeamDelegatedTaskContext(f.scope, launched.taskId))!;
          yield* recordTeamDelegatedTaskContext(f.scope, {
            ...priorContext,
            receiptGitBaseline: { state: "pending" },
          });

          const verdict = `PASS\nCandidate receipt: ${target.id}`;
          harness.completeTask(launched.taskId, {
            status: "completed",
            result: verdict,
          });

          yield* harness.emitSubagentUpdatedAndDrain(launched.taskId);
          expect((yield* itemAfter(f)).status).not.toBe("completed");
          expect((yield* readCandidateAttempts(f.scope, f.itemId)).reviewOutcomes).toEqual([]);

          const deferredStatus = yield* harness.service.taskStatus(harness.scope, launched.taskId);
          expect(deferredStatus.status).toBe("completed");
          expect(deferredStatus.receipt).toBeUndefined();
          expect(deferredStatus.receiptError).toContain("baseline was not captured");
          expect((yield* itemAfter(f)).status).not.toBe("completed");
          expect((yield* readCandidateAttempts(f.scope, f.itemId)).reviewOutcomes).toEqual([]);
          expect(
            (yield* readTeamDelegatedTaskContext(f.scope, launched.taskId))?.checklistSettledKey,
          ).toBeUndefined();

          const { receiptGitBaseline: _pending, ...readyContext } =
            (yield* readTeamDelegatedTaskContext(f.scope, launched.taskId))!;
          yield* recordTeamDelegatedTaskContext(f.scope, readyContext);

          const finalizedStatus = yield* harness.service.taskStatus(harness.scope, launched.taskId);
          expect(finalizedStatus.status).toBe("completed");
          expect(finalizedStatus.receiptError).toBeUndefined();
          expect(finalizedStatus.receipt?.status).toBe("passed");

          const item = yield* itemAfter(f);
          expect(item.status).toBe("completed");
          expect(item.verificationEvidence).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: "independent_review",
                passed: true,
                candidateReceiptId: replay!.id,
              }),
            ]),
          );
          expect((yield* readCandidateAttempts(f.scope, f.itemId)).reviewOutcomes).toMatchObject([
            { outcome: "pass", targetReceiptId: target.id, replayReceiptId: replay!.id },
          ]);
        }),
      ).pipe(Effect.provide(runtime)),
  );
});
