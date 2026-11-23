import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityClientTextFile } from "./AntigravityClientFiles.ts";

describe("AntigravityClientFiles", () => {
  it.effect(
    "allows spill output.txt under allowedSpillBrainDirs while rejecting transcript, profile files, traversal, and escaping symlinks",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "ec-ag-client-ws-",
        });
        const profileDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "ec-ag-client-profile-",
        });
        const outsideDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "ec-ag-client-outside-",
        });

        const brainDir = path.join(profileDir, "antigravity-acp", "brain");
        const spillDir = path.join(brainDir, "conv-123", ".system_generated", "steps", "42");
        const logsDir = path.join(brainDir, "conv-123", ".system_generated", "logs");
        yield* fileSystem.makeDirectory(spillDir, { recursive: true });
        yield* fileSystem.makeDirectory(logsDir, { recursive: true });

        const spillOutput = path.join(spillDir, "output.txt");
        yield* fileSystem.writeFileString(spillOutput, "line1\nline2\nline3");

        const transcriptFile = path.join(logsDir, "transcript.jsonl");
        yield* fileSystem.writeFileString(transcriptFile, '{"type":"secret"}\n');

        const authFile = path.join(profileDir, "antigravity-acp", "auth.json");
        yield* fileSystem.writeFileString(authFile, '{"token":"top-secret"}');

        const profileRootFile = path.join(profileDir, "settings.json");
        yield* fileSystem.writeFileString(profileRootFile, '{"secret":true}');

        const brainOtherFile = path.join(brainDir, "conv-123", "notes.txt");
        yield* fileSystem.writeFileString(brainOtherFile, "private artifact");

        const outsideSecret = path.join(outsideDir, "secret.txt");
        yield* fileSystem.writeFileString(outsideSecret, "outside-secret");

        const read = (
          requestPath: string,
          opts?: {
            readonly includeSpillDir?: boolean;
            readonly line?: number;
            readonly limit?: number;
          },
        ) =>
          readAntigravityClientTextFile({
            fileSystem,
            path,
            allowedRoots: [workspace],
            ...((opts?.includeSpillDir ?? true) ? { allowedSpillBrainDirs: [brainDir] } : {}),
            request: {
              sessionId: "session-1",
              path: requestPath,
              ...(opts?.line === undefined ? {} : { line: opts.line }),
              ...(opts?.limit === undefined ? {} : { limit: opts.limit }),
            },
          });

        // Valid spill output file is readable (full and sliced) when brainDir is allowlisted.
        const fullSpill = yield* read(spillOutput);
        assert.equal(fullSpill.content, "line1\nline2\nline3");
        const slicedSpill = yield* read(spillOutput, { line: 2, limit: 1 });
        assert.equal(slicedSpill.content, "line2");

        // Without allowedSpillBrainDirs, the same spill file is rejected.
        const withoutAllowlist = yield* read(spillOutput, { includeSpillDir: false }).pipe(
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(withoutAllowlist));

        // Non-spill files under brainDir and profileDirectory remain strictly rejected.
        for (const denied of [transcriptFile, authFile, profileRootFile, brainOtherFile]) {
          const result = yield* read(denied).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(result), `expected rejection for ${denied}`);
        }

        // Any raw '..' segment is rejected, even if it normalizes onto a valid spill file.
        const dotDotToSpill = `${logsDir}${path.sep}..${path.sep}steps${path.sep}42${path.sep}output.txt`;
        assert.isTrue(Exit.isFailure(yield* read(dotDotToSpill).pipe(Effect.exit)));
        const dotDotEscape = `${spillDir}${path.sep}..${path.sep}..${path.sep}..${path.sep}..${path.sep}..${path.sep}auth.json`;
        assert.isTrue(Exit.isFailure(yield* read(dotDotEscape).pipe(Effect.exit)));

        // Symlinked output.txt escaping to outside files, auth.json, or transcript.jsonl is rejected.
        const symlinkTests: ReadonlyArray<readonly [string, string]> = [
          ["step-escape-outside", outsideSecret],
          ["step-escape-auth", authFile],
          ["step-escape-transcript", transcriptFile],
        ];
        for (const [stepId, target] of symlinkTests) {
          const stepDir = path.join(brainDir, "conv-123", ".system_generated", "steps", stepId);
          yield* fileSystem.makeDirectory(stepDir, { recursive: true });
          const linkOutput = path.join(stepDir, "output.txt");
          const linked = yield* fileSystem.symlink(target, linkOutput).pipe(Effect.option);
          if (linked._tag === "Some") {
            const readLinkResult = yield* read(linkOutput).pipe(Effect.exit);
            assert.isTrue(
              Exit.isFailure(readLinkResult),
              `expected symlink escape rejection for ${stepId}`,
            );
          }
        }

        // Symlinked step directory escaping outside brainDir and dangling symlink are rejected.
        const outsideStepDir = path.join(outsideDir, "fake-step");
        yield* fileSystem.makeDirectory(outsideStepDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(outsideStepDir, "output.txt"), "fake-spill");
        const linkedStepDir = path.join(
          brainDir,
          "conv-123",
          ".system_generated",
          "steps",
          "step-dir-escape",
        );
        const dirLinked = yield* fileSystem
          .symlink(outsideStepDir, linkedStepDir)
          .pipe(Effect.option);
        if (dirLinked._tag === "Some") {
          assert.isTrue(
            Exit.isFailure(yield* read(path.join(linkedStepDir, "output.txt")).pipe(Effect.exit)),
          );
        }

        const danglingStepDir = path.join(
          brainDir,
          "conv-123",
          ".system_generated",
          "steps",
          "step-dangling",
        );
        yield* fileSystem.makeDirectory(danglingStepDir, { recursive: true });
        const danglingOutput = path.join(danglingStepDir, "output.txt");
        const danglingLinked = yield* fileSystem
          .symlink(path.join(outsideDir, "missing-target.txt"), danglingOutput)
          .pipe(Effect.option);
        if (danglingLinked._tag === "Some") {
          assert.isTrue(Exit.isFailure(yield* read(danglingOutput).pipe(Effect.exit)));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects symlink escapes and dangling symlinks deterministically via canonical realPath and readLink",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* realFs.makeTempDirectoryScoped({ prefix: "ec-ag-sym-ws-" });
        const profileDir = yield* realFs.makeTempDirectoryScoped({ prefix: "ec-ag-sym-prof-" });
        const outsideDir = yield* realFs.makeTempDirectoryScoped({ prefix: "ec-ag-sym-out-" });

        const brainDir = path.join(profileDir, "antigravity-acp", "brain");
        const logsDir = path.join(brainDir, "conv-1", ".system_generated", "logs");
        const stepDir = path.join(brainDir, "conv-1", ".system_generated", "steps", "10");
        yield* realFs.makeDirectory(logsDir, { recursive: true });
        yield* realFs.makeDirectory(stepDir, { recursive: true });

        const outsideSecret = path.join(outsideDir, "secret.txt");
        const authFile = path.join(profileDir, "antigravity-acp", "auth.json");
        const transcriptFile = path.join(logsDir, "transcript.jsonl");
        const outsideFakeSpill = path.join(outsideDir, "output.txt");
        yield* realFs.writeFileString(outsideSecret, "secret");
        yield* realFs.writeFileString(authFile, '{"token":"secret"}');
        yield* realFs.writeFileString(transcriptFile, '{"msg":"secret"}');
        yield* realFs.writeFileString(outsideFakeSpill, "fake-spill");

        const linkToOutside = path.join(stepDir, "output.txt");
        const linkToAuth = path.join(
          brainDir,
          "conv-1",
          ".system_generated",
          "steps",
          "11",
          "output.txt",
        );
        const linkToTranscript = path.join(
          brainDir,
          "conv-1",
          ".system_generated",
          "steps",
          "12",
          "output.txt",
        );
        const linkViaEscapedDir = path.join(
          brainDir,
          "conv-1",
          ".system_generated",
          "steps",
          "13",
          "output.txt",
        );
        const danglingLink = path.join(
          brainDir,
          "conv-1",
          ".system_generated",
          "steps",
          "14",
          "output.txt",
        );

        const realOutsideSecret = yield* realFs.realPath(outsideSecret);
        const realAuth = yield* realFs.realPath(authFile);
        const realTranscript = yield* realFs.realPath(transcriptFile);
        const realOutsideFakeSpill = yield* realFs.realPath(outsideFakeSpill);

        const symlinkTargets = new Map<string, string>([
          [path.resolve(linkToOutside), realOutsideSecret],
          [path.resolve(linkToAuth), realAuth],
          [path.resolve(linkToTranscript), realTranscript],
          [path.resolve(linkViaEscapedDir), realOutsideFakeSpill],
        ]);
        const danglingResolved = path.resolve(danglingLink);

        const wrappedFs: FileSystem.FileSystem = {
          ...realFs,
          realPath: (target) => {
            const resolved = path.resolve(target);
            const mapped = symlinkTargets.get(resolved);
            if (mapped !== undefined) return Effect.succeed(mapped);
            return realFs.realPath(target);
          },
          readLink: (target) => {
            const resolved = path.resolve(target);
            if (resolved === danglingResolved) {
              return Effect.succeed(path.join(outsideDir, "nonexistent.txt"));
            }
            const mapped = symlinkTargets.get(resolved);
            if (mapped !== undefined) return Effect.succeed(mapped);
            return realFs.readLink(target);
          },
        };

        for (const candidate of [
          linkToOutside,
          linkToAuth,
          linkToTranscript,
          linkViaEscapedDir,
          danglingLink,
        ]) {
          const exit = yield* readAntigravityClientTextFile({
            fileSystem: wrappedFs,
            path,
            allowedRoots: [workspace],
            allowedSpillBrainDirs: [brainDir],
            request: { sessionId: "session-sym", path: candidate },
          }).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit), `expected rejection for symlink path ${candidate}`);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
