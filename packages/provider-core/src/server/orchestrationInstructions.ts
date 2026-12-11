import {
  BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS,
  SIM_MEMORY_AGENT_INSTRUCTIONS,
} from "@egresscode/contracts";
import type {
  AdaptiveCapability,
  ProviderInteractionMode,
  ResolvedExecutionMode,
  SpecialistAgentRoleId,
} from "@egresscode/contracts";

export interface AdaptiveInstructionOptions {
  readonly resolvedExecutionMode?: ResolvedExecutionMode;
  readonly activatedCapabilities?: ReadonlyArray<AdaptiveCapability>;
  readonly recommendedRoles?: ReadonlyArray<SpecialistAgentRoleId>;
  readonly isIndependentReviewer?: boolean;
}

const EC_CODE_ORCHESTRATION_DISCOVERY_BULLET = `- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.`;

const EC_CODE_ORCHESTRATION_RESOLVED_ROSTER_BULLET = `- Teammates are pre-resolved: pass each one's \`providerInstanceId\` and \`model\` directly to \`delegate_task\` without calling \`orchestrator_capabilities\` (and do not call \`task_status\` after \`mode: "wait"\`). Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.`;

const EC_CODE_SUBAGENTS_BULLET =
  "- Subagents: use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude `Agent`, `run_in_background:false`; Codex `spawn_agent`, then wait). Use `delegate_task` for another provider's model, user-asked settings, a separate checkout (`isolation:\"worktree\"`), or `delegate_task` by name. A native type on another provider's model counts too. Background agent: `delegate_task`, never a background `Agent`. Workflow only when asked.";

const EC_CODE_TEAM_DELEGATION_BULLET =
  "- Team delegation: dispatch roster teammates via `delegate_task` (never bypass assigned teammates with native subagent tools, background `Agent`, or Workflow unless asked).";

const EC_CODE_ORCHESTRATOR_TEAM_LEAD_BULLET =
  '- Orchestrator leading an agent team: drive all checklist items; use `mode:"wait"` (`timeoutMs:300000`) for one sequential blocker and `mode:"async"` for parallel work. On wake, call `task_status`; after each task, append `ec_scratchpad`, update `ec_checklist`, and dispatch next ready tasks. Never stop after planning or one task; finish only when all items are verified.';

const EC_CODE_ORCHESTRATOR_RESOLVED_TEAM_LEAD_BULLET =
  '- Orchestrator leading an agent team: drive all checklist items; use `mode:"wait"` (`timeoutMs <= 150000` on ACP callers, up to `300000` otherwise) for one sequential blocker and `mode:"async"` for parallel work. On wake, call `task_status` only if `recordToScratchpad` was omitted or full details are needed; land verified parallel `isolation:"worktree"` diffs cleanly into the parent checkout before dependent waves and final verification. Never stop after planning or one task; finish only when all items pass review.';

const workspaceExplorationBullet = (resolvedTeamLead: boolean, delegatedRole?: string): string => {
  if (delegatedRole === "planner") {
    return "- Workspace exploration: Perform read-only codebase surveys yourself using bounded `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` calls. Do not pull whole files into context, open an LSP, or write through those tools. One `ec_ws_map` discovers `roots`; pass `root` for another folder and call `ec_lesson_read` once per root.";
  }
  return resolvedTeamLead
    ? '- Workspace exploration: send read-only surveys to the assigned Planner via `delegate_task` with `role:"planner"`. Use another survey teammate only when listed in the supplied roster. If none is assigned, use bounded `ec_ws_*` reads yourself.'
    : `- Workspace exploration: route read-only codebase surveys to a leaf Inspector via \`delegate_task\` with \`role:"inspector"\` (one active per thread; \`mode:"wait"\` when you need the brief). Workers and the orchestrator may delegate; the Inspector child is read-only and cannot delegate further. For a quick slice yourself, use \`ec_ws_map\`/\`ec_ws_search\`/\`ec_ws_symbols\`/\`ec_ws_read\`/\`ec_ws_recent\`. Do not pull whole files into context, open an LSP, or write through those tools. One \`ec_ws_map\` discovers \`roots\`; pass \`root\` for another folder; \`ec_lesson_read\` once per root; call \`ec_build_hint\` with the files the build reads or writes, and wait only when a hint reports a live thread on one of them.`;
};

