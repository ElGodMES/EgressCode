import { OrchestratorMcpFailure } from "@egresscode/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "../../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../../workspace/WorkspaceFileSystem.ts";
import { UnadvertisedAliases } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
  ServerSettings.ServerSettingsService,
  FileSystem.FileSystem,
  Path.Path,
  VcsProcess.VcsProcess,
  WorkspaceEntries.WorkspaceEntries,
  WorkspaceFileSystem.WorkspaceFileSystem,
];

const WorkspaceRoot = Schema.optional(Schema.String.check(Schema.isMaxLength(1_000)));

const WorkspacePath = Schema.optional(Schema.String.check(Schema.isMaxLength(1_000)));

const PositiveLine = Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)));
const MaxReadLines = Schema.optional(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)),
);

const ReadSlice = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
  start_line: PositiveLine,
  startLine: PositiveLine,
  StartLine: PositiveLine,
  end_line: PositiveLine,
  endLine: PositiveLine,
  EndLine: PositiveLine,
  max_lines: MaxReadLines,
  maxLines: MaxReadLines,
  MaxLines: MaxReadLines,
});

const workspaceTool = <
  const Name extends string,
  Fields extends Schema.Struct.Fields,
  Success extends Schema.Top,
>(
  name: Name,
  options: {
    readonly description: string;
    readonly parameters: Fields;
    readonly success: Success;
    readonly title: string;
    readonly mutation?: boolean;
  },
) =>
  Tool.make(name, {
    description: options.description,
    parameters: Schema.Struct(options.parameters),
    success: options.success,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, options.title)
    .annotate(Tool.Readonly, options.mutation !== true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, options.mutation !== true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const WorkspaceToolkit = Toolkit.make(
  workspaceTool("ec_ws_map", {
    title: "Map the workspace tree",
    description: "Workspace tree; `refresh` rebuilds.",
    parameters: {
      root: WorkspaceRoot,
      path: WorkspacePath,
      depth: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8)),
      ),
      refresh: Schema.optional(Schema.Boolean),
    },
    success: Schema.String,
  }),
  workspaceTool("ec_ws_search", {
    title: "Search workspace contents",
    description: "Search workspace contents.",
    parameters: {
      query: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
      pattern: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
      glob: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
      limit: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)),
      ),
      offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
      root: WorkspaceRoot,
      path: WorkspacePath,
      literal: Schema.optional(Schema.Boolean),
      case_sensitive: Schema.optional(Schema.Boolean),
      caseSensitive: Schema.optional(Schema.Boolean),
      context_lines: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(5)),
      ),
      contextLines: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(5)),
      ),
    },
    success: Schema.String,
  }).annotate(UnadvertisedAliases, new Set(["pattern", "caseSensitive", "contextLines"])),
  workspaceTool("ec_ws_symbols", {
    title: "Find symbol definitions and references",
    description: "Rust/TS symbols; else text search.",
    parameters: {
      name: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
      root: WorkspaceRoot,
      path: WorkspacePath,
      kind: Schema.optional(Schema.Literals(["definition", "reference", "all"])),
      diagnostics: Schema.optional(Schema.Boolean),
      include_diagnostics: Schema.optional(Schema.Boolean),
      includeDiagnostics: Schema.optional(Schema.Boolean),
    },
    success: Schema.String,
  }).annotate(UnadvertisedAliases, new Set(["include_diagnostics", "includeDiagnostics"])),
  workspaceTool("ec_ws_read", {
    title: "Read workspace file slices",
    description: "Read file slices; `<line>| ` prefix is display only (omit in ec_ws_replace).",
    parameters: {
      root: WorkspaceRoot,
      path: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000))),
      start_line: PositiveLine,
      startLine: PositiveLine,
      StartLine: PositiveLine,
      end_line: PositiveLine,
      endLine: PositiveLine,
      EndLine: PositiveLine,
      max_lines: MaxReadLines,
      maxLines: MaxReadLines,
      MaxLines: MaxReadLines,
      reads: Schema.optional(Schema.Array(ReadSlice)),
    },
    success: Schema.String,
  }).annotate(
    UnadvertisedAliases,
    new Set(["startLine", "StartLine", "endLine", "EndLine", "maxLines", "MaxLines"]),
  ),
  workspaceTool("ec_ws_replace", {
    title: "Replace text on one line of a workspace file",
    mutation: true,
    description: "Replace `old`→`new` on unique 1-based `line`.",
    parameters: {
      root: WorkspaceRoot,
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
      line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      old: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_OLD_CHARS, {
          message: WorkspaceFileSystem.WORKSPACE_REPLACE_OLD_MAX_LENGTH_MESSAGE,
        }),
      ),
      new: Schema.String.check(
        Schema.isMaxLength(WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_NEW_CHARS, {
          message: WorkspaceFileSystem.WORKSPACE_REPLACE_NEW_MAX_LENGTH_MESSAGE,
        }),
      ),
    },
    success: Schema.String,
  }),
  workspaceTool("ec_ws_recent", {
    title: "List recently changed workspace files",
    description: "Files in last N non-merge commits.",
    parameters: {
      root: WorkspaceRoot,
      commits: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)),
      ),
    },
    success: Schema.String,
  }),
  workspaceTool("ec_diff", {
    title: "Show workspace git diff",
    description: "Workspace git diff.",
    parameters: {
      root: WorkspaceRoot,
      paths: Schema.optional(
        Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000))).check(
          Schema.isMaxLength(200),
        ),
      ),
      baseRef: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
      baseSha: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
      staged: Schema.optional(Schema.Boolean),
      statOnly: Schema.optional(Schema.Boolean),
      cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
      maxLines: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)),
      ),
    },
    success: Schema.String,
  }).annotate(UnadvertisedAliases, new Set(["baseSha"])),
);
