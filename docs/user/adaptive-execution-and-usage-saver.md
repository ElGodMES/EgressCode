# Adaptive Execution and Usage Saver

Egress Code can match orchestration depth to each task automatically. Small localized edits run directly with a single agent and zero coordination overhead, while multi-file refactors, high-risk security reviews, and parallel workstreams activate structured Scratchpad memory, Checklist DAG verification, and specialist subagents only when needed.

## Execution modes

Configure the default execution strategy at the environment or project level:

- **Web and Desktop:** **Settings -> Threads -> Execution mode** (`/settings/threads`)
- **Mobile:** **Settings -> Threads** (environment defaults) or **Settings -> Project overview** (project overrides)

Available modes:

| Mode        | Name                | When to use it                                                                                                                                                                           |
| ----------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto`      | Automatic (default) | Recommended for everyday work. Egress Code inspects task complexity, risk, workspace scope, and existing thread state per turn to pick Native, Augmented, Team, or Hybrid automatically. |
| `native`    | Single agent        | Direct provider execution with no extra Scratchpad, Checklist, or subagent scaffolding. Best when you want minimal prompt size on quick fixes.                                           |
| `augmented` | Augmented agent     | Single agent with selective Scratchpad notes and Checklist verification tracking, without multi-agent delegation. Useful for long single-thread investigations that may compact context. |
| `team`      | Orchestrator team   | Full multi-agent orchestration with shared Scratchpad, evidence-gated Checklist DAG, file reservations, and independent review. Best for large cross-package changes.                    |
| `hybrid`    | Hybrid adaptive     | Starts lean like a single or augmented agent and escalates mid-flight to a team if context pressure, risk, or parallel workstreams grow, then de-escalates once work stabilizes.         |
| `manual`    | Manual policy       | Strictly follows the explicit Scratchpad, Checklist, and Agent team capability toggles you configure below without automatic escalation.                                                 |

## Selective capability policies

Under **Capability policies**, you can tune each coordination layer independently:

- **Scratchpad** (`Auto`, `On`, `Off`): Persistent team notes tagged as verified facts, hypotheses, decisions, constraints, unresolved problems, failed approaches, and checkpoints. Notes automatically track referenced file hashes so stale findings are flagged when code changes.
- **Checklist** (`Auto`, `On`, `Off`): Hierarchical subtask DAG (`parent` / `child` milestones and discovered work) with verification evidence tracking (`test`, `typecheck`, `lint`, `build`, `diff_verified`, `independent_review`). Parents cannot close while child subtasks remain open.
- **Agent team** (`Auto`, `On`, `Off`): Allows the orchestrator to delegate scoped subtasks to specialist roles.

Setting a capability to `Auto` lets the active execution mode turn it on only when the task warrants it. Setting it to `Off` disables that layer even during complex runs.

## Standard agent team

Fresh settings and **Reset agent team** use four roles in **Settings → Threads → Agent team** on Web and Desktop. Assign each role the provider, model, and options you want.

- **Orchestrator** leads the work and coordinates the assigned teammates.
- **Planner** inspects the codebase, works out interaction design, and investigates performance before planning changes.
- **Coder** implements changes, reproduces and fixes bugs, and verifies that affected parts work together.
- **Reviewer** independently verifies the change and reviews security boundaries.

Saved teams and custom roles still work. Reset the team to restore the standard roles and clear assignments. **Use default role prompts** resets preset instructions without clearing assignments.

Delegated teammates run with default per-task token limits of 32,000 tokens for standard roles (80% warning at 25,600) and 35,000 tokens for planner and reconnaissance roles (80% warning at 28,000). Teammates stop opening new files when they reach the 80% warning or 10 tool calls, whichever comes first, and report their findings and any unread paths. The server checks limits when providers report usage, so a single update can cross both thresholds. Explicit user budget or role settings can override these defaults.

### Following a checklist item across teammates

Ask the team to continue an item by name or ID. For example, “Continue the parser item. Check the grammar decision first and tell me which test passed.” The Planner records the scope, dependencies and acceptance criteria on the Checklist. The Coder gets the assignment and relevant notes, including decisions on direct prerequisites. The Orchestrator keeps the item open until it has verification evidence.

The Scratchpad keeps decisions and handoffs separate from verification. A delegated worker’s notes follow its active item automatically. A saved handoff is a report from a teammate. The Reviewer checks the original requirements, patch and test results independently, without team notes or chat.

When the team needs more context, it can look up notes and related teammate threads by checklist item ID. The lookup returns links without copying conversations. The Planner and Coder can also search other active threads in the project for a missing decision and read just the relevant part. Existing custom role instructions stay in place.

## Orchestration limits and reservation conflict mode

Guardrails under **Orchestration limits** and **Reservation conflict mode** prevent runaway subagent loops and conflicting concurrent edits:

- **Max parallel agents** (`1` to `16`, default `4`): Upper bound on active delegated subagents per thread (also bounded by your Usage Saver cap and provider limits).
- **Max review rounds** (`0` to `100`, default `100`): Caps review delegations across the thread when they are not assigned a checklist budget item. Checklist items use their own review allowance.
- **Allow dynamic escalation** (default `On`): Permits Mode D (`hybrid`) and `auto` threads to activate additional capabilities mid-flight when scope, context occupancy, or risk rises.
- **Reservation conflict mode:**
  - **Advisory (`warn`, default):** Surfaces overlapping file reservations held by other active threads in Mission Control without blocking writes.
  - **Enforce (`enforce`):** Blocks overlapping write leases on files already reserved by another active thread until the owner releases or transfers the reservation. Recommended when running multiple parallel implementers in the same repository.

Review rounds limit delegations, not the size of a patch one reviewer can inspect. A saved-patch review starts with a changed-file inventory and a bounded preview. The reviewer can use the same receipt to list omitted paths and page through the remaining changes. Passing checks do not substitute for reviewing those changes.

## Usage Saver and execution budgets

Configure Usage Saver presets and custom budgets in:

- **Web and Desktop:** **Settings -> Providers -> Usage saver & execution budgets** (`/settings/providers`)
- **Mobile:** **Settings -> Threads** or **Settings -> Project overview**

### Presets

| Preset                 | Focus                                                       | Default ceilings                                                                                                        |
| ---------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `efficiency-first`     | Minimize tokens, context injection, and parallel fan-out    | `60,000` total tokens, `3m`, `40` MCP calls, max `2` parallel subagents                                                 |
| `balanced` (default)   | Everyday balance of speed, cost, and verification           | `150,000` total tokens, `10m`, `100` MCP calls                                                                          |
| `quality-first`        | Broader context budget and earlier independent verification | `300,000` total tokens, `20m`, `200` MCP calls                                                                          |
| `maximum-verification` | Highest rigor with mandatory verification preservation      | `500,000` total tokens, `30m`, `300` MCP calls                                                                          |
| `custom`               | Explicit per-dimension ceilings                             | Configure any combination of `maxTotalTokens`, `maxDurationMs`, `maxMcpCalls`, `maxCostUsd`, and `maxParallelSubagents` |

### Preserve verification quality

When **Preserve verification quality** is enabled (default `On`, always `On` in `maximum-verification`), reaching a Usage Saver ceiling throttles extra exploration and fan-out while still allowing required verification steps (tests, typechecks, lint, and independent review) to complete. Turn it off only if you want strict hard stops regardless of unfinished checks.

## Reading Mission Control across Web, Desktop, and Mobile

When a thread activates Scratchpad, Checklist, or Team capabilities, Mission Control (the thread details panel on Web and Desktop, and the Mission Control section on Mobile) displays live adaptive state:

- **Execution Mode and Usage Saver badges:** Show the resolved mode (`Native`, `Augmented`, `Team`, `Hybrid`), active Usage Saver preset, and CoT-safe routing rationale.
- **Mode transition history:** Lists every mid-flight escalation or de-escalation (`escalate`, `deescalate`, `reconfigure`) along with the reason codes and newly activated or released capabilities.
- **Checklist cap requests:** In Full access, the active lead receives eligible extensions immediately and can retry the blocked work. Within the extension limit, each grant can add up to 100 reviews and 6 fixes. In other modes, Mission Control shows requests that need a decision, including the item, reason, and exact counts. Approving queues one continuation for the lead behind any active work. Declining leaves the current allowance unchanged and does not start another turn.

  Outside Full access, a first extension can still apply automatically when the server verifies an exhausted limit and progress across two independent reviews of saved implementation patches from the same checkout and clean base. The second patch must come from a fix the server linked to the first failed review. Direct workspace reviews count toward the limit, but cannot establish progress for this first grant or trigger the unchanged-patch stall check. The first grant requires verified file-backed patches and a locally available base commit. Reviewers can still read saved inline patches from older handoffs, which do not qualify for the automatic first grant.

At the extension ceiling (initially eight grants), a request can add exactly one fix and zero reviews. In Full access, an eligible request grants the fix immediately. If Mission Control shows **Awaiting approval**, use the steps below.

1. Have the active lead request one fix for the item with `ec_checklist(action: "extend_cap", checklistItemId: "<item ID>", additionalFixRounds: 1, additionalReviewRounds: 0, reason: "<remaining finding>")`.
2. Open the thread’s Mission Control checklist. Find **Awaiting approval**, match the item ID and reason, and check the counts captured when the lead requested the extension. The proposed fix and extension limits each increase by one. The review limit stays the same. Older requests may show only the increments.
3. With operate permission on the thread’s environment, choose **Approve** or **Decline**. After approval, the lead receives a continuation and can retry the Coder task. Blockers and dependencies still apply. A decline leaves the existing limits in place. If Mission Control shows **Approved, waiting to resume**, choose **Retry continuation** to queue the lead without granting the rounds again. If the request shows **Expired**, have the lead reread the checklist before requesting a new decision.

On Web and Desktop, open **Details (N)** in the thread’s Mission Control checklist to see resolved cap requests, including expired requests. Requests awaiting a decision and continuation retries stay visible when **Details (N)** is closed.

- **Checklist DAG** shows subtask progress, owners, blockers, and separate verification results. The **child receipt** covers the latest implementation run. Open the receipt to see historical checks from before the final edit. A partial receipt leaves the implementation unverified. **Candidate review** tracks independent review of the saved patch. **Integrated checkout** shows whether checks passed on the destination revision and whether that result is still current.

To verify the destination checkout, open the pinned task diff, select **All files**, then run verification. This checks the leader’s checkout against the pinned base using the task’s saved command. **Scoped only** keeps the check scoped even when the pin has no files.

- **Visual Scratchpad:** Filters notes by epistemic category (`All`, `Verified`, `Hypotheses`, `Decisions`, `Issues`), highlights workspace root scopes, and flags stale notes whose referenced files have changed on disk.
- **Child runs strip:** Labels active and completed delegated workers with their specialist role names and status.
- **File reservations bar:** Displays active file leases with an `Advisory` or `Enforce` conflict-mode badge and highlights overlapping conflicts.
- **Telemetry overhead summary:** Breaks down direct execution vs coordination overhead, token totals, MCP tool calls, context injection bytes, and deduplicated vs repeated file reads.
