# Adaptive Multi-Agent Intelligence & Execution System

Egress Code selects orchestration overhead per turn rather than forcing every task into either a bare single agent or a full multi-agent team. This document describes the adaptive execution architecture, persistence sidecars, verification gates, anti-runaway guards, validated provider capability matrix, Usage Saver budgets, and empirical ablation baseline.

## Core source map

- Schemas and defaults: [`packages/contracts/src/adaptiveExecution.ts`](../../packages/contracts/src/adaptiveExecution.ts)
- Deterministic routing, hysteresis, and Usage Saver profiles: [`packages/provider-core/src/adaptiveRouter.ts`](../../packages/provider-core/src/adaptiveRouter.ts)
- Runtime capability discovery and degradation: [`packages/provider-core/src/server/capabilityDiscovery.ts`](../../packages/provider-core/src/server/capabilityDiscovery.ts)
- Scratchpad, checklist DAG, receipts, and file reservation store: [`apps/server/src/teamScratchpadStore.ts`](../../apps/server/src/teamScratchpadStore.ts)
- Turn-start routing and Mode D transitions: [`apps/server/src/orchestration-v2/ProviderTurnStartService.ts`](../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts)
- Pre-compaction and handoff checkpoint flushing: [`apps/server/src/orchestration-v2/IdleCompactionService.ts`](../../apps/server/src/orchestration-v2/IdleCompactionService.ts), [`apps/server/src/orchestration-v2/ContextHandoffService.ts`](../../apps/server/src/orchestration-v2/ContextHandoffService.ts)
- Telemetry attribution and budget enforcement: [`apps/server/src/orchestration-v2/ExecutionTelemetryMonitor.ts`](../../apps/server/src/orchestration-v2/ExecutionTelemetryMonitor.ts)
- MCP delegation guards, role routing, and stall detection: [`apps/server/src/mcp/OrchestratorMcpService.ts`](../../apps/server/src/mcp/OrchestratorMcpService.ts), [`apps/server/src/mcp/delegatedTaskModes.ts`](../../apps/server/src/mcp/delegatedTaskModes.ts), [`apps/server/src/mcp/WorkspaceRunState.ts`](../../apps/server/src/mcp/WorkspaceRunState.ts)
- Reviewer-independent pre-injected root context: [`apps/server/src/mcp/delegatedRootContext.ts`](../../apps/server/src/mcp/delegatedRootContext.ts)
- Shared client send planning and Mission Control derivation: [`packages/client-runtime/src/teamSendPlan.ts`](../../packages/client-runtime/src/teamSendPlan.ts), [`packages/client-runtime/src/missionControl.ts`](../../packages/client-runtime/src/missionControl.ts)
- 9-mode ablation and 13-metric benchmark harness: [`evals/adaptive-execution/run.ts`](../../evals/adaptive-execution/run.ts)

## Execution modes (Modes A to D) and in-flight transitions

Users configure `AdaptiveExecutionSettings.executionMode` (`auto`, `native`, `augmented`, `team`, `hybrid`, or `manual`) alongside `CapabilityActivationPolicy` (`scratchpadPolicy`, `checklistPolicy`, `teamPolicy`, each `auto`, `enabled`, or `disabled`) in [`adaptiveExecution.ts`](../../packages/contracts/src/adaptiveExecution.ts). At turn start, [`ProviderTurnStartService.ts`](../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts) evaluates `extractTaskSignalProfile` and `evaluateAdaptiveExecution` in [`adaptiveRouter.ts`](../../packages/provider-core/src/adaptiveRouter.ts) to resolve one of four runtime modes:

| Resolved mode | Label  | Active capabilities                                               | Typical trigger                                                                                                               |
| ------------- | ------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `native`      | Mode A | None (zero orchestration injection)                               | Trivial or localized single-file tasks, slash commands, or explicit `native` mode.                                            |
| `augmented`   | Mode B | Selective `scratchpad` and/or `checklist` (optional `compaction`) | Moderate multi-file tasks needing persistent findings or verification tracking without subagent fan-out.                      |
| `team`        | Mode C | `team`, `scratchpad`, `checklist`, `reservations`, `review`       | Complex or multi-workstream tasks, cross-surface parity work, or security-sensitive diffs requiring independent verification. |
| `hybrid`      | Mode D | Starts lean (Mode A or B) and adapts mid-flight                   | Uncertain or evolving scope where starting with a full team upfront would waste tokens.                                       |