/** Delegated roles whose trimmed MCP surface drops top-level-only tools. */
const EC_CODE_ACP_SUBAGENT_ROLES: ReadonlySet<string> = new Set([
  "inspector",
  "planner",
  "coder",
  "implementation",
  "reviewer",
  "review",
  "architect",
  "design",
  "designer",
  "research",
  "researcher",
  "implementer",
  "debugger",
  "security-reviewer",
  "test",
  "test-engineer",
  "performance-specialist",
  "integration-specialist",
]);

const INDEPENDENT_REVIEWER_ROLES: ReadonlySet<string> = new Set([
  "reviewer",
  "review",
  "security-reviewer",
  "test",
  "test-engineer",
]);

const simMemoryIsolationSection = (): string =>
  `### SIM memory and branch isolation\n\n- ${SIM_MEMORY_AGENT_INSTRUCTIONS}\n- ${BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS}`;

const SPECIALIST_ROLE_SUMMARIES: Record<SpecialistAgentRoleId, string> = {
  architect: "architecture and interface boundaries",
  researcher: "read-only discovery and codebase evidence",
  implementer: "scoped implementation and tests",
  debugger: "root-cause reproduction and targeted fixes",
  reviewer: "independent code and acceptance-criteria review",
  "security-reviewer": "independent security, auth, and boundary audit",
  "test-engineer": "independent test coverage and verification",
  "performance-specialist": "profiling and latency/memory optimization",
  "integration-specialist": "cross-surface parity and end-to-end wiring",
};

const EC_CODE_SCRATCHPAD_BULLET =
  '- Shared state: record verified facts, decisions, constraints, failed approaches, and handoffs in `ec_scratchpad` (use `action:"append"` so existing notes are preserved).';

const EC_CODE_CHECKLIST_BULLET =
  "- Task tracking: track ordered milestones and dependencies in `ec_checklist` (keep at most one item `in_progress` at a time and record verification evidence before marking items completed).";

const EC_CODE_TEAM_CHECKLIST_BULLET =
  "- Task tracking: track ordered milestones and dependencies in `ec_checklist` (keep at most one `in_progress` item per assignee and record verification evidence before marking items completed).";

const EC_CODE_REVIEW_VERIFICATION_BULLET =
  "- Verification: validate every acceptance criterion with concrete command, test, or diff evidence before finishing.";

const EC_CODE_INDEPENDENT_REVIEWER_BULLET =
  "- Independent reviewer mandate: evaluate diffs, runtime outputs, and acceptance criteria directly from primary sources; do not accept peer hypotheses or unverified implementer conclusions without verifying them yourself.";

const hasAdaptiveOverrides = (adaptive: AdaptiveInstructionOptions | undefined): boolean =>
  adaptive !== undefined &&
  (adaptive.resolvedExecutionMode !== undefined ||
    adaptive.activatedCapabilities !== undefined ||
    adaptive.recommendedRoles !== undefined ||
    adaptive.isIndependentReviewer === true);

const formatSpecialistRolesBullet = (
  roles: ReadonlyArray<SpecialistAgentRoleId> | undefined,
): string | undefined => {
  if (!roles || roles.length === 0) return undefined;
  const formatted = roles.map((role) => `\`${role}\` (${SPECIALIST_ROLE_SUMMARIES[role]})`);
  return `- Recommended specialist roles for this task: ${formatted.join("; ")}. Delegate only the roles needed for active workstreams.`;
};

