import * as HostProcess from "@egresscode/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import {
  capturePrimaryScreen,
  ComputerUseFailure,
  parseKeyChord,
  scaleToScreen,
} from "./WindowsComputer.ts";

describe("scaleToScreen", () => {
  it("maps screenshot pixels onto the primary screen", () => {
    expect(
      scaleToScreen(
        { x: 640, y: 360 },
        { width: 1280, height: 720 },
        {
          originX: 0,
          originY: 0,
          width: 1920,
          height: 1080,
        },
      ),
    ).toEqual({ x: 960, y: 540 });
  });

  it("keeps a screen whose origin is not zero", () => {
    expect(
      scaleToScreen(
        { x: 10, y: 10 },
        { width: 100, height: 100 },
        {
          originX: 1920,
          originY: -100,
          width: 1000,
          height: 500,
        },
      ),
    ).toEqual({ x: 2020, y: -50 });
  });
});

describe("parseKeyChord", () => {
  it("reads a named key and modifiers", () => {
    expect(parseKeyChord("ctrl+alt+p")).toEqual({ modifiers: [0x11, 0x12], key: 80 });
    expect(parseKeyChord("Enter")).toEqual({ modifiers: [], key: 0x0d });
    expect(parseKeyChord("f5")).toEqual({ modifiers: [], key: 0x74 });
  });

  it("rejects an unknown key", () => {
    expect(() => parseKeyChord("ctrl+nope")).toThrow(ComputerUseFailure);
  });
});

describe("capturePrimaryScreen", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "returns a PNG of the primary screen on Windows",
    () =>
      Effect.gen(function* () {
        const shot = yield* capturePrimaryScreen();
        expect(shot.png[0]).toBe(0x89);
        expect(shot.png[1]).toBe(0x50);
        expect(shot.width).toBeGreaterThan(0);
        expect(shot.width).toBeLessThanOrEqual(1280);
        expect(shot.height).toBeGreaterThan(0);
        expect(shot.screen.width).toBeGreaterThanOrEqual(shot.width);
      }),
  );
});
