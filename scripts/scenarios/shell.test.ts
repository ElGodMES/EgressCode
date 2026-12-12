import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeNet from "node:net";
import * as Result from "effect/Result";

import { run } from "./shell.ts";

it.live("reaps a timed-out command and its child without exposing command arguments", () =>
  Effect.gen(function* () {
    const sockets = new Set<NodeNet.Socket>();
    const server = NodeNet.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    yield* Effect.acquireRelease(
      Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))),
      () =>
        Effect.sync(() => {
          for (const socket of sockets) socket.destroy();
          server.close();
        }),
    );
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing test listener");
    let childConnected = false;
    let socketError: Error | undefined;
    const closed = new Promise<void>((resolve) => {
      server.once("connection", (socket) => {
        childConnected = true;
        socket.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "ECONNRESET") socketError = error;
        });
        socket.once("close", () => resolve());
      });
    });
    const connect = "require('node:net').connect(" + address.port + ", '127.0.0.1')";
    const spawn =
      "require('node:child_process').spawn(process.execPath, ['-e', " +
      JSON.stringify(connect) +
      "]); setInterval(() => {}, 1000);";
    const result = yield* run(process.execPath, ["-e", spawn, "token=fixture-secret"], {
      timeoutMs: 2_000,
    }).pipe(Effect.result);
    expect(Result.isFailure(result) && result.failure.message).toMatch(/timed out after 2000 ms/);
    expect(Result.isFailure(result) && result.failure.message).not.toContain("fixture-secret");
    expect(childConnected).toBe(true);
    yield* Effect.promise(() => closed).pipe(Effect.timeout(5_000));
    expect(socketError).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("bounds and redacts failure diagnostics", () =>
  Effect.gen(function* () {
    const result = yield* run(process.execPath, [
      "-e",
      "console.error('x'.repeat(1000), 'https://example.test/?token=pairing-secret', 'token=other-secret'); process.exitCode = 1;",
    ]).pipe(Effect.result);
    if (!Result.isFailure(result)) throw new Error("Expected the child to fail");
    expect(result.failure.message).toMatch(/exited with 1: .*<url> <credential>/);
    expect(result.failure.message.length).toBeLessThan(650);
    expect(result.failure.message).not.toContain("secret");
  }).pipe(Effect.provide(NodeServices.layer)),
);
