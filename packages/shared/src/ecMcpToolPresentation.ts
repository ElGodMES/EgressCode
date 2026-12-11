export type EcMcpToolLogo = "eccode";

export interface EcMcpToolPresentation {
  readonly displayName: string;
  readonly logo: EcMcpToolLogo;
}

export type EcMcpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user";

export interface EcMcpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "eccode" | "browser" | "device" | "pull-request";
  readonly summaryAction: EcMcpToolSummaryAction | GenericMcpToolSummaryAction;
}

type GenericMcpToolSummaryAction = "code-search" | "read" | "edit" | "search" | "other";

function tool(
  labels: EcMcpToolDefinition["labels"],
  summaryAction: EcMcpToolDefinition["summaryAction"],
  icon: EcMcpToolDefinition["icon"] | "code-search" | "read" | "edit" = "eccode",
  displayName = `${labels[0]} ${labels[3]}`,
): EcMcpToolDefinition {
  return {
    displayName,
    labels,
    icon: icon === "read" || icon === "code-search" || icon === "edit" ? "eccode" : icon,
    summaryAction,
  };
}

// Codex registers "eccode-direct" for EC tools kept out of Code Mode.
const EC_MCP_SERVER_ALIASES = new Set([
  "eccode",
  "ec-code",
  "ec_code",
  "ec code",
  "eccode-direct",
  "ec-code-direct",
  "ec_code_direct",
  "egress-code",
  "egress_code",
  "egresscode",
  "egress code",
]);

export function isEcMcpServerName(server: string): boolean {
  return (
    EC_MCP_SERVER_ALIASES.has(server.toLowerCase()) || /^editor_ec_?code_[0-9a-f]{8}$/i.test(server)
  );
}

export function isMcpToolIdentifier(tool: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(tool);
}

export function parseMcpQualifiedToolName(
  value: string,
): { readonly server: string; readonly tool: string; readonly isEcServer: boolean } | null {
  const prefix = /^mcp(?<separator>__|::)/i.exec(value);
  const separator = prefix?.groups?.separator;
  if (!separator) return null;
  const serverEnd = value.indexOf(separator, 5);
  if (serverEnd <= 5) return null;
  const server = value.slice(5, serverEnd);
  if (!server.trim()) return null;
  const tool = value.slice(serverEnd + separator.length);
  return isMcpToolIdentifier(tool) ? { server, tool, isEcServer: isEcMcpServerName(server) } : null;
}

