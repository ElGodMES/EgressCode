import { OrchestratorMcpFailure } from "@egresscode/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_LAYOUT_GUIDE,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MIN_HEIGHT,
  HTML_RENDER_THEME_GUIDE,
  HTML_RENDER_TOOL_NAME,
} from "@egresscode/shared/htmlRender";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ComponentWorkbenchService from "../../../workbench/ComponentWorkbenchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const Html = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512_000)).annotate({
  description: "Inline HTML.",
});

const HtmlPath = Schema.String.annotate({
  description: "Absolute .html file path.",
});

const ScreenshotSchema = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
});

const PAGE_RULES =
  "Self-contained: inline <style> and <script>. Local images as absolute paths are inlined. Remote URLs load as-is.";

export const HtmlPreviewTool = Tool.make("html_preview", {
  description: `Check an HTML page before html_render. Returns PNG, contentHeight, and console output. ${PAGE_RULES} Theme and layout rules are in html_render.`,
  parameters: Schema.Struct({
    path: Schema.optional(HtmlPath),
    html: Schema.optional(Html),
    width: Schema.optional(
      Schema.Int.annotate({
        description: `CSS pixels, 240 to 1600. Default ${HTML_RENDER_COLUMN_WIDTH}. Use about 390 for phones.`,
      }),
    ),
    appearance: Schema.optional(
      Schema.Literals(["dark", "light"]).annotate({
        description: "Default dark.",
      }),
    ),
    publishAttachment: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    width: Schema.Int,
    contentHeight: Schema.Int,
    capturedHeight: Schema.Int,
    consoleMessages: Schema.Array(
      Schema.Struct({
        level: Schema.Literals(["log", "info", "warning", "error"]),
        text: Schema.String,
      }),
    ),
    missingImages: Schema.optional(Schema.Array(Schema.String)),
    attachmentId: Schema.optionalKey(Schema.String),
    markdownEmbed: Schema.optionalKey(Schema.String),
    screenshot: ScreenshotSchema,
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HtmlRender.HtmlRender,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
  ],
})
  .annotate(Tool.Title, "Preview HTML")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// This affects only the caller's thread, not its workspace, so read-only sandboxes and plan mode may use it.
const HtmlRenderTool = Tool.make(HTML_RENDER_TOOL_NAME, {
  description: `Show a finished HTML page (chart, diagram, mockup) inline in this thread, above your final reply. Do not announce or restate the page. Frame fits height to ${HTML_RENDER_MAX_FIT_HEIGHT}px. On mobile, content past the given height scrolls. ${HTML_RENDER_LAYOUT_GUIDE} ${HTML_RENDER_THEME_GUIDE}`,
  parameters: Schema.Struct({
    path: Schema.optional(HtmlPath),
    html: Schema.optional(Html),
    title: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH),
    ),
    height: Schema.Int.annotate({
      description: `Frame height in CSS pixels, ${HTML_RENDER_MIN_HEIGHT} to ${HTML_RENDER_MAX_HEIGHT}. Use the contentHeight from html_preview.`,
    }),
  }),
  success: Schema.Struct({
    htmlRender: Schema.Struct({
      attachmentId: Schema.String,
      title: Schema.String,
      height: Schema.Number,
      heights: Schema.optional(Schema.Array(Schema.Tuple([Schema.Int, Schema.Int]))),
    }),
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HtmlRender.HtmlRender,
  ],
})
  .annotate(Tool.Title, "Render HTML")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorkbenchGateStatusSchema = Schema.Literals(["pass", "warn", "fail", "unavailable", "na"]);

const WorkbenchGateSchema = Schema.Struct({
  status: WorkbenchGateStatusSchema,
  summary: Schema.String,
});

const WorkbenchFindingSchema = Schema.Struct({
  file: Schema.String,
  line: Schema.NullOr(Schema.Number),
  column: Schema.NullOr(Schema.Number),
  rule: Schema.String,
  severity: Schema.Literals(["error", "warning"]),
  message: Schema.String,
});

export const ComponentWorkbenchTool = Tool.make("component_workbench", {
  description:
    "Render inline HTML or a React component across 2x2 light/dark desktop/mobile cells with design, compiler, surface, and i18n checks.",
  parameters: Schema.Struct({
    kind: Schema.Literals(["html", "component"]),
    html: Schema.optionalKey(Html),
    path: Schema.optionalKey(
      Schema.String.annotate({
        description: "Workspace HTML or component file path.",
      }),
    ),
    exportName: Schema.optionalKey(Schema.String),
    fixturePath: Schema.optionalKey(Schema.String),
    props: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    title: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH)),
    ),
    desktopWidth: Schema.optionalKey(Schema.Int),
    mobileWidth: Schema.optionalKey(Schema.Int),
    publishAttachment: Schema.optionalKey(Schema.Boolean),
    checkParityPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    title: Schema.String,
    kind: Schema.Literals(["html", "component"]),
    targetLabel: Schema.String,
    width: Schema.Int,
    contentHeight: Schema.Int,
    capturedHeight: Schema.Int,
    desktopWidth: Schema.Int,
    mobileWidth: Schema.Int,
    cells: Schema.Array(
      Schema.Struct({
        id: Schema.Literals(["light-desktop", "light-mobile", "dark-desktop", "dark-mobile"]),
        theme: Schema.Literals(["light", "dark"]),
        surface: Schema.Literals(["desktop", "mobile"]),
        viewportWidth: Schema.Int,
        contentHeight: Schema.NullOr(Schema.Int),
        overflowPx: Schema.Number,
      }),
    ),
    telemetry: Schema.Struct({
      design: Schema.Struct({
        status: WorkbenchGateStatusSchema,
        summary: Schema.String,
        findings: Schema.Array(WorkbenchFindingSchema),
      }),
      compiler: Schema.Struct({
        status: WorkbenchGateStatusSchema,
        summary: Schema.String,
        diagnostics: Schema.Array(
          Schema.Struct({
            message: Schema.String,
            codeframe: Schema.NullOr(Schema.String),
          }),
        ),
      }),
      surfaces: Schema.Struct({
        web: WorkbenchGateSchema,
        desktop: WorkbenchGateSchema,
        mobile: WorkbenchGateSchema,
        i18n: WorkbenchGateSchema,
      }),
      consoleErrors: Schema.Int,
      overflowCells: Schema.Int,
    }),
    warnings: Schema.Array(Schema.String),
    attachmentId: Schema.optionalKey(Schema.String),
    markdownEmbed: Schema.optionalKey(Schema.String),
    screenshot: ScreenshotSchema,
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    ComponentWorkbenchService.ComponentWorkbenchService,
  ],
})
  .annotate(Tool.Title, "Component workbench")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const HtmlPreviewToolkit = Toolkit.make(HtmlPreviewTool);

export const HtmlRenderToolkit = Toolkit.make(HtmlRenderTool);

export const ComponentWorkbenchToolkit = Toolkit.make(ComponentWorkbenchTool);

export const HtmlToolkit = Toolkit.make(HtmlPreviewTool, HtmlRenderTool, ComponentWorkbenchTool);