Key invariants:

- **Zero-overhead Mode A control:** When a turn resolves to `native`, `resolveAdaptiveContextByteBudget` returns `0` injection bytes, no scratchpad or checklist prompt scaffolding is injected, and pre-compaction / handoff hooks leave pure Mode A threads untouched.
- **CoT-safe rationales:** Every `AdaptiveExecutionDecision` and `ExecutionModeTransition` passes through `sanitizeRationaleSummary`, which strips chain-of-thought tags (`<thinking>`, `<thought>`, `<reasoning>`, `<analysis>`, `<reflection>`, `<scratchpad_cot>`, `<internal_monologue>`), normalizes dashes, and caps text at 500 characters.
- **Mode D in-flight transitions with hysteresis:** [`evaluateInFlightTransition`](../../packages/provider-core/src/adaptiveRouter.ts) evaluates live signals across turns (`contextOccupancyRatio >= 0.75`, risk crossing `escalationRiskThreshold` [default `0.7`] or `critical`, stalled workers, or new workstreams). It escalates upward immediately when `allowDynamicEscalation` is enabled, provider capabilities permit the target capability, and requested mode is not locked to `native` or `manual`. To prevent mode flapping, downward de-escalation requires at least `HYSTERESIS_MIN_TURNS_FOR_DEESCALATION` (`2`) consecutive calm turns and risk remaining at least `HYSTERESIS_RISK_MARGIN` (`0.15`) below the escalation threshold.
- **Pre-compaction and handoff checkpoint flushing:** Before idle context compaction in [`IdleCompactionService.ts`](../../apps/server/src/orchestration-v2/IdleCompactionService.ts) (`buildPreCompactionCheckpointNote`) or provider handoff / thread fork in [`ContextHandoffService.ts`](../../apps/server/src/orchestration-v2/ContextHandoffService.ts) (`prepareProviderHandoff`, `prepareForkDelta`), active adaptive, hybrid, or team threads flush a CoT-stripped `checkpoint` note (verified facts, unresolved blockers, and failed approaches) into the Scratchpad store and record a recovery event in [`ExecutionTelemetryMonitor.ts`](../../apps/server/src/orchestration-v2/ExecutionTelemetryMonitor.ts).
- **Shared client planning and observability:** [`teamSendPlan.ts`](../../packages/client-runtime/src/teamSendPlan.ts) resolves effective team selections, execution settings, and model options across Web, Desktop, and Mobile, while [`missionControl.ts`](../../packages/client-runtime/src/missionControl.ts) derives normalized DAG readiness, epistemic scratchpad filters, specialist role labels, reservation conflict badges, and telemetry overhead summaries from persisted scratchpad state.

## Intelligent Scratchpad sidecar architecture

[`teamScratchpadStore.ts`](../../apps/server/src/teamScratchpadStore.ts) stores human-readable Markdown alongside structured JSON sidecars under each top-level team thread directory (`scratchpads/<dir>/`), serialized per canonical file path via process-wide Effect `Ref` + `Deferred` permits (`sharedFileLocks`) with Windows-safe locked-rename retries (`20` attempts at `100ms`):

- `scratchpad.md` + `scratchpad-index.json` (bounded to `MAX_INDEXED_SCRATCHPAD_ENTRIES = 500`, `MAX_INDEXED_MODE_TRANSITIONS = 50`, and `MAX_SCRATCHPAD_INDEX_BYTES = 512 KiB`).
- `checklist.md` + `checklist-meta.json` (DAG links, extended statuses, blocked/failed reasons, and verification evidence).
- `reservations.json`, `receipts.json` (capped at `100`), and `delegated-tasks.json` (capped at `200`).

Scratchpad intelligence mechanisms:

