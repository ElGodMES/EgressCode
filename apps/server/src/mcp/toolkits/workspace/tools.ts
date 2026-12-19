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
import { MAX_BATCH_READ_SLICES, MAX_DIFF_MAX_LINES, MAX_READ_LINES } from "./limits.ts";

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
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_READ_LINES)),
);
const ReadSymbol = Schema.optional(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
);
const ReadContextLines = Schema.optional(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(20)),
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
  symbol: ReadSymbol,
  context_lines: ReadContextLines,
  contextLines: ReadContextLines,
  force: Schema.optional(Schema.Boolean),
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
    title: "Workspace tree",
    description: "Tree by path/depth/cursor.",
    parameters: {
      root: WorkspaceRoot,
      path: WorkspacePath,
      depth: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8)),
      ),
      refresh: Schema.optional(Schema.Boolean),
      cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16))),
    },
    success: Schema.String,
  }),
  workspaceTool("ec_ws_search", {
    title: "Search workspace",
    description: "Text regex/literal; files_only: count.",
    parameters: {
      files_only: Schema.optional(Schema.Boolean),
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
    title: "Workspace symbols",
    description: "TS/Rust defs/refs. exact: name + aliases.",
    parameters: {
      name: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
      root: WorkspaceRoot,
      path: WorkspacePath,
      kind: Schema.optional(Schema.Literals(["definition", "reference", "all"])),
      exact: Schema.optional(Schema.Boolean),
      diagnostics: Schema.optional(Schema.Boolean),
      include_diagnostics: Schema.optional(Schema.Boolean),
      includeDiagnostics: Schema.optional(Schema.Boolean),
    },
    success: Schema.String,
  }).annotate(UnadvertisedAliases, new Set(["include_diagnostics", "includeDiagnostics"])),
  workspaceTool("ec_ws_read", {
    title: "Read slices",
    description: "Text 1-based(<=12 reads,<=1500/slice,200 def,<=4500 batch);no img/bin,fail fast",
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
      symbol: ReadSymbol,
      context_lines: ReadContextLines,
      contextLines: ReadContextLines,
      force: Schema.optional(Schema.Boolean),
      reads: Schema.optional(
        Schema.Array(ReadSlice).check(Schema.isMaxLength(MAX_BATCH_READ_SLICES)),
      ),
    },
    success: Schema.String,
  }).annotate(
    UnadvertisedAliases,
    new Set([
      "startLine",
      "StartLine",
      "endLine",
      "EndLine",
      "maxLines",
      "MaxLines",
      "contextLines",
    ]),
  ),
  workspaceTool("ec_ws_replace", {
    title: "Replace text",
    mutation: true,
    description:
      "Text(no bin); empty old: create-only,existing parent. Echoes exact hunk(<=60,+/-3); do not call ec_ws_read/ec_diff to re-verify echoed lines; use ec_diff(statOnly:true) for final scope.",
    parameters: {
      root: WorkspaceRoot,
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
      line: PositiveLine,
      old: Schema.String.check(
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
    title: "Recent files",
    description: "Recent git files.",
    parameters: {
      root: WorkspaceRoot,
      commits: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)),
      ),
    },
    success: Schema.String,
  }),
  workspaceTool("ec_diff", {
    title: "Git diff",
    description: "Git required; diff/receiptId(non-git: auth native)",
    parameters: {
      root: WorkspaceRoot,
      paths: Schema.optional(
        Schema.Array(Schema.String.check(Schema.isMaxLength(1_000))).check(Schema.isMaxLength(200)),
      ),
      baseRef: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
      baseSha: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
      receiptId: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
      ),
      staged: Schema.optional(Schema.Boolean),
      statOnly: Schema.optional(Schema.Boolean),
      force: Schema.optional(Schema.Boolean),
      cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
      maxLines: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(MAX_DIFF_MAX_LINES),
        ),
      ),
    },
    success: Schema.String,
  }).annotate(UnadvertisedAliases, new Set(["baseSha"])),
);
