import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { SurfaceViewService } from "../../../surface/SurfaceViewService.ts";
import { TerminalManager } from "../../../terminal/Manager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SurfaceToolkit } from "./tools.ts";

const unavailable = { state: "unavailable" } as const;

export const canUseSurfaceTools = (
  caller: McpInvocationContext.McpInvocationScope | undefined,
): caller is McpInvocationContext.McpThreadInvocationScope =>
  caller?.thread !== undefined &&
  caller.client === undefined &&
  caller.capabilities.has("orchestration");

export const layer = McpToolAccess.toLayer(SurfaceToolkit, {
  surface_status: McpToolAccess.readsAsCaller(
    Effect.fn("SurfaceToolkit.surfaceStatus")(function* () {
      const caller = yield* McpInvocationContext.McpInvocationContext;
      if (!canUseSurfaceTools(caller)) return unavailable;
      const surface = yield* SurfaceViewService;
      return yield* surface.readStatus(caller);
    }),
  ),
  terminal_read: McpToolAccess.readsAsCaller(
    Effect.fn("SurfaceToolkit.terminalRead")(function* (
      input: typeof SurfaceToolkit.tools.terminal_read.parametersSchema.Type,
    ) {
      const caller = yield* McpInvocationContext.McpInvocationContext;
      if (!canUseSurfaceTools(caller)) return unavailable;
      const surface = yield* SurfaceViewService;
      const grant = yield* surface.resolveTerminalGrant(caller, input.terminalId);
      if (grant === undefined) return unavailable;

      const terminal = yield* TerminalManager;
      const tail = yield* terminal.readTail({
        threadId: caller.thread.threadId,
        terminalId: grant.terminalId,
        ...(input.lines === undefined ? {} : { lines: input.lines }),
      });
      if (Option.isNone(tail) || !(yield* surface.isTerminalGrantCurrent(caller, grant))) {
        return unavailable;
      }
      return { state: "ok" as const, terminalId: grant.terminalId, ...tail.value };
    }),
  ),
});