const MCP_WRAPPER_NAME = /^(?:(?:Running |Run )?call_mcp_tool\??|mcp__.+__call_mcp_tool)$/i;
const MCP_WRAPPER_KEYS = new Set([
  "ServerName",
  "ToolName",
  "Arguments",
  "toolSummary",
  "toolAction",
]);
const NAMED_MCP_WRAPPER_KEYS = new Set(["arguments", "toolSummary", "toolAction"]);

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseRecord(value: string): Record<string, unknown> | undefined {
  if (!value.trimStart().startsWith("{")) return undefined;
  try {
    return plainRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

export function unwrapMcpWrapperToolCall(input: {
  toolName?: string | null | undefined;
  title?: string | null | undefined;
  args?: unknown;
}): { serverName: string; toolName: string; argumentsRecord: Record<string, unknown> } | undefined {
  const name = input.toolName?.trim();
  const title = input.title?.trim();
  const identity = name && !/^(?:tool|running tool|tool call|terminal)$/i.test(name) ? name : title;
  const args = plainRecord(input.args);
  const serverName = typeof args?.ServerName === "string" ? args.ServerName.trim() : "";
  const toolName = typeof args?.ToolName === "string" ? args.ToolName.trim() : "";
  if (!serverName && !toolName && args && Object.hasOwn(args, "arguments")) {
    const namedIdentity = identity && MCP_WRAPPER_NAME.test(identity) ? title : identity;
    const namedTool = resolveEcMcpToolId(namedIdentity?.replace(/^Running\s+/i, ""));
    const value = args.arguments;
    const record = typeof value === "string" ? parseRecord(value) : plainRecord(value);
    return namedTool && record
      ? { serverName: "eccode", toolName: namedTool, argumentsRecord: record }
      : undefined;
  }
  if (
    !serverName ||
    !toolName ||
    (identity && identity !== "Tool" && !MCP_WRAPPER_NAME.test(identity))
  ) {
    return undefined;
  }
  const argsValue = args?.Arguments;
  const record =
    (typeof argsValue === "string" ? parseRecord(argsValue) : plainRecord(argsValue)) ?? {};
  const argumentsRecord = Object.keys(record).some((key) => MCP_WRAPPER_KEYS.has(key))
    ? Object.fromEntries(Object.entries(record).filter(([key]) => !MCP_WRAPPER_KEYS.has(key)))
    : record;
  return { serverName, toolName, argumentsRecord };
}

export function unwrapMcpWrapperToolDetail(input: {
  toolName?: string | null | undefined;
  title?: string | null | undefined;
  detail?: string | null | undefined;
}): ReturnType<typeof unwrapMcpWrapperToolCall> {
  const args = input.detail == null ? undefined : parseRecord(input.detail);
  if (!args) return undefined;
  const keys = Object.hasOwn(args, "arguments") ? NAMED_MCP_WRAPPER_KEYS : MCP_WRAPPER_KEYS;
  if (Object.keys(args).some((key) => !keys.has(key))) return undefined;
  return unwrapMcpWrapperToolCall({ ...input, args });
}

const EC_MCP_TOOLS: Readonly<Record<string, EcMcpToolDefinition>> = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "EC threads"], "thread-create"),
  ec_thread_start: tool(["Start", "Starting", "Started", "an EC thread"], "thread-create"),
  ec_thread_list: tool(["List", "Listing", "Listed", "EC threads"], "thread-list"),
  ec_thread_read: tool(["Read", "Reading", "Read", "an EC thread"], "thread-read"),
  ec_thread_send: tool(["Send", "Sending", "Sent", "to an EC thread"], "thread-send"),
  ec_thread_wait: tool(["Wait", "Waiting", "Waited", "for an EC thread"], "thread-wait"),
  ec_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  ec_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  ec_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "an EC thread"],
    "thread-interrupt",
  ),
  ec_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  ec_worktree_status: tool(["Get", "Getting", "Got", "thread worktree status"], "worktree-status"),
  surface_status: tool(["Get", "Getting", "Got", "shared side panel status"], "other"),
  terminal_read: tool(["Read", "Reading", "Read", "shared terminal output"], "read", "read"),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  computer_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the desktop"],
    "browser",
  ),
  computer_click: tool(["Click", "Clicking", "Clicked", "the desktop"], "browser"),
  computer_type: tool(["Type", "Typing", "Typed", "on the desktop"], "browser"),
  computer_key: tool(["Press", "Pressing", "Pressed", "keys on the desktop"], "browser"),
  computer_scroll: tool(["Scroll", "Scrolling", "Scrolled", "the desktop"], "browser"),
  ec_scratchpad: tool(["Update", "Updating", "Updated", "the scratchpad"], "thread-update"),
  ec_checklist: tool(["Update", "Updating", "Updated", "the checklist"], "thread-update"),
  ec_ws_map: tool(["Map", "Mapping", "Mapped", "the workspace"], "code-search", "code-search"),
  ec_ws_search: tool(
    ["Search", "Searching", "Searched", "workspace code"],
    "code-search",
    "code-search",
  ),
  ec_ws_symbols: tool(
    ["Search", "Searching", "Searched", "workspace symbols"],
    "code-search",
    "code-search",
  ),
  ec_ws_read: tool(["Read", "Reading", "Read", "workspace files"], "read", "read"),
  ec_ws_replace: tool(["Edit", "Editing", "Edited", "workspace files"], "edit", "edit"),
  ec_ws_recent: tool(["List", "Listing", "Listed", "recent workspace files"], "read", "read"),
  ec_diff: tool(["Diff", "Diffing", "Diffed", "the workspace"], "read", "read"),
  ec_lesson_read: tool(["Read", "Reading", "Read", "workspace lessons"], "read"),
  ec_lesson_search: tool(["Search", "Searching", "Searched", "workspace lessons"], "search"),
  ec_lesson_add: tool(["Record", "Recording", "Recorded", "a workspace lesson"], "edit"),
  ec_lesson_revise: tool(["Revise", "Revising", "Revised", "a workspace lesson"], "edit"),
  ec_lesson_record_observation: tool(
    ["Record", "Recording", "Recorded", "a lesson observation"],
    "edit",
  ),
  ec_build_hint: tool(["Check", "Checking", "Checked", "workspace build hints"], "other"),
  ec_verify_diff: tool(["Verify", "Verifying", "Verified", "the diff"], "other"),
  ec_candidate_evidence: tool(["Read", "Reading", "Read", "candidate evidence"], "other"),
  ec_verify: tool(["Verify", "Verifying", "Verified", "the workspace"], "other"),
  component_workbench: tool(["Open", "Opening", "Opened", "the component workbench"], "other"),
  tool_search: tool(["Search", "Searching", "Searched", "MCP tools"], "search"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  ec_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  ec_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  ec_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  ec_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  ec_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  ec_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  ec_queue_reorder: tool(["Reorder", "Reordering", "Reordered", "a queued run"], "queue-reorder"),
  ec_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  ec_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  ec_pending_request_read: tool(["Read", "Reading", "Read", "pending questions"], "question-read"),
  ec_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  ec_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  ec_thread_configure: tool(["Use", "Using", "Used", "thread model settings"], "thread-configure"),
  ec_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  ec_thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  ec_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  ec_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  ec_thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  ec_thread_organize: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  ec_thread_update: tool(["Update", "Updating", "Updated", "EC thread metadata"], "thread-update"),
  ec_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  ec_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  ec_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  ec_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  ec_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  ec_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  ec_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  ec_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  ec_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  ec_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  ec_thread_launch: tool(["Launch", "Launching", "Launched", "a project thread"], "thread-create"),
  ec_thread_launch_lookup: tool(
    ["Look up", "Looking up", "Looked up", "a project thread"],
    "thread-read",
  ),
  ec_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  ec_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  ec_project_create: tool(["Register", "Registering", "Registered", "a project"], "project-create"),
  ec_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  ec_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  ec_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  ec_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  ec_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  ec_thread_send_attachments: tool(["Send", "Sending", "Sent", "attachments"], "attachment-send"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
};

export const EC_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(EC_MCP_TOOLS));