1. **Epistemic tagging and scopes:** Each indexed entry stores `ScratchpadEntryMetadata` (`kind`: `verified_fact`, `hypothesis`, `decision`, `constraint`, `file_ref`, `unresolved_problem`, `dependency`, `failed_approach`, `checkpoint`, `handoff`, or `note`; `scope`: `task`, `team`, `project`, or `workspace`; `verified`, `confidence`, `version`, `supersedesId`, `expiresAt`).
2. **CoT stripping and SHA-256 deduplication:** `mutateTeamScratchpad` strips reasoning tags before indexing, computes a SHA-256 `contentHash` over normalized text (`normalizeNoteForDedup`), and merges duplicate writes via `tryMergeDuplicateScratchpadEntry` (preserving and unioning `files`, `fileHashes`, and `tags` instead of bloating the log).
3. **File-hash staleness detection:** When an entry cites workspace files, `computeEntryFileHashes` hashes up to `MAX_HASHED_FILES_PER_ENTRY` (`50`) files under `MAX_HASHABLE_FILE_BYTES` (`1 MiB`). On read or relevance query, `evaluateMetadataStaleness` compares current disk hashes against stored `fileHashes`, marking entries `stale: true` with a concrete `staleReason` when referenced files changed or disappeared.
4. **Canonicalized multi-root isolation:** File and root paths are canonicalized (including Windows path normalization via `normalizeProjectPathForDispatch` / `sanitizeWinPath`) so multi-root workspaces do not leak notes or hash checks across repositories.
5. **Relevance-ranked bounded retrieval:** `queryScratchpadRelevant` scores entries by root match, overlapping file paths, query keywords, epistemic verification status, and recency, filters stale or hypothesis entries when requested, and enforces the caller's byte cap from `resolveAdaptiveContextByteBudget` (`1_024` to `32_768` bytes, scaled by Usage Saver multiplier and context window).

## Evidence-based Checklist DAG and file reservations

[`teamScratchpadStore.ts`](../../apps/server/src/teamScratchpadStore.ts) extends Markdown checklists with structured DAG metadata stored in `checklist-meta.json`:

- **DAG relationships and lifecycle states:** Items support `parentId` (hierarchical subtask rollups), `discoveredFromId` (work discovered during another task), `dependsOn`, and five lifecycle states (`pending`, `in_progress`, `blocked`, `failed`, `completed`) with `blockedReason`.
- **Child-subtask completion gate:** `mutateTeamChecklist` rejects marking a parent item `completed` while any child subtask remains incomplete.
- **Verification evidence and receipt auto-linking:** Items record up to `MAX_VERIFICATION_EVIDENCE_PER_ITEM` (300, retaining the newest entries) `VerificationEvidence` entries (`test`, `typecheck`, `lint`, `build`, `diff_verified`, `acceptance_criteria`, `independent_review`, `completion_receipt`). `recordTeamCompletionReceipt` links delegated completion receipts to checklist items, and evidence-gated items require passing verification evidence before closure.
- **In-place failure reassignment:** `reassignChecklistItem`, `claimChecklistItemForDelegation`, and `releaseChecklistItemClaim` allow a stalled or failed subtask to be reclaimed and delegated to a fresh worker without restarting the parent thread or losing completed sibling milestones.
- **File reservation conflict protection:** `reserveTeamFiles` and `findOverlappingTeamReservations` enforce `AdaptiveOrchestrationPolicy.reservationConflictMode`:
  - `warn` (default, advisory): reports overlapping reservations held by other threads without blocking edits.
  - `enforce` (blocking): rejects conflicting write leases on paths already reserved by another active thread until released (`releaseTeamReservation`, `releaseTeamReservationsByOwner`) or transferred (`transferTeamReservationsByOwner`).

### Item-scoped handoffs

Use the same `checklistItemId` on a delegation and on `ec_scratchpad` reads or appends. The [scratchpad handler](../../apps/server/src/mcp/toolkits/scratchpad/handlers.ts) infers the active assignment on append. The [store](../../apps/server/src/teamScratchpadStore.ts) keeps this optional link in note metadata. Deduplication respects the link, so two items can record identical decisions. Settling a task with `recordToScratchpad` stores the resulting entry ID on the task. Use `ec_scratchpad` with `id` for that exact entry.

