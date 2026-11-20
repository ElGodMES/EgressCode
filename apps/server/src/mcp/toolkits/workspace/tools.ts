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
    description:
      "Optional absolute workspace folder from the allow-list. When set, `path` is relative to this root instead of the default workspace.",
  }),
);

const WorkspacePath = Schema.optional(
  Schema.String.check(Schema.isMaxLength(1_000)).annotate({
    description:
      'File or directory relative to the selected workspace root (default "."). With `root`, paths are relative to that allowed folder. Paths outside the selected root are rejected.',
  }),
);

const SearchHit = Schema.Struct({
  file: Schema.String.annotate({ description: "Workspace-relative path of the match." }),
  line: Schema.Int.annotate({ description: "1-based line number of the match." }),
  column: Schema.Int.annotate({ description: "1-based character column of the match." }),
  context: Schema.String.annotate({ description: "The full source line containing the match." }),
  language: Schema.String.annotate({ description: "Detected language of the file." }),
});

const WorkspaceScanTelemetry = {
  durationMs: Schema.Int.annotate({
    description: "Monotonic elapsed time for the tool invocation, in milliseconds.",
  }),
  walkDurationMs: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Time spent enumerating files before content scan, when a directory walk ran.",
    }),
  ),
  filesScanned: Schema.optionalKey(
    Schema.Int.annotate({
      description:
        "Distinct files whose contents were read and scanned. Omitted when the content index served the query and the backend does not report files examined.",
    }),
  ),
  totalHits: Schema.Int.annotate({
    description: "Total matches observed across scanned files (may exceed returned hits).",
  }),
  truncated: Schema.Boolean.annotate({
    description: "True when the returned hit list was capped.",
  }),
  corpusTruncated: Schema.Boolean.annotate({
    description: "True when directory enumeration hit the entry cap before listing the full scope.",
  }),
  countComplete: Schema.Boolean.annotate({
    description:
      "True when the full scoped corpus was scanned (walk or index not truncated), so total and totalHits are exact. False when enumeration or the index hit a budget cap; truncated may still be true when only the returned hit list was capped.",
  }),
};

const SearchResult = Schema.Struct({
  total: Schema.Int.annotate({ description: "Total matches found across the scanned scope." }),
  ...WorkspaceScanTelemetry,
  hits: Schema.Array(
    Schema.Struct({
      ...SearchHit.fields,
      before: Schema.optional(
        Schema.Array(Schema.String).annotate({
          description: "Lines before the match, when context_lines was requested.",
        }),
      ),
      after: Schema.optional(
        Schema.Array(Schema.String).annotate({
          description: "Lines after the match, when context_lines was requested.",
        }),
      ),
    }),
  ),
});

interface WorkspaceMapNode {
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly size?: number;
  readonly language?: string;
  readonly children?: ReadonlyArray<WorkspaceMapNode>;
}

