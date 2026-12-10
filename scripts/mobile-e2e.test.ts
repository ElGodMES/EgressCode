import { expect, it } from "@effect/vitest";

import { selectMobileE2ePoses } from "./mobile-e2e.ts";
import { POSES } from "./mobile-e2e/poses.ts";

it("rejects Android even if iOS is also requested", () => {
  expect(() => selectMobileE2ePoses(["--platform", "android"])).toThrow(/only ios is supported/i);
  expect(() => selectMobileE2ePoses(["--platform", "ios", "--platform", "android"])).toThrow(
    /only ios is supported/i,
  );
});

it.each([
  { args: ["--platform=android"], value: "android" },
  { args: ["--platform="], value: "missing" },
  { args: ["--platform"], value: "missing" },
  { args: ["--platform", "--no-review"], value: "--no-review" },
  { args: ["--platform=-ios"], value: "-ios" },
])("rejects malformed platforms in $args", ({ args, value }) => {
  expect(() => selectMobileE2ePoses(args)).toThrow(
    `Invalid --platform value (${value}). Only iOS is supported.`,
  );
});

it.each([
  { args: ["--pose"] },
  { args: ["--pose="] },
  { args: ["--pose", "--no-review"] },
  { args: ["--pose", "--platform", "ios"] },
  { args: ["--pose=-phone"] },
])("rejects missing pose values in $args", ({ args }) => {
  expect(() => selectMobileE2ePoses(args)).toThrow("Missing value for --pose. Run with --list.");
});

it("accepts equals syntax for iOS and explicitly selected poses", () => {
  const pending = POSES.find((pose) => pose.pending)!;
  expect(selectMobileE2ePoses(["--platform=ios", `--pose=${pending.id}`]).poses).toEqual([pending]);
});

it.each([{ args: ["--concurrency", "3"] }, { args: ["--concurrency=3"] }])(
  "accepts concurrency in $args alongside pose selection",
  ({ args }) => {
    const pending = POSES.find((pose) => pose.pending)!;
    expect(selectMobileE2ePoses([...args, "--pose", pending.id])).toEqual({
      list: false,
      poses: [pending],
      concurrency: 3,
    });
  },
);

it("rejects an empty default selection", () => {
  const pending = POSES.filter((pose) => pose.pending);
  expect(pending.length).toBeGreaterThan(0);
  expect(() => selectMobileE2ePoses([], pending)).toThrow(/no mobile e2e poses selected/i);
});

it.each([{ args: ["--list"] }, { args: ["--list", "--platform=ios"] }])(
  "lists a pending-only catalog with $args",
  ({ args }) => {
    const pending = POSES.filter((pose) => pose.pending);
    expect(selectMobileE2ePoses(args, pending)).toEqual({
      list: true,
      poses: pending,
      concurrency: undefined,
    });
  },
);

it("lists an empty catalog", () => {
  expect(selectMobileE2ePoses(["--list"], [])).toEqual({
    list: true,
    poses: [],
    concurrency: undefined,
  });
});

it.each([
  {
    args: ["--list", "--platform=android"],
    error: "Invalid --platform value (android). Only iOS is supported.",
  },
  {
    args: ["--list", "--platform"],
    error: "Invalid --platform value (missing). Only iOS is supported.",
  },
  { args: ["--list", "--pose"], error: "Missing value for --pose. Run with --list." },
  { args: ["--list", "--pose=missing-pose"], error: "Unknown pose missing-pose. Run with --list." },
  {
    args: ["--list", "--concurrency=0"],
    error: "Invalid --concurrency value. Use a positive integer.",
  },
])("validates $args when listing a pending-only catalog", ({ args, error }) => {
  const pending = POSES.filter((pose) => pose.pending);
  expect(() => selectMobileE2ePoses(args, pending)).toThrow(error);
});

it.each([
  {
    args: ["--platform", "--list"],
    error: "Invalid --platform value (--list). Only iOS is supported.",
  },
  { args: ["--pose", "--list"], error: "Missing value for --pose. Run with --list." },
  {
    args: ["--concurrency", "--list"],
    error: "Invalid --concurrency value. Use a positive integer.",
  },
])("rejects --list used as a flag value in $args", ({ args, error }) => {
  expect(() => selectMobileE2ePoses(args)).toThrow(error);
});

it("defaults to the non-pending iOS poses", () => {
  const defaults = POSES.filter((pose) => !pose.pending);
  expect(defaults.length).toBeGreaterThan(0);
  expect(selectMobileE2ePoses([]).poses).toEqual(defaults);
  expect(selectMobileE2ePoses(["--platform", "ios"]).poses).toEqual(defaults);
});

it("allows explicitly selected pending poses on iOS", () => {
  const pending = POSES.find((pose) => pose.pending)!;
  expect(selectMobileE2ePoses(["--platform", "ios", "--pose", pending.id]).poses).toEqual([
    pending,
  ]);
});