A scoped read defaults to five matching notes within 2,048 bytes of note text. It also returns the current item, direct prerequisites and up to four related thread links. It checks team membership and the caller’s thread-search access, skips the caller and leaves transcript delivery untouched. Use `ec_thread_search` for missing context in other project threads. It excludes subagents. A scoped repeat read compares the actual result, including item status and links, so an unrelated append can return `unchanged` with the current file revision. Pass `force: true` to request the body again.

The [delegated context loader](../../apps/server/src/mcp/delegatedRootContext.ts) renders a Coder’s assignment once, keeps direct prerequisites and other active owners visible, and gives linked decisions priority over general notes. It ranks matching skills ahead of directory entries. Each role applies the supplied workspace instructions and reads missing rules, nested instructions or required skill bodies for its scope. [ACP sessions](../../packages/provider-core/src/server/orchestrationInstructions.ts) reuse unchanged instruction sections across adaptive transitions and receive a full brief after role, tool or interaction changes.

## Reviewer independence and anti-runaway guards

### Independent reviewer context filtering

When [`loadPreinjectedRootContext`](../../apps/server/src/mcp/delegatedRootContext.ts) builds `<preinjected_workspace_context>` for a delegated child, it checks `isIndependentReviewerRole` (`reviewer`, `security-reviewer`, and review-role aliases from [`delegatedTaskModes.ts`](../../apps/server/src/mcp/delegatedTaskModes.ts)):

- Skips the scratchpad query entirely, including entries a teammate marked verified. The MCP handler also denies direct scratchpad access to independent reviewers.
- For a bound review, supplies the original item, its direct prerequisites and matching completion receipts. The reviewer verifies the actual diff and commands independently.
- Restricts read-only specialist roles (`architect`, `researcher`, `reviewer`, `security-reviewer`) via `readOnlySpecialistDelegationModes` / `reviewerDelegationModes` so they cannot mutate workspace files.

### Anti-runaway guards

[`OrchestratorMcpService.ts`](../../apps/server/src/mcp/OrchestratorMcpService.ts), [`delegatedTaskModes.ts`](../../apps/server/src/mcp/delegatedTaskModes.ts), and [`WorkspaceRunState.ts`](../../apps/server/src/mcp/WorkspaceRunState.ts) enforce five server-side bounds:

1. **Parallel subagent cap (`maxParallelAgents`):** Effective concurrency is `max(1, min(orchestrationPolicy.maxParallelAgents, usageSaverProfile.maxParallelAgentsCap))`, where policy allows `1` to `16` (default `4`).
2. **Review round cap (`maxReviewRounds`):** Counts prior review-round delegations (`isReviewRoundRole`) per checklist item and rejects further review loops once `priorReviewRounds >= orchestrationPolicy.maxReviewRounds` (range `0` to `100`, default `100`).
3. **Duplicate checklist assignment rejection:** Before launching a delegated task for a `checklistItemId`, `OrchestratorMcpService.ts` inspects active peer `app_owned` subagents and rejects delegating an item already assigned to an active worker.
4. **Leaf Inspector read and concurrency caps:** Limits active leaf inspectors per thread (`DEFAULT_MAX_ACTIVE_LEAF_INSPECTORS_PER_THREAD = 3`) and enforces per-run read budgets in `WorkspaceRunState.ts` (`INSPECTOR_SOFT_CALL_WARN = 18`, `INSPECTOR_HARD_CALL_CAP = 25`, `INSPECTOR_SOFT_LINE_WARN = 2_000`, `INSPECTOR_HARD_LINE_CAP = 3_000`).
5. **Stall detection (`WorkspaceRunState`):** Tracks repeated identical workspace reads/searches per run (`STALL_REPEAT_WARN_THRESHOLD = 3`, `STALL_REPEAT_BLOCK_THRESHOLD = 6`), emits stall warnings/blocks, and forwards repeated/deduplicated read counts to `ExecutionTelemetryMonitor` so Mode D or the orchestrator can reassign stalled work.

