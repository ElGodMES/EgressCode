// @effect-diagnostics nodeBuiltinImport:off - real pipe fixtures exercise ECP3 acknowledgement loss.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { it, expect } from "@effect/vitest";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import {
  openWorkspaceAuthority,
  openWorkspacePublisher,
  workspacePublisherPath,
} from "./WorkspacePublisher.ts";

it("resolves both packaged layouts from their install paths", () => {
  const root = NodePath.resolve("isolated-install");
  const installed = NodePath.join(root, "workspace-publisher", "ec-workspace-publisher.exe");
  expect(workspacePublisherPath("", NodePath.join(root, "ec.exe"), undefined)).toBe(installed);
  expect(workspacePublisherPath("", undefined, root)).toBe(installed);
  expect(
    workspacePublisherPath(
      NodePath.join(root, "server.asar/apps/server/dist"),
      undefined,
      undefined,
    ),
  ).toBe(installed);
});

it.live("reports a lost acknowledgement after publication and consumes the lease", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const target = NodePath.join(root, "receipt");
      const helper =
        "process.stdin.once('data', () => {" +
        "process.stdout.write(Buffer.from([0])); process.stdin.once('data', () => {" +
        "require('node:fs').writeFileSync(process.argv[1], 'once', {flag:'wx'}); process.exit(0);" +
        "}); });";
      const authority = yield* openWorkspaceAuthority(root);
      const lease = yield* openWorkspacePublisher(
        root,
        authority,
        false,
        process.execPath,
        (binary) =>
          NodeChildProcess.spawn(binary, ["-e", helper, target], {
            windowsHide: true,
            stdio: ["pipe", "pipe", "ignore"],
          }),
      );
      const publish = lease.publishMissing(["receipt"], Buffer.from("once"));
      expect((yield* Effect.flip(publish)).message).toContain("outcome is unknown");
      expect((yield* Effect.flip(publish)).message).toContain("already been used");
      expect(yield* fs.readFileString(target)).toBe("once");
    }),
  ).pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.provide(NodeServices.layer)),
);

it.live("classifies handshake and publication statuses for callers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const helper =
      "const [ready, status] = process.argv.slice(1).map(Number);" +
      "process.stdin.once('data', () => { process.stdout.write(Buffer.from([ready]));" +
      "if (ready === 0) process.stdin.once('data', () => process.stdout.write(Buffer.from([status])));" +
      "});";
    const outcome = (ready: number, status: number) =>
      Effect.scoped(
        Effect.gen(function* () {
          const authority = yield* openWorkspaceAuthority(root);
          const lease = yield* openWorkspacePublisher(
            root,
            authority,
            false,
            process.execPath,
            (binary) =>
              NodeChildProcess.spawn(binary, ["-e", helper, String(ready), String(status)], {
                windowsHide: true,
                stdio: ["pipe", "pipe", "ignore"],
              }),
          );
          return yield* lease.publishMissing(["target"], Buffer.from("x"));
        }),
      ).pipe(
        Effect.flip,
        Effect.map(({ reason, detail }) => ({ reason, detail })),
      );
    const cases = [
      [5, 0, "denied", "identity or access changed"],
      [3, 0, "invalid", "Unsupported path"],
      [7, 0, "io", "I/O failure"],
      [42, 0, "io", "could not be opened"],
      [0, 5, "denied", "Publication denied"],
      [0, 6, "invalid", "Parent directory"],
      [0, 7, "io", "I/O failure"],
      [0, 9, "invalid", "already exists and is non-empty"],
      [0, 42, "io", "outcome is unknown"],
    ] as const;
    for (const [ready, status, reason, detail] of cases) {
      expect(yield* outcome(ready, status), `${ready}/${status}`).toEqual({
        reason,
        detail: expect.stringContaining(detail),
      });
    }
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provide(NodeServices.layer),
  ),
);

it.live("closes a ready helper without a publish frame when its scope is interrupted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const receipt = NodePath.join(root, "closed");
      const helper =
        "process.stdin.once('data', () => {process.stdout.write(Buffer.from([0]));" +
        "process.stdin.on('data', () => process.exit(1)); process.stdin.on('end', () => " +
        "require('node:fs').writeFileSync(process.argv[1], 'EOF'));});";
      yield* Effect.scoped(
        Effect.gen(function* () {
          const authority = yield* openWorkspaceAuthority(root);
          yield* openWorkspacePublisher(root, authority, false, process.execPath, (binary) =>
            NodeChildProcess.spawn(binary, ["-e", helper, receipt], {
              windowsHide: true,
              stdio: ["pipe", "pipe", "ignore"],
            }),
          );
          return yield* Effect.interrupt;
        }),
      ).pipe(Effect.exit);
      expect(yield* fs.readFileString(receipt)).toBe("EOF");
    }),
  ).pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.provide(NodeServices.layer)),
);
