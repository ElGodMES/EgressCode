import { OrchestratorMcpFailure } from "@egresscode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const callerDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const coordinateNote =
  "x and y are pixels of the last computer_screenshot when imageWidth and imageHeight are that image's size. Omit them to use primary-screen pixels.";

const Screenshot = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
});

export const ComputerScreenshotTool = Tool.make("computer_screenshot", {
  description:
    "Take a PNG of this computer's primary screen. Coordinates you send later are pixels of this image when you pass its width and height. The desktop this server runs on is the only screen. Look before every click.",
  parameters: Schema.Struct({
    display: Schema.optional(
      Schema.Literal("primary").annotate({
        description: "Only the primary screen is captured. Omit this.",
      }),
    ),
  }),
  success: Schema.Struct({
    screenshot: Screenshot,
    originX: Schema.Int,
    originY: Schema.Int,
    physicalWidth: Schema.Int,
    physicalHeight: Schema.Int,
  }),
  failure: OrchestratorMcpFailure,
  dependencies: callerDependencies,
})
  .annotate(Tool.Title, "Screenshot desktop")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const point = {
  x: Schema.Number.annotate({ description: "Horizontal pixel." }),
  y: Schema.Number.annotate({ description: "Vertical pixel." }),
  imageWidth: Schema.optional(
    Schema.Int.annotate({ description: "Width of the screenshot you are aiming at." }),
  ),
  imageHeight: Schema.optional(
    Schema.Int.annotate({ description: "Height of the screenshot you are aiming at." }),
  ),
};

export const ComputerActionToolkit = Toolkit.make(
  Tool.make("computer_click", {
    description: `Click the primary screen. ${coordinateNote} count 2 double-clicks. button is left or right.`,
    parameters: Schema.Struct({
      ...point,
      button: Schema.optional(Schema.Literals(["left", "right"])),
      count: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3)),
      ),
    }),
    success: Schema.Struct({ clicked: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    dependencies: callerDependencies,
  })
    .annotate(Tool.Title, "Click desktop")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("computer_type", {
    description:
      "Type text into whatever window is focused. Click the field first. At most 2000 characters. This can type into any app, including this one.",
    parameters: Schema.Struct({
      text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
    }),
    success: Schema.Struct({ typed: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    dependencies: callerDependencies,
  })
    .annotate(Tool.Title, "Type on desktop")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("computer_key", {
    description:
      "Press a key chord on the focused window. Examples: enter, escape, tab, ctrl+a, ctrl+alt+p, shift+tab, f5. Modifiers are ctrl, alt, shift, and win.",
    parameters: Schema.Struct({
      key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
    }),
    success: Schema.Struct({ pressed: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    dependencies: callerDependencies,
  })
    .annotate(Tool.Title, "Press keys")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("computer_scroll", {
    description: `Scroll the primary screen. Positive ticks scroll up, negative ticks scroll down. ${coordinateNote}`,
    parameters: Schema.Struct({
      ticks: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-30), Schema.isLessThanOrEqualTo(30)),
      x: Schema.optional(Schema.Number),
      y: Schema.optional(Schema.Number),
      imageWidth: Schema.optional(Schema.Int),
      imageHeight: Schema.optional(Schema.Int),
    }),
    success: Schema.Struct({ scrolled: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    dependencies: callerDependencies,
  })
    .annotate(Tool.Title, "Scroll desktop")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

export const ComputerScreenshotToolkit = Toolkit.make(ComputerScreenshotTool);