## Validated 11-driver capability matrix

Static adapter declarations never override live runtime health. [`resolveValidatedProviderCapabilities`](../../packages/provider-core/src/server/capabilityDiscovery.ts) merges each adapter's static `adaptiveExecution` block with runtime model metadata (context window, reasoning option descriptors) and live constraints:

- `mcpSessionActive === false` disables `supportsMcpTools` (`mcp_session_inactive`).
- `cliAvailable === false` marks `isSessionReady = false` and zeros `supportsMcpTools`, `supportsSubagents`, and `maxConcurrentSubagents` (`cli_unavailable`).
- `authenticated === false` or `authStatus === "unauthenticated"` marks `isSessionReady = false` and disables subagents (`provider_unauthenticated`).
- Supervised `approval-required` runtime mode zeros `maxConcurrentSubagents` if the adapter cannot originate approvals from subagents (`subagent_approvals_unsupported_in_supervised_mode`).
- Handoff recommendations are clamped to `max(1_024, floor(effectiveContextWindowTokens * 2))` characters.

Static baseline capabilities across all 11 provider drivers:

| Driver                                                                                                               | Compaction | Default context window | Native task mgmt | Structured output | Reasoning effort | Cost telemetry |          Max concurrent subagents |
| -------------------------------------------------------------------------------------------------------------------- | :--------: | ---------------------: | :--------------: | :---------------: | :--------------: | :------------: | --------------------------------: |
| `claude` ([`ClaudeAdapterV2.ts`](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts))                |    Yes     |              `200,000` |       Yes        |        No         |       Yes        |      Yes       |                               `4` |
| `codex` ([`CodexAdapterV2.ts`](../../apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts))                   |    Yes     |              `200,000` |       Yes        |        Yes        |       Yes        |      Yes       |                               `6` |
| `antigravity` ([`AntigravityAdapterV2.ts`](../../apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts)) |     No     |            `1,000,000` |       Yes        |        No         |       Yes        |      Yes       |                               `0` |
| `cursor` ([`provider-cursor`](../../packages/provider-cursor/src/server/adapter.ts))                                 |    Yes     |              `200,000` |       Yes        |        No         |       Yes        |      Yes       |                               `4` |
| `fx` ([`provider-fx`](../../packages/provider-fx/src/server/adapter.ts))                                             |     No     |  Model-driven (`null`) |        No        |        No         |       Yes        |       No       |                               `4` |
| `grok` ([`provider-grok`](../../packages/provider-grok/src/server/adapter.ts))                                       |    Yes     |              `256,000` |       Yes        |        No         |       Yes        |      Yes       |                               `4` |
| `kiro` ([`provider-kiro`](../../packages/provider-kiro/src/server/adapter.ts))                                       |    Yes     |  Model-driven (`null`) |       Yes        |        No         |       Yes        |       No       |                               `4` |
| `muse` ([`provider-muse`](../../packages/provider-muse/src/server/adapter.ts))                                       |    Yes     |  Model-driven (`null`) |       Yes        |        No         |       Yes        |      Yes       |                               `4` |
| `opencode` ([`provider-opencode`](../../packages/provider-opencode/src/server/v2/adapter.ts))                        |    Yes     |  Model-driven (`null`) |       Yes        |        No         |       Yes        |      Yes       |                               `4` |
| `pi` ([`provider-pi`](../../packages/provider-pi/src/server/adapter.ts))                                             |    Yes     |  Model-driven (`null`) |        No        |        No         |       Yes        |      Yes       |                               `4` |
| `acp-registry` ([`provider-acp-registry`](../../packages/provider-acp-registry/src/server/adapter.ts))               |    Yes     |  Model-driven (`null`) |    Per-agent*    |        No         |   Copilot only   |  Devin / GLM   | `4` (Claude/Devin/Copilot) or `0` |

_\*For `acp-registry`, `supportsNativeTaskManagement` and `maxConcurrentSubagents: 4` are enabled for `claude`, `devin`, and `copilot` registry agents and `0` otherwise._

## Usage Saver and budget enforcement

