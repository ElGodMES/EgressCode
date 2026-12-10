import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { CommandAvailability } from "@egresscode/shared/shell";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { buildRunTitle, remoteBuildState, resolveArtifact } from "./mobile-native-client.ts";

it.layer(NodeServices.layer)("iOS native client cache", (it) => {
  it.effect("dispatches Blacksmith with the exact inputs on a cache miss", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const cacheConfig = yield* path.fromFileUrl(new URL("../.task-cache.json", import.meta.url));
      const { endpoint } = JSON.parse(yield* fs.readFileString(cacheConfig));
      const loginDir = path.join(home, ".config/ec-task-cache");
      yield* fs.makeDirectory(loginDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(loginDir, "credentials.json"),
        JSON.stringify({ [endpoint]: { name: "test", token: "test" } }),
      );

      const repository = "test-owner/test-repo";
      const sha = "a".repeat(40);
      const fingerprint = "b".repeat(40);
      const cacheRequests: string[] = [];
      const commands: string[][] = [];
      const dispatchCaptured = new Error("Stop before waiting for a build");
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die(new Error("Expected a standard subprocess command"));
        }
        const { command: program, args } = command;
        commands.push([program, ...args.map(String)]);
        if (program === "gh" && args[0] === "workflow") {
          return Effect.die(dispatchCaptured);
        }
        const stdout = program === "git" || args[0] === "api" ? sha : "[]";
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const http = HttpClient.make((request) => {
        cacheRequests.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
        );
      });
      const result = yield* resolveArtifact(home, "ios", fingerprint).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(HostProcess.Environment, { EC_NATIVE_CLIENT_REPOSITORY: repository }),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(CommandAvailability, (command) => Effect.succeed(command === "gh")),
        Effect.provide(NodeCrypto.layer),
        Effect.exit,
      );

      assert.deepEqual(cacheRequests, [
        `${endpoint}/native-clients/ios/development/${fingerprint}`,
      ]);
      assert.deepEqual(commands.at(-1), [
        "gh",
        "workflow",
        "run",
        "mobile-dev-client.yml",
        "--repo",
        repository,
        "--ref",
        "main",
        "-f",
        `ref=${sha}`,
        "-f",
        "platform=ios",
        "-f",
        `fingerprint=${fingerprint}`,
      ]);
      assert.strictEqual(
        Exit.isFailure(result) ? Cause.squash(result.cause) : undefined,
        dispatchCaptured,
      );
    }),
  );
});

it("finds a Blacksmith build by its run title and reads its state", () => {
  const fingerprint = "a".repeat(40);
  const title = buildRunTitle("ios", fingerprint);
  assert.strictEqual(title, `Dev client ios ${fingerprint}`);
  const run = (
    createdAt: string,
    status: string,
    conclusion: string | null,
    displayTitle = title,
  ) => ({
    displayTitle,
    status,
    conclusion,
    createdAt,
  });
  const since = Date.parse("2026-11-09T12:00:00Z");
  assert.strictEqual(remoteBuildState([], title, since), "none");
  // Another client's run, and a run from before this wait, say nothing about this build.
  assert.strictEqual(
    remoteBuildState(
      [
        run("2026-11-09T12:05:00Z", "in_progress", null, buildRunTitle("ios", "b".repeat(40))),
        run("2026-11-09T11:00:00Z", "completed", "failure"),
      ],
      title,
      since,
    ),
    "none",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "queued", null)], title, since),
    "running",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "completed", "success")], title, since),
    "succeeded",
  );
  // The newest run decides: a retry that is running outranks the failure before it.
  assert.strictEqual(
    remoteBuildState(
      [
        run("2026-11-09T12:01:00Z", "completed", "failure"),
        run("2026-11-09T12:09:00Z", "in_progress", null),
      ],
      title,
      since,
    ),
    "running",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "completed", "cancelled")], title, since),
    "failed",
  );
});
