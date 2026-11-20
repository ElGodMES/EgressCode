// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture exercises the native stdin stream.
import * as NodeStream from "node:stream";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HostProcess from "@egresscode/shared/HostProcess";

import { awaitLauncherLoss, readDesktopShutdownRequest } from "./launcherWatch.ts";

const launcherPid = 4100;
// Orphans are adopted by init or a subreaper, so the new parent is not always 1.
const subreaperPid = 1800;

const watch = (getParentPid: () => number, platform: NodeJS.Platform, startPid = launcherPid) =>
  awaitLauncherLoss({ launcherPid: startPid, getParentPid }).pipe(
    Effect.provideService(HostProcess.Platform, platform),
  );

it.effect("notices a launcher that was already gone when the watch began", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(watch(() => subreaperPid, "linux"));
    yield* Effect.yieldNow;
    yield* Fiber.join(fiber);
  }),
);

it.live.each([
  ["explicit stop", [Buffer.from("st"), Buffer.from("op\n")], true],
  ["parent pipe closed", [], false],
] as const)("only requests a desktop shutdown for an explicit stop: %s", ([, chunks, expected]) =>
  Effect.gen(function* () {
    assert.equal(yield* readDesktopShutdownRequest(NodeStream.Readable.from(chunks)), expected);
  }),
);