[`resolveUsageSaverProfile`](../../packages/provider-core/src/adaptiveRouter.ts) and [`resolveExecutionBudgetLimits`](../../apps/server/src/orchestration-v2/ExecutionTelemetryMonitor.ts) translate `UsageSaverSettings` into both routing thresholds and runtime ceilings:

| Preset                 | Soft warn |        Max total tokens | Max duration | Max MCP calls |  Context multiplier | Parallel cap | Threshold offset (S / C / T) |
| ---------------------- | --------: | ----------------------: | -----------: | ------------: | ------------------: | -----------: | ---------------------------- |
| `efficiency-first`     |       75% |                `60,000` |       `180s` |          `40` |             `0.55x` |          `2` | `+0.12 / +0.12 / +0.15`      |
| `balanced` (default)   |       80% |               `150,000` |       `600s` |         `100` |             `1.00x` |         `16` | `0 / 0 / 0`                  |
| `quality-first`        |       85% |               `300,000` |     `1,200s` |         `200` |             `1.40x` |         `16` | `-0.08 / -0.08 / -0.08`      |
| `maximum-verification` |       85% |               `500,000` |     `1,800s` |         `300` |             `1.75x` |         `16` | `-0.14 / -0.14 / -0.14`      |
| `custom`               |       80% | Custom (`customBudget`) |       Custom |        Custom | Derived from budget |       Custom | Derived from budget          |

**Verification quality preservation (`preserveVerificationQuality`):** Default `true` (and forced `true` in `maximum-verification`). In [`evaluateExecutionBudgetStatus`](../../apps/server/src/orchestration-v2/ExecutionTelemetryMonitor.ts), when a run exceeds a token, duration, MCP call, or cost ceiling, non-verification fan-out is throttled or blocked, while required verification steps (`isVerificationStep === true`, such as scoped tests, typechecks, lint, or independent review) remain exempted (`verificationExempted: true`) so budget caps do not silently degrade correctness.

[`ExecutionTelemetryMonitor.ts`](../../apps/server/src/orchestration-v2/ExecutionTelemetryMonitor.ts) separates every token and byte sample by attribution (`direct` vs `coordination`) and category (`execution`, `planning`, `orchestration`, `handoff`, `context_injection`, `review`, `verification`), publishing `ExecutionTelemetrySnapshot` metrics directly to Mission Control.

## Task-specific startup orientation and completion evidence

To eliminate redundant startup discovery without bloating Mode A (`native`) or leaking peer speculation, turn-start and delegation paths inject bounded, role-scoped structured evidence:

- **Solo orientation brief ([`soloOrientationBrief.ts`](../../apps/server/src/orchestration-v2/soloOrientationBrief.ts)):** For `augmented` (Mode B) and `hybrid` (Mode D) turns with `scratchpad`, `checklist`, or `review` enabled (`isSoloOrientationEligible`), `formatSelectiveAdaptiveTeamState` prepends a bounded `Current thread context:` block inside `<preinjected_team_state>` before `Checklist:` and `Scratchpad:`. It includes only lexically validated bound workspace roots (`resolveBoundSoloWorkspaceRoot`) and, when exactly one in-scope active checklist item exists (`selectUniqueActiveChecklistItem`), its owned workspace-relative files (`sanitizeWorkspaceRelativePath`, filtering `.git`, `.env`, `.ec`, and private state prefixes), acceptance criteria, `Expected check (not evidence)`, latest recorded evidence, and blocker reason. Mode A (`native`) retains zero orchestration injection (`0` bytes).
- **Coder exact assignment scoping ([`delegatedRootContext.ts`](../../apps/server/src/mcp/delegatedRootContext.ts)):** When `loadPreinjectedRootContextWithSelection` serves a verified Coder/implementer role (`coder`, `implementer`, `implementation` with `!omitPeerNotes`) and a normalized-root-matched `activeChecklistItemId`, the `Assigned checklist item (sole assigned scope):` section and expanded active checklist details are scoped exclusively to that assigned item. Non-Coder roles and foreign-root items do not receive Coder assignment scope; independent Reviewers keep their isolated diff/receipt verification packet (`excludeHypotheses: true`, `includeStale: false`).
- **Lead completion wake evidence ([`delegatedCompletionBanner.ts`](../../apps/server/src/orchestration-v2/delegatedCompletionBanner.ts), [`ProviderTurnStartService.ts`](../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts)):** When delegated tasks wake the lead, `ProviderTurnStartService` validates each receipt against expected `childThreadId` (local or remote) and `checklistItemId` plus `readTeamDelegatedTaskContext` success before attaching structured evidence to `formatDelegatedCompletionBanner`. Missing (`none`) or mismatched (`invalid`) receipts surface `Verification: unknown (...)` and `Next action: Verify missing evidence before accepting or continuing.`; failing checks are preserved without source-collapsing or copying raw `check.summary` command strings; and review-role wakes emit neutral `Next action: Read the reviewer verdict.` cues without parsing prose for approval.
- **Offline prompt-delta and grader verification ([`agent-orientation.ndjson`](../../evals/mcp-tool-use/cases/agent-orientation.ndjson), [`agentOrientation.test.ts`](../../evals/mcp-tool-use/agentOrientation.test.ts)):** `evals/mcp-tool-use/run.ts` exercises the exported production formatters under `--orientation-mode candidate|baseline` and `--dry-run` for Mode B solo turns, missing/failed team-lead wakes, and Mode A native parity. Live model pass rates on these cases remain unmeasured until run against a configured provider key or proxy.

