import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  capturePrimaryScreen,
  clickScreen,
  ComputerUseFailure,
  pressKeys,
  scrollScreen,
  typeText,
} from "../../../computerUse/WindowsComputer.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ComputerActionToolkit, ComputerScreenshotToolkit } from "./tools.ts";

const isComputerUseFailure = Schema.is(ComputerUseFailure);
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

const failed = (cause: unknown) =>
  isComputerUseFailure(cause)
    ? new OrchestratorMcpFailure({
        code: cause.message.includes("Windows desktop") ? "capability_denied" : "orchestration_error",
        message: cause.message,
      })
    : isOrchestratorMcpFailure(cause)
      ? cause
      : new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Computer use failed.",
        });

const screenshotHandlers = {
  computer_screenshot: McpToolAccess.readsAsCaller((_input) =>
    Effect.gen(function* () {
      const shot = yield* capturePrimaryScreen();
      return {
        originX: shot.screen.originX,
        originY: shot.screen.originY,
        physicalWidth: shot.screen.width,
        physicalHeight: shot.screen.height,
        screenshot: {
          mimeType: "image/png" as const,
          data: Buffer.from(shot.png).toString("base64"),
          width: shot.width,
          height: shot.height,
        },
      };
    }).pipe(Effect.mapError(failed)),
  ),
} satisfies McpToolAccess.Handlers<typeof ComputerScreenshotToolkit.tools>;

const actionHandlers = {
  computer_click: McpToolAccess.actsAsCaller((input) =>
    clickScreen({
      x: input.x,
      y: input.y,
      ...(input.imageWidth === undefined ? {} : { imageWidth: input.imageWidth }),
      ...(input.imageHeight === undefined ? {} : { imageHeight: input.imageHeight }),
      ...(input.button === undefined ? {} : { button: input.button }),
      ...(input.count === undefined ? {} : { count: input.count }),
    }).pipe(
      Effect.as({ clicked: true }),
      Effect.mapError(failed),
    ),
  ),
  computer_type: McpToolAccess.actsAsCaller((input) =>
    typeText(input.text).pipe(
      Effect.as({ typed: true }),
      Effect.mapError(failed),
    ),
  ),
  computer_key: McpToolAccess.actsAsCaller((input) =>
    pressKeys(input.key).pipe(
      Effect.as({ pressed: true }),
      Effect.mapError(failed),
    ),
  ),
  computer_scroll: McpToolAccess.actsAsCaller((input) =>
    scrollScreen({
      ticks: input.ticks,
      ...(input.x === undefined ? {} : { x: input.x }),
      ...(input.y === undefined ? {} : { y: input.y }),
      ...(input.imageWidth === undefined ? {} : { imageWidth: input.imageWidth }),
      ...(input.imageHeight === undefined ? {} : { imageHeight: input.imageHeight }),
    }).pipe(
      Effect.as({ scrolled: true }),
      Effect.mapError(failed),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof ComputerActionToolkit.tools>;

export const layerScreenshot = McpToolAccess.toLayer(ComputerScreenshotToolkit, screenshotHandlers);
export const layerActions = McpToolAccess.toLayer(ComputerActionToolkit, actionHandlers);
