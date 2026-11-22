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

const WorkspaceRoot = Schema.optional(
  Schema.String.check(Schema.isMaxLength(1_000)).annotate({
    description: "Allowed absolute workspace root (optional).",
  }),
);

const WorkspacePath = Schema.optional(
  Schema.String.check(Schema.isMaxLength(1_000)).annotate({
    description: 'Relative path inside root (default ".").',
  }),
);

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
    description:
      "Indented workspace tree with byte sizes. Honors .gitignore/.ignore and .git; cached until workspace changes (`refresh` rebuilds). No-arg call lists allowed `roots` when multiple exist. Read-only.",
    parameters: {
      root: WorkspaceRoot,
      path: WorkspacePath,
      depth: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8)).annotate({
          description: "Max tree depth (default 4).",
        }),
      ),
      refresh: Schema.optional(
        Schema.Boolean.annotate({
          description: "Rebuild cached tree.",
        }),
      ),
    },
    success: Schema.String,
  }),
  workspaceTool("ec_ws_search", {
    title: "Search workspace contents",
    description:
      "Ripgrep-style workspace content search (max 50 hits/page; exact match totals; paginate with `offset` or `cursor` (`next_cursor`); smart-case unless `case_sensitive`; `literal` disables regex; `glob` filters files). Read-only.",
    parameters: {
      query: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
          description: "Regex or literal query.",
        }),
      ),
      pattern: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
      glob: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
          description: "File glob (`**`, `*`, `?`, `{a,b}`).",
        }),
      ),
      limit: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)).annotate(
          {
            description: "Max hits (default 50).",
          },
        ),
      ),
      offset: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: "Zero-based match offset for pagination.",
        }),
      ),
      cursor: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
          description:
            "Opaque pagination cursor from a previous truncated ec_ws_search header (next_cursor).",
        }),
      ),
      root: WorkspaceRoot,
      path: WorkspacePath,
      literal: Schema.optional(
        Schema.Boolean.annotate({
          description: "Literal string match.",
        }),
      ),
      case_sensitive: Schema.optional(
        Schema.Boolean.annotate({
          description: "Force case sensitivity (omit for smart-case).",
        }),
      ),
      caseSensitive: Schema.optional(Schema.Boolean),
      context_lines: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(5)).annotate({
          description: "Context lines before/after each hit (default 0).",
        }),
      ),
      contextLines: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(5)),
      ),
    },
    success: Schema.String,
  }).annotate(UnadvertisedAliases, new Set(["pattern", "caseSensitive", "contextLines"])),
  workspaceTool("ec_ws_symbols", {
    title: "Find symbol definitions and references",
    description:
      "Rust/TypeScript definitions, references, and workspace imports/re-exports. Ranks exact, prefix, and token matches. Other languages use text search when `name` is set.",
    parameters: {
      name: Schema.optional(
        Schema.String.check(Schema.isMaxLength(256)).annotate({
          description: "Symbol or sub-token query (omit to list definitions).",
        }),
      ),
      root: WorkspaceRoot,
      path: WorkspacePath,
      kind: Schema.optional(
        Schema.Literals(["definition", "reference", "all"]).annotate({
          description: "Filter kind (default all).",
        }),
      ),
      diagnostics: Schema.optional(
        Schema.Boolean.annotate({ description: "Include tsgo/cargo diagnostics." }),
      ),
      include_diagnostics: Schema.optional(Schema.Boolean),
      includeDiagnostics: Schema.optional(Schema.Boolean),
    },
    success: Schema.String,
  }).annotate(UnadvertisedAliases, new Set(["include_diagnostics", "includeDiagnostics"])),
  workspaceTool("ec_ws_read", {
    title: "Read workspace file slices",
    description:
      "Read bounded workspace file slice(s). Pass top-level `path` or `reads` (1-8 slices in one call; 8 MiB source / 64 KiB batch output caps), not both. Defaults to 200 lines (max 500). The `<line>| ` prefix is display only. Omit it from ec_ws_replace old/new. Read-only.",
    parameters: {
      root: WorkspaceRoot,
      path: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)).annotate({
          description: "Relative file path (single read).",
        }),
      ),
      start_line: PositiveLine.annotate({ description: "1-based start line (default 1)." }),
      startLine: PositiveLine,
      StartLine: PositiveLine,
      end_line: PositiveLine.annotate({ description: "1-based inclusive end line." }),
      endLine: PositiveLine,
      EndLine: PositiveLine,
      max_lines: MaxReadLines.annotate({ description: "Line cap (default 200, max 500)." }),
      maxLines: MaxReadLines,
      MaxLines: MaxReadLines,
      reads: Schema.optional(
        Schema.Array(ReadSlice).annotate({
          description: "1-8 ordered file slices (same range fields; shared `root`).",
        }),
      ),
    },
    success: Schema.String,
  }).annotate(
    UnadvertisedAliases,
    new Set(["startLine", "StartLine", "endLine", "EndLine", "maxLines", "MaxLines"]),
  ),
  workspaceTool("ec_ws_replace", {
    title: "Replace text on one line of a workspace file",
    mutation: true,
    description:
      "Replace one literal, case-sensitive `old` with `new` on 1-based `line` (must occur once; no newlines; empty `new` deletes; omit `<line>| ` display prefixes). Preserves line endings, trailing newline, and UTF-8 BOM. Serialized per server; fails if file changed externally. `old === new` validates without writing.",
    parameters: {
      root: WorkspaceRoot,
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)).annotate({
        description: "Relative file path to edit.",
      }),
      line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "1-based line number.",
      }),
      old: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)).annotate({
        description: "Literal unique text on `line` (no newline).",
      }),
      new: Schema.String.check(Schema.isMaxLength(2_000)).annotate({
        description: "Replacement text (empty deletes; no newline).",
      }),
    },
    success: Schema.String,
  }),
  workspaceTool("ec_ws_recent", {
    title: "List recently changed workspace files",
    description:
      "Files touched by the last N non-merge git commits (default 20, max 200) with committer ISO timestamps. Read-only; non-repo returns empty.",
    parameters: {
      root: WorkspaceRoot,
      commits: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(200),
        ).annotate({ description: "Commits to scan (default 20)." }),
      ),
    },
    success: Schema.String,
  }),
  workspaceTool("ec_diff", {
    title: "Show workspace git diff",
    description:
      "Workspace git diff (working tree, staged, or baseRef). Paginates via cursor/maxLines. Read-only.",
    parameters: {
      root: WorkspaceRoot,
      paths: Schema.optional(
        Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)))
          .check(Schema.isMaxLength(200))
          .annotate({ description: "Relative paths (max 200)." }),
      ),
      baseRef: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
          description: "Base git ref/SHA (not with staged).",
        }),
      ),
      baseSha: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
      staged: Schema.optional(Schema.Boolean.annotate({ description: "Staged changes only." })),
      statOnly: Schema.optional(
        Schema.Boolean.annotate({ description: "Show --stat summary only." }),
      ),
      cursor: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
          description: "Pagination cursor (next_cursor).",
        }),
      ),
      maxLines: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(500),
        ).annotate({ description: "Max lines (default 200, max 500)." }),
      ),
    },
    success: Schema.String,
  }).annotate(UnadvertisedAliases, new Set(["baseSha"])),
);