### Verification evidence

- A child completion receipt records the edit epoch on each check and the final edit epoch on the receipt. Edited work requires a check from the final epoch to pass. When no check ran at that epoch, the most recent pre-edit result per check source can still indicate failure. A pre-edit green leaves the receipt partial. Older receipts without epoch data remain in history.
- Candidate review names the selected immutable target receipt and the independent replay receipt. Both receipts must still match the pinned candidate, checklist policy, and assigned reviewer. Candidate replay can settle the candidate checklist item through its assigned reviewer.
- Integrated checkout verification binds the lead's destination directory, pinned command and base, Git HEAD, index, and working tree content. The sidecar fences concurrent attempts and removes the previous readiness when a new full attempt starts. The server checks the revision again after verification and when displaying evidence or closing a gated checklist item. Scoped checks, command overrides, cancelled runs, and caller-supplied checklist entries cannot produce current checkout evidence.

The [completion status reducer](../../apps/server/src/mcp/completionReceiptStatus.ts), [review verification service](../../apps/server/src/review/ReviewVerificationService.ts), and [team scratchpad store](../../apps/server/src/teamScratchpadStore.ts) maintain these records.

## Empirical ablation baseline

[`evals/adaptive-execution/run.ts`](../../evals/adaptive-execution/run.ts) imports production contracts, `adaptiveRouter`, `orchestrationInstructions`, and `teamScratchpadStore` directly against isolated per-trial temporary directories. Measured baseline across all 9 ablation configurations and 5 controlled tiers (`--mode deterministic --samples 3 --model claude-sonnet-4-6`, 135 isolated real-store trials):

