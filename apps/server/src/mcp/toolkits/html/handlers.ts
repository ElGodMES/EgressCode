import { OrchestratorMcpFailure } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../../../config.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as ComponentWorkbenchService from "../../../workbench/ComponentWorkbenchService.ts";
import { resolveCallerDelegatedRole } from "../../delegatedRoleLineage.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import {
  ComponentWorkbenchToolkit,
  HtmlPreviewToolkit,
  HtmlRenderToolkit,
  type HtmlToolkit,
} from "./tools.ts";

const INVALID_PAGE_ERRORS = new Set([
  "HtmlRenderFileError",
  "HtmlRenderFileTooLargeError",
  "HtmlRenderImagesNotFoundError",
  "HtmlRenderImageTooLargeError",
  "HtmlRenderPageTooLargeError",
  "HtmlRenderViewportHeightError",
]);

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: INVALID_PAGE_ERRORS.has(error._tag) ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

const toWorkbenchFailure = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "ComponentWorkbenchDeniedError"
        ? "capability_denied"
        : error._tag === "ComponentWorkbenchPathError" ||
            error._tag === "ComponentWorkbenchInputError"
          ? "invalid_request"
          : "orchestration_error",
    message: error.message,
  });

// The server reads the file for the caller, so only a thread that reads files without asking may
// pass a path; a supervised thread passes the HTML its provider already let it read.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  if (input.html !== undefined && input.path === undefined) {
    return { html: input.html } satisfies HtmlRender.HtmlRenderSource;
  }
  if (input.path === undefined || input.html !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  const { limits } = yield* loadCaller();
  if (limits.runtimeMode !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  return { path: input.path } satisfies HtmlRender.HtmlRenderSource;
});

const handlers = {
  // Local-file access limits this host browser to T3-launched agents.
  html_preview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_preview");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const { png, ...preview } = yield* htmlRender
        .preview({ ...source, width: input.width, appearance: input.appearance })
        .pipe(Effect.mapError(toFailure));
      const attachment =
        input.publishAttachment === true
          ? yield* HtmlRender.savePreviewAttachment({
              threadId: thread.threadId,
              title: "HTML preview",
              png,
            }).pipe(Effect.mapError(toFailure))
          : undefined;
      return {
        ...preview,
        ...(attachment === undefined
          ? {}
          : {
              attachmentId: attachment.attachmentId,
              markdownEmbed: attachment.markdownEmbed,
            }),
        screenshot: {
          mimeType: "image/png" as const,
          data: png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
  html_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_render");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const reference = yield* htmlRender
        .publish({ ...source, threadId: thread.threadId, title: input.title, height: input.height })
        .pipe(Effect.mapError(toFailure));
      return {
        htmlRender: reference,
        message:
          "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
      };
    }),
  ),
  component_workbench: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        "component_workbench",
      );
      const caller = yield* loadCaller();
      const role = yield* resolveCallerDelegatedRole(scope, caller.threads, caller.caller);
      const allowWorkspaceExecution =
        caller.limits.runtimeMode === "full-access" && role !== "planner" && role !== "inspector";
      if (
        input.kind === "component" &&
        allowWorkspaceExecution &&
        (input.path === undefined || input.path.trim().length === 0)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pass path when kind is 'component'.",
        });
      }
      const target: ComponentWorkbenchService.ComponentWorkbenchTarget =
        input.kind === "component"
          ? {
              kind: "component",
              filePath: input.path ?? "<component>",
              exportName: input.exportName,
              fixturePath: input.fixturePath,
              props: input.props,
            }
          : {
              kind: "html",
              html: input.html,
              path: input.path,
            };
      const needsWorkspace =
        target.kind === "component" ||
        target.path !== undefined ||
        (input.checkParityPaths?.length ?? 0) > 0;
      const resolvedWorkspaceRoot = yield* threadWorkspaceRoot(thread.threadId);
      if (needsWorkspace && allowWorkspaceExecution && resolvedWorkspaceRoot === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The calling thread does not have an active workspace root.",
        });
      }
      const config = yield* ServerConfig.ServerConfig;
      const attachmentContext = yield* Effect.context<
        ServerConfig.ServerConfig | FileSystem.FileSystem
      >();
      const workbench = yield* ComponentWorkbenchService.ComponentWorkbenchService;
      const result = yield* workbench
        .render({
          threadId: thread.threadId,
          target,
          workspaceRoot: resolvedWorkspaceRoot ?? config.cwd,
          allowWorkspaceExecution,
          title: input.title,
          desktopWidth: input.desktopWidth,
          mobileWidth: input.mobileWidth,
          checkParityPaths: input.checkParityPaths,
          publishAttachment:
            input.publishAttachment === false
              ? false
              : (pub) =>
                  HtmlRender.savePreviewAttachment({
                    threadId: pub.threadId,
                    title: pub.title,
                    png: pub.png,
                  }).pipe(
                    Effect.provideContext(attachmentContext),
                    Effect.mapError(
                      (cause) =>
                        new ComponentWorkbenchService.ComponentWorkbenchStoreError({ cause }),
                    ),
                  ),
        })
        .pipe(Effect.mapError(toWorkbenchFailure));
      return {
        title: result.title,
        kind: result.kind,
        targetLabel: result.targetLabel,
        width: result.width,
        contentHeight: result.contentHeight,
        capturedHeight: result.capturedHeight,
        desktopWidth: result.desktopWidth,
        mobileWidth: result.mobileWidth,
        cells: result.cells,
        telemetry: result.telemetry,
        warnings: result.warnings,
        ...(result.attachment === null
          ? {}
          : {
              attachmentId: result.attachment.attachmentId,
              markdownEmbed: result.attachment.markdownEmbed,
            }),
        screenshot: {
          mimeType: "image/png" as const,
          data: result.pngBase64,
          width: result.width,
          height: result.capturedHeight,
        },
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HtmlToolkit.tools>;

export const layerPreview = McpToolAccess.toLayer(HtmlPreviewToolkit, {
  html_preview: handlers.html_preview,
});

export const layerRender = McpToolAccess.toLayer(HtmlRenderToolkit, {
  html_render: handlers.html_render,
});

export const layerWorkbench = McpToolAccess.toLayer(ComponentWorkbenchToolkit, {
  component_workbench: handlers.component_workbench,
});