const WorkspaceMapNode: Schema.Codec<WorkspaceMapNode> = Schema.Struct({
  name: Schema.String,
  path: Schema.String.annotate({ description: "Workspace-relative path." }),
  kind: Schema.Literals(["file", "directory"]),
  size: Schema.optionalKey(
    Schema.Int.annotate({ description: "File size in bytes (files only)." }),
  ),
  language: Schema.optionalKey(Schema.String),
  children: Schema.optionalKey(
    Schema.mutable(
      Schema.Array(Schema.suspend((): Schema.Codec<WorkspaceMapNode> => WorkspaceMapNode)),
    ),
  ),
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
      "Annotated tree of the calling thread's workspace: directories, file names, byte sizes, and detected languages. Optional `root` selects an allowed extra folder; `path` is relative to that root. Ignore rules (.gitignore/.ignore) and .git are honored. The tree is cached until the workspace changes; pass refresh to rebuild it. Read-only.",
    parameters: {
      root: WorkspaceRoot,
      path: WorkspacePath,
      depth: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8)).annotate({
          description: "Tree depth to return (default 4).",
        }),
      ),
      refresh: Schema.optional(
        Schema.Boolean.annotate({
          description: "Rebuild the cached tree instead of serving it from cache.",
        }),
      ),
    },
    success: Schema.Struct({
      root: Schema.String.annotate({ description: "Absolute workspace root." }),
      path: Schema.String.annotate({ description: "Workspace-relative directory mapped." }),
      truncated: Schema.Boolean.annotate({
        description: "True when the workspace exceeded the entry cap.",
      }),
      corpusTruncated: Schema.Boolean.annotate({
        description:
          "True when directory enumeration hit the entry cap before listing the full scope.",
      }),
      countComplete: Schema.Boolean.annotate({
        description: "True when workspace enumeration finished without hitting the entry cap.",
      }),
      durationMs: Schema.Int.annotate({
        description: "Monotonic elapsed time for the map invocation, in milliseconds.",
      }),
      filesScanned: Schema.Int.annotate({
        description: "Files listed in the cached workspace walk backing this map.",
      }),
      totalEntries: Schema.Int,
      tree: Schema.Array(WorkspaceMapNode),
      roots: Schema.optional(
        Schema.Array(
          Schema.Struct({
            path: Schema.String.annotate({ description: "Absolute allowed workspace root." }),
            label: Schema.String.annotate({ description: "Short label for the root in the UI." }),
            selected: Schema.Boolean.annotate({
              description: "True for the root whose tree is returned in this response.",
            }),
          }),
        ),
      ),
    }),
  }),
  workspaceTool("ec_ws_search", {
    title: "Search workspace contents",
    description:
      "Ripgrep-style content search inside the calling thread's workspace. Optional `root` selects an allowed extra folder; `path` is relative to that root. Each hit carries file, line, column, the matching line, and the file's language. Returns at most 50 hits plus the total match count. Smart-case: an all-lowercase query matches case-insensitively. `pattern` is an alias of `query`. `glob` limits files (`**`, `*`, `{a,b}`). `limit` caps returned hits. Read-only.",
    parameters: {
      query: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
          description: "Regular expression to search for (set literal to disable regex).",
        }),
      ),
      pattern: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
          description: "Alias for `query`.",
        }),
      ),
      glob: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
          description:
            "Only search files matching this glob. Supports `**`, `*`, `?`, and `{a,b}`.",
        }),
      ),
      limit: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)).annotate(
          {
            description: "Maximum hits to return (default 50).",
          },
        ),
      ),
      root: WorkspaceRoot,
      path: WorkspacePath,
      literal: Schema.optional(
        Schema.Boolean.annotate({
          description: "Treat the query as a literal string instead of a regular expression.",
        }),
      ),
      case_sensitive: Schema.optional(
        Schema.Boolean.annotate({
          description:
            "Force case sensitivity on or off. Omit for ripgrep smart-case (insensitive when the query is all lowercase).",
        }),
      ),
      caseSensitive: Schema.optional(
        Schema.Boolean.annotate({
          description: "Alias for `case_sensitive`.",
        }),
      ),
      context_lines: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(5)).annotate({
          description: "Lines of context to include before and after each hit (default 0).",
        }),
      ),
      contextLines: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(5)).annotate({
          description: "Alias for `context_lines`.",
        }),
      ),
    },
    success: SearchResult,
  }),
  workspaceTool("ec_ws_symbols", {
    title: "Find symbol definitions and references",
    description:
      "Definitions and references in Rust and TypeScript sources inside the calling thread's workspace. Optional `root` selects an allowed extra folder; `path` is relative to that root. With `name`, returns its definitions and references; without it, lists definitions in scope. TypeScript hits include import/export/re-export relationships (`relationKind`, `sourceModule`) and decomposed identifier tokens for sub-token lookup; results rank exact identifier matches first, then prefix and token-sequence matches. Files in other languages fall back to the same result shape as ec_ws_search. Read-only; no language server.",
    parameters: {
      name: Schema.optional(
        Schema.String.check(Schema.isMaxLength(256)).annotate({
          description:
            "Symbol to look up (exact identifier or sub-token query). With it, definitions and references are returned for Rust/TypeScript files and search hits for other languages.",
        }),
      ),
      root: WorkspaceRoot,
      path: WorkspacePath,
      kind: Schema.optional(
        Schema.Literals(["definition", "reference", "all"]).annotate({
          description: "Limit results to definitions or references (default all).",
        }),
      ),
    },
    success: Schema.Struct({
      mode: Schema.Literals(["symbols", "search"]).annotate({
        description: "search when no Rust or TypeScript file could be analyzed.",
      }),
      total: Schema.Int,
      ...WorkspaceScanTelemetry,
      hits: Schema.Array(
        Schema.Struct({
          ...SearchHit.fields,
          kind: Schema.Literals(["definition", "reference", "match"]),
          relationKind: Schema.optional(
            Schema.Literals(["declaration", "import", "export", "reexport"]).annotate({
              description: "Structural relationship for TypeScript definition hits.",
            }),
          ),
          sourceModule: Schema.optional(
            Schema.String.annotate({
              description: "Module specifier for import or re-export hits.",
            }),
          ),
          identifierTokens: Schema.optional(
            Schema.Array(Schema.String).annotate({
              description: "Lowercase sub-tokens derived from the symbol name.",
            }),
          ),
          matchRank: Schema.optional(
            Schema.Int.annotate({
              description:
                "Relative match quality when `name` was set (lower is better: 0 exact, then case-insensitive, prefix, token sequence, partial tokens).",
            }),
          ),
          name: Schema.optional(Schema.String),
        }),
      ),
    }),
  }),
  workspaceTool("ec_ws_read", {
    title: "Read a workspace file slice",
    description:
      "Read a bounded slice of a file inside the calling thread's workspace. Optional `root` selects an allowed extra folder; `path` is relative to that root. Defaults to the first 200 lines; an explicit range is capped at 500 lines. Always reports total_lines. Never writes. Paths outside the selected root are rejected.",
    parameters: {
      root: WorkspaceRoot,
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)).annotate({
        description: "Workspace-relative file path to read.",
      }),
      start_line: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description: "First line to return, 1-based (default 1).",
        }),
      ),
      startLine: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description: "Alias for `start_line`.",
        }),
      ),
      StartLine: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description: "Alias for `start_line`.",
        }),
      ),
      end_line: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description:
            "Last line to return, inclusive (1-based). When set, lines to return is capped at 500.",
        }),
      ),
      endLine: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description: "Alias for `end_line`.",
        }),
      ),
      EndLine: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
          description: "Alias for `end_line`.",
        }),
      ),
      max_lines: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(500),
        ).annotate({
          description: "Lines to return (default 200, at most 500).",
        }),
      ),
      maxLines: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(500),
        ).annotate({
          description: "Alias for `max_lines`.",
        }),
      ),
      MaxLines: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(500),
        ).annotate({
          description: "Alias for `max_lines`.",
        }),
      ),
    },
    success: Schema.Struct({
      path: Schema.String,
      language: Schema.String,
      sizeBytes: Schema.Int,
      start_line: Schema.Int,
      end_line: Schema.Int.annotate({ description: "Last line returned, inclusive." }),
      total_lines: Schema.Int,
      truncated: Schema.Boolean.annotate({
        description: "True when the requested range did not cover the whole file.",
      }),
      content: Schema.String,
    }),
  }),
  workspaceTool("ec_ws_replace", {
    title: "Replace text on one line of a workspace file",
    mutation: true,
    description:
      "Replace `old` with `new` on `line` of a workspace file and return short excerpts around the edit. `line` is 1-based and the match is confined to it: `old` is literal and case-sensitive, must not contain a newline, and must occur exactly once on that line. `new` must not contain a newline; an empty string deletes the match. Only the matched bytes change: line endings, a trailing newline, and a leading UTF-8 BOM are preserved. Edits through this server's workspace file tools are serialized, so a concurrent edit through them cannot be lost; writers outside this server are not serialized, though the edit still fails without writing if the file changed since it was read. When `old` equals `new` the match is still validated and `changed` returns false. Optional `root` selects an allowed extra folder; `path` is relative to that root. Paths outside the root are rejected.",
    parameters: {
      root: WorkspaceRoot,
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)).annotate({
        description: "Workspace-relative file path to edit.",
      }),
      line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "1-based line to edit.",
      }),
      old: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)).annotate({
        description: "Literal, case-sensitive text that must occur exactly once on `line`.",
      }),
      new: Schema.String.check(Schema.isMaxLength(2_000)).annotate({
        description: "Replacement text (empty deletes the match). Must not contain a newline.",
      }),
    },
    success: Schema.Struct({
      path: Schema.String.annotate({ description: "Workspace-relative path edited." }),
      line: Schema.Int,
      before: Schema.String.annotate({
        description: "Line text around the match before the edit.",
      }),
      after: Schema.String.annotate({
        description: "Line text around the match after the edit.",
      }),
      changed: Schema.Boolean.annotate({
        description: "False when `old` equals `new`; nothing was written.",
      }),
    }),
  }),
  workspaceTool("ec_ws_recent", {
    title: "List recently changed workspace files",
    description:
      "Files touched by the last N git commits in the calling thread's workspace (default 20 commits). Optional `root` selects an allowed extra folder. Read-only git log; no staging, commits, or config changes. Not a git repository returns an empty list.",
    parameters: {
      root: WorkspaceRoot,
      commits: Schema.optional(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(200),
        ).annotate({ description: "Commits to scan back (default 20)." }),
      ),
    },
    success: Schema.Struct({
      is_repository: Schema.Boolean,
      commits_scanned: Schema.Int,
      truncated: Schema.Boolean,
      files: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          commit: Schema.String.annotate({ description: "Newest commit touching the file." }),
          subject: Schema.String,
        }),
      ),
    }),
  }),
);