| Configuration                 | Func Corr | Accept Crit | Test Pass | Regress | Complete | Code Qual | Context Ret | Recovery | Human Int | Tokens (mean / p95) | Duration ms | Coord Ratio |  Est Cost |
| ----------------------------- | --------: | ----------: | --------: | ------: | -------: | --------: | ----------: | -------: | --------: | ------------------: | ----------: | ----------: | --------: |
| `native-single`               |     37.6% |       34.0% |     59.3% |   22.3% |    20.0% |     67.3% |       75.0% |    20.0% |      1.20 |         2865 / 4001 |        5299 |       14.5% | `$0.0288` |
| `single-scratchpad`           |     63.6% |       62.0% |     77.7% |   15.7% |    40.0% |     80.6% |      100.0% |    40.0% |      1.00 |         3608 / 5070 |        5026 |       38.9% | `$0.0304` |
| `single-checklist`            |     61.8% |       57.0% |     76.0% |   10.7% |    45.7% |     78.8% |       75.0% |    50.0% |      0.80 |         3609 / 5022 |        4979 |       39.1% | `$0.0308` |
| `single-scratchpad-checklist` |     82.8% |       80.0% |     89.3% |    4.0% |    66.7% |     90.2% |      100.0% |    70.0% |      0.60 |         3772 / 5512 |        4694 |       46.9% | `$0.0311` |
| `team-bare`                   |     45.0% |       42.0% |     66.0% |   22.3% |    26.8% |     68.8% |       75.0% |    40.0% |      0.80 |        7932 / 11013 |        6416 |       68.2% | `$0.0536` |
| `team-scratchpad`             |     71.0% |       70.0% |     84.3% |   15.7% |    48.6% |     82.1% |      100.0% |    60.0% |      0.60 |        8226 / 11668 |        6161 |       71.9% | `$0.0543` |
| `team-checklist`              |     69.2% |       65.0% |     82.7% |   10.7% |    58.6% |     80.3% |       75.0% |    70.0% |      0.40 |        8243 / 11619 |        6127 |       71.9% | `$0.0547` |
| `team-full`                   |     97.8% |       96.0% |    100.0% |    0.0% |    96.0% |     97.0% |      100.0% |   100.0% |      0.00 |        8389 / 11594 |        5579 |       76.5% | `$0.0535` |
| `adaptive-auto`               |    100.0% |      100.0% |    100.0% |    0.0% |   100.0% |     97.6% |      100.0% |   100.0% |      0.00 |        5433 / 11640 |        4565 |       52.3% | `$0.0380` |

Key baseline findings:

- **Trivial control parity (`trivial-localized-fix`):** `adaptive-auto` routes to Mode A (`native`) with `1,304` measured instruction bytes, `0` injection bytes, `989` tokens, and `$0.0067` estimated cost, matching `native-single` (`1,304` bytes, `988` tokens, `$0.0067`) instead of paying `team-full`'s `7,379` instruction bytes, `5,471` tokens, and `$0.0281` cost.
- **Suite-wide Pareto advantage:** Compared to `team-full`, `adaptive-auto` lowers mean token usage by **35.2%** (`5,433` vs `8,389`), estimated cost by **28.9%** (`$0.0380` vs `$0.0535`), mean duration by **18.2%** (`4,565ms` vs `5,579ms`), and coordination ratio from `76.5%` to `52.3%` while raising functional correctness from `37.6%` to `100.0%` and context retention from `75.0%` to `100.0%` relative to `native-single`.

## Architectural tradeoffs and remaining limitations

- **Heuristic signal extraction vs LLM pre-routing:** `extractTaskSignalProfile` is deterministic, zero-token, and adds negligible latency at turn start, which preserves Mode A parity. The tradeoff is sensitivity to unusual prompt phrasing; Mode D (`hybrid`) in-flight escalation and explicit `manual` / per-thread overrides mitigate under-classification.
- **File-backed JSON sidecars vs SQLite tables:** Keeping `scratchpad-index.json` and `checklist-meta.json` beside human-readable Markdown makes team state inspectable, portable, and isolated per thread without bloating the V2 event log. However, `sharedFileLocks` coordinates mutations within a single owning server process rather than across concurrent external writers editing the same files on disk.
- **Deterministic harness modeling vs live model variance:** In `evals/adaptive-execution`, `--mode deterministic` measures exact production prompt bytes, store invariants, DAG/evidence rejections, and reservation conflicts, while deterministically modeling LLM output tokens and rework via a seeded PRNG. Live model runs (`--mode live`) exhibit non-deterministic tool adherence, variable reasoning token volume, and provider-specific latency that must be re-baselined per model release.
- **Provider capability asymmetry:** Drivers without native compaction (`antigravity`, `fx`) or native cost telemetry (`fx`, `kiro`, selected `acp-registry` agents) rely more heavily on pre-handoff scratchpad checkpoints and modeled token-rate cost estimates in `ExecutionTelemetryMonitor`.
- **Advisory default for file reservations:** `reservationConflictMode` defaults to `warn` to avoid surprising single-operator workflows with unexpected write denials; teams running high-concurrency parallel edits across overlapping directories should switch to `enforce`.