const commonUtilityBullets = (subagent: boolean, delegatedRole?: string): ReadonlyArray<string> => [
  ...(subagent && delegatedRole === "inspector"
    ? []
    : [
        "- Given a thread id, `ec_thread_read` it before you answer about it. Asked to settle a thread, this one too: `ec_thread_organize`.",
      ]),
  "- In your reply, mention a thread by its `link`, verbatim, never a plain title or bare id.",
  '- A login, token, PIN, pairing code or sudo password only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Sudo: if `sudo -n <cmd>` needs a password, use `delivery: "file"` and run `sudo -S -p \'\' <cmd> < "$file"`; the password takes stdin, so give other input as a file argument. Asked only to schedule: `schedule_task` without running its prompt.',
  "- EC tools may load late. Try the name once before you call it absent.",
];

const visualsSection = (subagent: boolean): string =>
  subagent
    ? `### Visuals

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.`
    : `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.
- This Windows desktop: \`computer_screenshot\` first, then \`computer_click\`, \`computer_type\`, \`computer_key\`, and \`computer_scroll\`. Pass that image's width and height with x and y. Look again after the screen changes. These tools can click any window, including this app, and they exist only on Windows.`;

const adaptiveOrchestrationSections = (
  rosterResolved: boolean,
  subagent: boolean,
  delegatedRole: string | undefined,
  adaptive: AdaptiveInstructionOptions,
): ReadonlyArray<string> => {
  const mode = adaptive.resolvedExecutionMode;
  const caps = new Set<AdaptiveCapability>(adaptive.activatedCapabilities ?? []);
  const independentReviewer =
    adaptive.isIndependentReviewer === true ||
    (delegatedRole !== undefined && INDEPENDENT_REVIEWER_ROLES.has(delegatedRole));

  // Mode A: single-agent native execution without team delegation overhead.
  if (mode === "native") {
    const nativeBullets = [
      "Execute this task directly in single-agent native mode (no team delegation).",
      "- Workspace reads: prefer bounded `ec_ws_search`/`ec_ws_read` slices over dumping whole files, and call `ec_build_hint` before builds.",
      "- Task tracking: for multi-step tasks, use `ec_checklist` to track ordered milestones and record verification evidence before completing.",
      '- Cross-turn notes: use `ec_scratchpad` (`action:"append"`) to record verified facts, decisions, and handoff notes across turns.',
      "- SIM memory: reuse verified lessons via `ec_lesson_*`.",
      `- ${BRANCH_WORKTREE_ISOLATION_INSTRUCTIONS}`,
      ...(independentReviewer ? [EC_CODE_INDEPENDENT_REVIEWER_BULLET] : []),
      ...commonUtilityBullets(subagent, delegatedRole),
    ];
    return [`## Egress Code execution (native)\n\n${nativeBullets.join("\n")}`];
  }

  // Mode B: single-agent augmented execution activating only enabled Scratchpad/Checklist/Review guidance.
  if (mode === "augmented") {
    const augmentedBullets = [
      "Execute this task in single-agent augmented mode using only the activated Egress Code capabilities below.",
      ...(caps.has("scratchpad") ? [EC_CODE_SCRATCHPAD_BULLET] : []),
      ...(caps.has("checklist") ? [EC_CODE_CHECKLIST_BULLET] : []),
      ...(caps.has("review") ? [EC_CODE_REVIEW_VERIFICATION_BULLET] : []),
      ...(independentReviewer ? [EC_CODE_INDEPENDENT_REVIEWER_BULLET] : []),
      "- Workspace reads: use bounded `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` slices and `ec_build_hint` before builds.",
      ...commonUtilityBullets(subagent, delegatedRole),
    ];
    return [
      `## Egress Code execution (augmented)\n\n${augmentedBullets.join("\n")}`,
      simMemoryIsolationSection(),
      visualsSection(subagent),
    ];
  }

  // Mode D lean start (hybrid without active team capability or roles).
  const hybridLean =
    mode === "hybrid" &&
    !caps.has("team") &&
    (adaptive.recommendedRoles === undefined || adaptive.recommendedRoles.length === 0);
  if (hybridLean) {
    const hybridBullets = [
      "Execute in adaptive hybrid mode: stay lean while scope is localized, and rely on in-flight escalation if dependencies, risk, or context pressure grow.",
      ...(caps.has("scratchpad") ? [EC_CODE_SCRATCHPAD_BULLET] : []),
      ...(caps.has("checklist") ? [EC_CODE_CHECKLIST_BULLET] : []),
      ...(caps.has("review") ? [EC_CODE_REVIEW_VERIFICATION_BULLET] : []),
      ...(independentReviewer ? [EC_CODE_INDEPENDENT_REVIEWER_BULLET] : []),
      "- Workspace reads: use bounded `ec_ws_map`/`ec_ws_search`/`ec_ws_symbols`/`ec_ws_read`/`ec_ws_recent` slices and `ec_build_hint` before builds.",
      ...commonUtilityBullets(subagent, delegatedRole),
    ];
    return [
      `## Egress Code execution (hybrid)\n\n${hybridBullets.join("\n")}`,
      simMemoryIsolationSection(),
      visualsSection(subagent),
    ];
  }

  // Mode C (team) or Mode D escalated with specialist roles / independent reviewer guidance.
  const isDelegatedChild = delegatedRole !== undefined;
  const resolvedTeamLead = rosterResolved && !isDelegatedChild;
  const includeScratchpad = adaptive.activatedCapabilities === undefined || caps.has("scratchpad");
  const includeChecklist = adaptive.activatedCapabilities === undefined || caps.has("checklist");
  const rolesBullet = isDelegatedChild
    ? undefined
    : formatSpecialistRolesBullet(adaptive.recommendedRoles);

  const teamLines = [
    "## Egress Code orchestration",
    "",
    ...(resolvedTeamLead
      ? [EC_CODE_TEAM_DELEGATION_BULLET]
      : ["Ordinary coding tasks need no EC tools.", "", EC_CODE_SUBAGENTS_BULLET]),
    rosterResolved
      ? EC_CODE_ORCHESTRATION_RESOLVED_ROSTER_BULLET
      : EC_CODE_ORCHESTRATION_DISCOVERY_BULLET,
    "- Every new delegate review or re-check is a new `delegate_task` (brief, findings, objections), never a `ec_thread_send`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, `task_cancel` the extras. Start no replacement.",
    "- Follow a running delegate's `next`. Don't poll it (`task_status`, `sleep`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with `task_cancel`, never `ec_thread_interrupt` on a `childThreadId`.",
    "- As a subagent or child, do the work yourself. Start no subagents unless your task says to.",
    ...(includeScratchpad ? [EC_CODE_SCRATCHPAD_BULLET] : []),
    ...(includeChecklist
      ? [resolvedTeamLead ? EC_CODE_TEAM_CHECKLIST_BULLET : EC_CODE_CHECKLIST_BULLET]
      : []),
    ...(caps.has("review") ? [EC_CODE_REVIEW_VERIFICATION_BULLET] : []),
    ...(rolesBullet ? [rolesBullet] : []),
    ...(independentReviewer ? [EC_CODE_INDEPENDENT_REVIEWER_BULLET] : []),
    ...(isDelegatedChild
      ? []
      : [
          resolvedTeamLead
            ? EC_CODE_ORCHESTRATOR_RESOLVED_TEAM_LEAD_BULLET
            : EC_CODE_ORCHESTRATOR_TEAM_LEAD_BULLET,
        ]),
    workspaceExplorationBullet(resolvedTeamLead, delegatedRole),
  ];

  return [
    teamLines.join("\n"),
    simMemoryIsolationSection(),
    [
      ...(subagent
        ? []
        : [
            '- `ec_thread_launch` and `create_threads` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set `workspaceStrategy`. Honor a requested base. Otherwise independent work uses the default branch as `remote/branch` with `startFromOrigin:true`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don\'t bind it, and no checkout setup in its prompt. No `workspaceStrategy`: project root, not your worktree.',
          ]),
      ...(subagent
        ? []
        : [
            "- Another machine: `ec_environment_links` lists linked ones. Pass its `environmentId` and that machine's `threadId` to EC tools.",
            '- Unlinked ("delegate this to my vps"): `ec_environment_link` with a `hint` from the user\'s words, never a pairing code in chat. No link tools: tell the user where to enable it (web/desktop: Settings -> System & iPhone -> Advanced -> Sharing -> Linked environments; iPhone: Settings -> Labs -> Linked environments).',
          ]),
      ...commonUtilityBullets(subagent, delegatedRole),
    ].join("\n"),
    visualsSection(subagent),
  ];
};

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const ecCodeOrchestrationSections = (
  rosterResolved: boolean,
  delegatedRole?: string,
  adaptive?: AdaptiveInstructionOptions,
): ReadonlyArray<string> => {
  const subagent = delegatedRole !== undefined && EC_CODE_ACP_SUBAGENT_ROLES.has(delegatedRole);
  if (hasAdaptiveOverrides(adaptive) && adaptive !== undefined) {
    return adaptiveOrchestrationSections(rosterResolved, subagent, delegatedRole, adaptive);
  }
  const isDelegatedChild = delegatedRole !== undefined;
  const resolvedTeamLead = rosterResolved && !isDelegatedChild;
  return [
    `## Egress Code orchestration

${resolvedTeamLead ? EC_CODE_TEAM_DELEGATION_BULLET : `Ordinary coding tasks need no EC tools.\n\n${EC_CODE_SUBAGENTS_BULLET}`}
${rosterResolved ? EC_CODE_ORCHESTRATION_RESOLVED_ROSTER_BULLET : EC_CODE_ORCHESTRATION_DISCOVERY_BULLET}
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`ec_thread_send\`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, \`task_cancel\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`ec_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.
- Non-trivial or multi-step work: track ordered tasks in \`ec_checklist\` (${resolvedTeamLead ? "keep at most one `in_progress` item per assignee and record verification evidence before marking items completed" : "keep at most one item `in_progress` at a time"}) and record shared findings, decisions, failed attempts, and handoffs in \`ec_scratchpad\` (use \`action:"append"\` so existing notes are preserved).${
      isDelegatedChild
        ? ""
        : `
${resolvedTeamLead ? EC_CODE_ORCHESTRATOR_RESOLVED_TEAM_LEAD_BULLET : EC_CODE_ORCHESTRATOR_TEAM_LEAD_BULLET}`
    }
${workspaceExplorationBullet(resolvedTeamLead, delegatedRole)}`,
    simMemoryIsolationSection(),
    [
      ...(subagent
        ? []
        : [
            '- `ec_thread_launch` and `create_threads` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set `workspaceStrategy`. Honor a requested base. Otherwise independent work uses the default branch as `remote/branch` with `startFromOrigin:true`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don\'t bind it, and no checkout setup in its prompt. No `workspaceStrategy`: project root, not your worktree.',
          ]),
      ...(subagent && delegatedRole === "inspector"
        ? []
        : [
            "- Given a thread id, `ec_thread_read` it before you answer about it. Asked to settle a thread, this one too: `ec_thread_organize`.",
          ]),
      ...(subagent
        ? []
        : [
            "- Another machine: `ec_environment_links` lists linked ones. Pass its `environmentId` and that machine's `threadId` to EC tools.",
            '- Unlinked ("delegate this to my vps"): `ec_environment_link` with a `hint` from the user\'s words, never a pairing code in chat. No link tools: tell the user where to enable it (web/desktop: Settings → System & iPhone → Advanced → Sharing → Linked environments; iPhone: Settings → Labs → Linked environments).',
          ]),
      "- In your reply, mention a thread by its `link`, verbatim, never a plain title or bare id.",
      '- A login, token, PIN, pairing code or sudo password only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Sudo: if `sudo -n <cmd>` needs a password, use `delivery: "file"` and run `sudo -S -p \'\' <cmd> < "$file"`; the password takes stdin, so give other input as a file argument. Asked only to schedule: `schedule_task` without running its prompt.',
      "- EC tools may load late. Try the name once before you call it absent.",
    ].join("\n"),
    subagent
      ? `### Visuals

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.`
      : `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.
- This Windows desktop: \`computer_screenshot\` first, then \`computer_click\`, \`computer_type\`, \`computer_key\`, and \`computer_scroll\`. Pass that image's width and height with x and y. Look again after the screen changes. These tools can click any window, including this app, and they exist only on Windows.`,
  ];
};

