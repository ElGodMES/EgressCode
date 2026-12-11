import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { DeviceHostId } from "./device.ts";
import { IssueTrackerKind } from "./issue.ts";
import { PreviewTabId } from "./preview.ts";
import { TerminalOpenInput } from "./terminal.ts";

const Identifier = TrimmedNonEmptyString.check(Schema.makeFilter((value) => value.length <= 256));
const Generation = Identifier;
const normalizeSeparators = (path: string) => path.replaceAll("\\", "/");
const RelativePath = Schema.String.check(
  Schema.makeFilter(
    (path) =>
      path.length > 0 &&
      path.length <= 4096 &&
      !path.startsWith("/") &&
      !/^[a-z]:/i.test(path) &&
      !/\p{Cc}/u.test(path) &&
      !path.split("/").includes(".."),
  ),
);
export const SurfaceRelativePath = Schema.String.pipe(
  Schema.decodeTo(
    RelativePath,
    SchemaTransformation.transform({
      decode: normalizeSeparators,
      encode: normalizeSeparators,
    }),
  ),
);
export type SurfaceRelativePath = typeof SurfaceRelativePath.Type;

export const SurfaceLineRange = Schema.Struct({ start: PositiveInt, end: PositiveInt }).check(
  Schema.makeFilter(({ start, end }) => end >= start),
);
export type SurfaceLineRange = typeof SurfaceLineRange.Type;

const pathField = Schema.optionalKey(SurfaceRelativePath);
const baseRefField = Schema.optionalKey(Identifier);

export const SurfaceDiffSelection = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("branch"), baseRef: baseRefField, path: pathField }),
  Schema.Struct({ kind: Schema.Literal("unstaged"), path: pathField }),
  Schema.Struct({
    kind: Schema.Literal("commit"),
    sha: Identifier,
    baseRef: baseRefField,
    path: pathField,
  }),
  Schema.Struct({ kind: Schema.Literal("turn"), turnId: RunId, path: pathField }),
  Schema.Struct({ kind: Schema.Literal("tool-call"), itemId: TurnItemId, path: pathField }),
  Schema.Struct({
    kind: Schema.Literal("task-pin"),
    checklistItemId: Identifier,
    receiptId: Schema.optionalKey(Identifier),
    path: pathField,
  }),
]);
export type SurfaceDiffSelection = typeof SurfaceDiffSelection.Type;

export const SurfaceViewTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("preview"), tabId: Schema.optionalKey(PreviewTabId) }),
  Schema.Struct({
    kind: Schema.Literal("terminal"),
    terminalId: Schema.optionalKey(TerminalOpenInput.fields.terminalId),
    outputShared: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("files"), path: pathField }),
  Schema.Struct({
    kind: Schema.Literal("file"),
    path: pathField,
    lines: Schema.optionalKey(SurfaceLineRange),
  }),
  Schema.Struct({
    kind: Schema.Literal("diff"),
    selection: Schema.optionalKey(SurfaceDiffSelection),
  }),
  Schema.Struct({
    kind: Schema.Literal("pull-request"),
    reference: Schema.optionalKey(
      Schema.Struct({
        projectId: ProjectId,
        host: Schema.optionalKey(Identifier),
        repository: Identifier,
        number: PositiveInt,
      }),
    ),
    tab: Schema.optionalKey(Schema.Literals(["summary", "guide", "timeline", "code"])),
  }),
  Schema.Struct({ kind: Schema.Literal("pull-requests") }),
  Schema.Struct({
    kind: Schema.Literal("issue"),
    reference: Schema.optionalKey(
      Schema.Struct({
        projectId: ProjectId,
        tracker: IssueTrackerKind,
        host: Schema.optionalKey(Identifier),
        scope: Identifier,
        key: Identifier,
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("device"),
    target: Schema.optionalKey(Schema.Struct({ hostId: DeviceHostId, deviceId: Identifier })),
  }),
  Schema.Struct({ kind: Schema.Literal("side-chat") }),
]);
export type SurfaceViewTarget = typeof SurfaceViewTarget.Type;

export const SurfaceView = Schema.Union([
  Schema.Struct({ state: Schema.Literal("closed") }),
  Schema.Struct({ state: Schema.Literal("open"), active: Schema.NullOr(SurfaceViewTarget) }),
]);
export type SurfaceView = typeof SurfaceView.Type;

export const SurfaceStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("unavailable") }),
  SurfaceView,
]);
export type SurfaceStatus = typeof SurfaceStatus.Type;

export const SurfaceReportInput = Schema.Union([
  Schema.Struct({
    threadId: ThreadId,
    action: Schema.Literal("claim"),
    expectedGeneration: Schema.NullOr(Generation),
    view: SurfaceView,
  }),
  Schema.Struct({
    threadId: ThreadId,
    action: Schema.Literal("update"),
    generation: Generation,
    sequence: PositiveInt,
    view: SurfaceView,
  }),
]);
export type SurfaceReportInput = typeof SurfaceReportInput.Type;

export const SurfaceReportResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("accepted"), generation: Generation }),
  Schema.Struct({ status: Schema.Literal("conflict") }),
]);
export type SurfaceReportResult = typeof SurfaceReportResult.Type;

export const SurfaceClearInput = Schema.Struct({ threadId: ThreadId, generation: Generation });
export type SurfaceClearInput = typeof SurfaceClearInput.Type;

export const SurfaceClearResult = Schema.Struct({ cleared: Schema.Boolean });
export type SurfaceClearResult = typeof SurfaceClearResult.Type;

export const SubscribeSurfaceSharingInput = Schema.Struct({ threadId: ThreadId });
export type SubscribeSurfaceSharingInput = typeof SubscribeSurfaceSharingInput.Type;

export const SurfaceSharingState = Schema.Union([
  Schema.Struct({ owner: Schema.Literal("none"), generation: Schema.Null }),
  Schema.Struct({ owner: Schema.Literal("self"), generation: Generation }),
  Schema.Struct({ owner: Schema.Literal("other"), generation: Generation }),
]);
export type SurfaceSharingState = typeof SurfaceSharingState.Type;