export function normalizeEcMcpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveEcMcpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseEcMcpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseEcMcpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseEcMcpToolName(value: string): string | null {
  const label = normalizeEcMcpToolLabel(value);
  const qualified = parseMcpQualifiedToolName(label);
  if (qualified) return qualified.isEcServer ? qualified.tool : null;

  const dot = label.indexOf(".");
  if (dot !== -1 && isEcMcpServerName(label.slice(0, dot))) {
    return label.slice(dot + 1);
  }

  const namespaceMatch =
    /^(?<server>eccode[-_]direct|ec[-_]code[-_]direct|eccode|ec_code|egress[-_ ]?code)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(
      label,
    );
  if (namespaceMatch?.groups) {
    return namespaceMatch.groups.tool ?? null;
  }

  const prefixed =
    /^(?:mcp[-_]{1,2})?(?:egress[-_ ]?code|eccode[-_ ]?direct|ec[-_ ]?code[-_ ]?direct|eccode|ec[-_ ]?code)(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(
      label,
    );
  const candidate = prefixed?.groups?.tool ?? label;
  if (Object.hasOwn(EC_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^eccode-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(EC_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function resolveEcMcpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveEcMcpToolName(toolName);
  return name !== null && Object.hasOwn(EC_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  ec_queue: (action) => `ec_queue_${action}`,
  ec_pending_request: (action) => `ec_pending_request_${action}`,
  ec_thread_transfer: (action) =>
    ({ fork: "ec_thread_fork", merge_back: "ec_thread_merge_back", status: "ec_thread_transfers" })[
      action
    ],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveEcMcpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): EcMcpToolDefinition | null {
  const name = toolName == null ? null : resolveEcMcpToolName(toolName);
  if (name === null || !Object.hasOwn(EC_MCP_TOOLS, name)) return null;
  const action = asSummaryInput(input)?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(EC_MCP_TOOLS, actionTool)
    ? EC_MCP_TOOLS[actionTool]!
    : EC_MCP_TOOLS[name]!;
}

/** Tools whose summary depends on which fields a call sets. */
const ACTION_SUMMARIES: Readonly<
  Record<string, (input: SummaryInput) => EcMcpToolSummaryAction | undefined>
> = {
  ec_thread_configure: ({ modelSelection }) =>
    modelSelection === undefined ? "thread-configuration" : "thread-configure",
  schedule_task: ({ scheduledTaskId }) =>
    scheduledTaskId === undefined ? "schedule-create" : "schedule-update",
};

export function resolveEcMcpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): EcMcpToolSummaryAction | null {
  const definition = resolveEcMcpToolDefinition(toolName, input);
  if (definition === null) return null;
  const summarize = ACTION_SUMMARIES[resolveEcMcpToolName(toolName!) ?? ""];
  const fields = asSummaryInput(input);
  const action = (fields && summarize?.(fields)) ?? definition.summaryAction;
  switch (action) {
    case "code-search":
    case "read":
    case "edit":
    case "search":
    case "other":
      return null;
    default:
      return action;
  }
}

export function resolveEcMcpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): EcMcpToolPresentation | null {
  const definition = resolveEcMcpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "eccode" };
}