export const EC_CODE_ORCHESTRATION_SECTIONS = ecCodeOrchestrationSections(false);

/** Same sections with capability discovery suppressed: agent-team rosters are pre-resolved. */
export const EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER = ecCodeOrchestrationSections(true);

export const EC_CODE_ORCHESTRATION_INSTRUCTIONS = `

${EC_CODE_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

/** Same instructions for a pre-resolved roster: no `orchestrator_capabilities` discovery. */
export const EC_CODE_ORCHESTRATION_INSTRUCTIONS_RESOLVED_ROSTER = `

${EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER.join("\n\n")}
`;

export const EC_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## Egress Code browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const EC_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## Egress Code devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you already have the device's \`hostId\` and \`id\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device over ssh only when the user explicitly asks. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session; if it still fails, tell the user and stop, unless they explicitly asked you to drive it over ssh. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and device \`id\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const EC_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const EC_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${EC_CODE_DEVICE_TOOLS.map((tool) => `mcp__eccode__${tool}`).join(",")}\`.`,
);

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const EC_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the EC tools are absent and \`EC_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$EC_ACP_MCP_NODE" \${EC_ACP_MCP_ENTRYPOINT:+"$EC_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`EC_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows cmd.exe, do not put JSON that contains ^ on the command line (^ is an escape): pipe the JSON with \`acp-mcp-call <tool> -\` or pass \`@path\` to a UTF-8 file.`;

const EC_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Egress Code interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Egress Code supplies a different interaction-mode instruction.`;

const EC_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## Egress Code interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Egress Code supplies a different interaction-mode instruction.`;

export interface EcAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasEcMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly rosterResolved: boolean;
  /**
   * Delegated child role (e.g. "coder", "inspector"). Subagent surfaces drop
   * top-level-only prose: browser preview_*, Windows desktop computer_*,
   * device tools, top-level thread launch, and linked-environment bullets.
   */
  readonly delegatedRole?: string;
  readonly resolvedExecutionMode?: ResolvedExecutionMode;
  readonly activatedCapabilities?: ReadonlyArray<AdaptiveCapability>;
  readonly recommendedRoles?: ReadonlyArray<SpecialistAgentRoleId>;
  readonly isIndependentReviewer?: boolean;
}

function sameReadonlyArray<T extends string>(
  left: ReadonlyArray<T> | undefined,
  right: ReadonlyArray<T> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function adaptiveOptionsFromState(
  state: EcAcpInstructionState,
): AdaptiveInstructionOptions | undefined {
  const adaptive: AdaptiveInstructionOptions = {
    ...(state.resolvedExecutionMode !== undefined
      ? { resolvedExecutionMode: state.resolvedExecutionMode }
      : {}),
    ...(state.activatedCapabilities !== undefined
      ? { activatedCapabilities: state.activatedCapabilities }
      : {}),
    ...(state.recommendedRoles !== undefined ? { recommendedRoles: state.recommendedRoles } : {}),
    ...(state.isIndependentReviewer !== undefined
      ? { isIndependentReviewer: state.isIndependentReviewer }
      : {}),
  };
  return hasAdaptiveOverrides(adaptive) ? adaptive : undefined;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function ecAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: EcAcpInstructionState;
  readonly previousState?: EcAcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasEcMcp === input.state.hasEcMcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.rosterResolved === input.state.rosterResolved &&
    input.previousState.delegatedRole === input.state.delegatedRole &&
    input.previousState.resolvedExecutionMode === input.state.resolvedExecutionMode &&
    input.previousState.isIndependentReviewer === input.state.isIndependentReviewer &&
    sameReadonlyArray(
      input.previousState.activatedCapabilities,
      input.state.activatedCapabilities,
    ) &&
    sameReadonlyArray(input.previousState.recommendedRoles, input.state.recommendedRoles)
  ) {
    return input.prompt;
  }
  const subagent =
    input.state.delegatedRole !== undefined &&
    EC_CODE_ACP_SUBAGENT_ROLES.has(input.state.delegatedRole);
  const adaptive = adaptiveOptionsFromState(input.state);
  const isNative = adaptive?.resolvedExecutionMode === "native";
  const instructions = [
    input.state.interactionMode === "plan"
      ? EC_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : EC_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasEcMcp
      ? [
          ...(subagent ? [] : [EC_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()]),
          ...(input.state.hasDeviceTools && !subagent ? [EC_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
          (input.state.delegatedRole !== undefined || adaptive !== undefined
            ? `\n${ecCodeOrchestrationSections(
                input.state.rosterResolved,
                input.state.delegatedRole,
                adaptive,
              ).join("\n\n")}\n`
            : input.state.rosterResolved
              ? EC_CODE_ORCHESTRATION_INSTRUCTIONS_RESOLVED_ROSTER
              : EC_CODE_ORCHESTRATION_INSTRUCTIONS
          ).trim(),
          ...(isNative ? [] : [EC_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS]),
        ]
      : []),
  ];
  return `<ec_code_instructions>\n${instructions.join("\n\n")}\n</ec_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const orchestrationInstructions = (
  hasDeviceTools: boolean,
  rosterResolved = false,
  adaptive?: AdaptiveInstructionOptions,
) => {
  const instructions = hasAdaptiveOverrides(adaptive)
    ? `\n\n${ecCodeOrchestrationSections(rosterResolved, undefined, adaptive).join("\n\n")}\n`
    : rosterResolved
      ? EC_CODE_ORCHESTRATION_INSTRUCTIONS_RESOLVED_ROSTER
      : EC_CODE_ORCHESTRATION_INSTRUCTIONS;
  return hasDeviceTools ? `${instructions}\n${EC_CODE_DEVICE_TOOL_INSTRUCTIONS}\n` : instructions;
};

function prependEcOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<ec_code_orchestration_instructions>${instructions.trim()}</ec_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function ecOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasEcMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  readonly rosterResolved?: boolean;
  readonly adaptive?: AdaptiveInstructionOptions;
}): string {
  if (!input.hasEcMcp) return input.prompt;
  if (!input.orchestrationDelivered) {
    return prependEcOrchestrationInstructions(
      input.prompt,
      orchestrationInstructions(
        input.hasDeviceTools,
        input.rosterResolved === true,
        input.adaptive,
      ),
    );
  }
  return input.hasDeviceTools && !input.deviceInstructionsDelivered
    ? prependEcOrchestrationInstructions(input.prompt, EC_CODE_DEVICE_TOOL_INSTRUCTIONS)
    : input.prompt;
}

export function ecOrchestrationSystemPrompt(
  hasEcMcp: boolean,
  hasDeviceTools: boolean,
  rosterResolved = false,
  adaptive?: AdaptiveInstructionOptions,
): string | undefined {
  return hasEcMcp ? orchestrationInstructions(hasDeviceTools, rosterResolved, adaptive) : undefined;
}
