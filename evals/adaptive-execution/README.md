# Adaptive Execution Ablation Suite

Measures Egress Code's adaptive execution architecture (Spec Section 14) across all **9 ablation configurations**, **5 controlled task complexity tiers**, and **13 empirical metrics** by importing production source code directly:

- Contracts and schemas: `@egresscode/contracts` (`AdaptiveExecutionSettings`, `UsageSaverSettings`, `ExecutionTelemetrySnapshot`, `OrchestrationV2ProviderCapabilities`, `CompletionReceiptSummary`, `VerificationEvidence`)
- Routing and budgets: `@egresscode/provider-core/adaptiveRouter` (`evaluateAdaptiveExecution`, `evaluateInFlightTransition`, `resolveAdaptiveContextByteBudget`)
- Prompt injection: `@egresscode/provider-core/server/orchestrationInstructions` (`ecCodeOrchestrationSections`, `ecAcpPromptWithInstructions`)
- Persistence and coordination store: `apps/server/src/teamScratchpadStore.ts` (`mutateTeamScratchpad`, `queryScratchpadRelevant`, `mutateTeamChecklist`, `reassignChecklistItem`, `reserveTeamFiles`, `releaseTeamReservation`, `recordTeamCompletionReceipt`, `recordAdaptiveStateToScratchpadStore`, `readTeamScratchpad`) executed against isolated temporary directories per trial

Zero prompts, tool descriptions, or schemas are copied into this suite.

## 9 Ablation Configurations

1. `native-single`: Native single-agent execution (Mode A; Scratchpad, Checklist, and Team disabled)
2. `single-scratchpad`: Single agent with persistent Scratchpad only (Mode B)
3. `single-checklist`: Single agent with evidence-gated Checklist only (Mode B)
4. `single-scratchpad-checklist`: Single agent with both Scratchpad and Checklist (Mode B)
5. `team-bare`: Multi-agent Team orchestration without Scratchpad, Checklist, or enforced reservations (Mode C)
6. `team-scratchpad`: Multi-agent Team orchestration with Scratchpad only (Mode C)
7. `team-checklist`: Multi-agent Team orchestration with Checklist only (Mode C)
8. `team-full`: Full multi-agent Team orchestration with Scratchpad, Checklist, and enforced reservations (Mode C)
9. `adaptive-auto`: Automatic adaptive execution (`executionMode: "auto"`, Mode A-D routing, balanced Usage Saver, in-flight escalation, enforced reservations)

## 5 Benchmark Tiers

| Case ID                             | Tier                | What It Tests                                                                                                                                                                                   |
| ----------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trivial-localized-fix`             | `trivial` (control) | Single-file rounding bug where Mode A (`native`) is optimal and `team-full` adds unnecessary prompt/token/cost overhead.                                                                        |
| `stateful-compaction-investigation` | `moderate`          | Multi-file restart recovery investigation with mid-task context compaction (84% occupancy) and file-hash staleness detection.                                                                   |
| `milestone-dag-evidence-refactor`   | `complex`           | Parent/child milestone DAG refactor rejecting premature parent closure and enforcing `VerificationEvidence` + `CompletionReceipt` auto-linking.                                                 |
| `multi-root-security-conflict`      | `multi_workstream`  | Multi-root (`core-api` + `auth-gateway`) OAuth/RBAC task with concurrent file-reservation conflict enforcement and independent `security-reviewer` verification.                                |
| `hybrid-escalating-stall-recovery`  | `simple` -> `team`  | Uncertain cache bug starting lean in Mode D (`hybrid`), escalating mid-flight via `evaluateInFlightTransition`, and recovering a stalled worker via `reassignChecklistItem` without restarting. |

## Methodology: `--mode deterministic` vs `--mode live`

This harness explicitly distinguishes deterministic harness ablation runs from live paid-model API runs and never fabricates live model outputs:

- **`--mode deterministic` (default, CI-safe):**
  - Directly executes real production `evaluateAdaptiveExecution`, `evaluateInFlightTransition`, `resolveAdaptiveContextByteBudget`, `ecCodeOrchestrationSections`, `ecAcpPromptWithInstructions`, and `teamScratchpadStore` on isolated temporary directories per trial.
  - Directly measures exact UTF-8 prompt instruction bytes, subagent instruction bytes, bounded scratchpad injection bytes, agent communication bytes, MCP tool call counts, DAG/evidence gate rejections, enforced reservation conflict rejections, staleness detection, and multi-root isolation.
  - Deterministically models LLM completion tokens, turn latency, and unmitigated fault rework using a per-trial seeded PRNG (`mulberry32`) so repeated `--samples` runs produce reproducible `mean`, `median`, `p95`, and `stdDev` distributions without API cost.
- **`--mode live` (real model APIs):**
  - Requires `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or a configured `~/.codex/config.toml` `vibeproxy` endpoint. If credentials are missing, `--mode live` fails fast with an explicit error instead of synthesizing fake responses.
  - Dispatches real prompts generated by `ecAcpPromptWithInstructions` to the target model endpoint, records real API token usage and wall-clock latency, and labels output artifacts with `"runMode": "live"`.

## Run

From `evals/`:

```sh
# Deterministic 9-mode ablation across all 5 cases (3 seeded samples per cell = 135 trials)
pnpm adaptive-execution --out runs/baseline --mode deterministic --samples 3

# Compare a new run against an earlier baseline report
pnpm adaptive-execution --out runs/candidate --mode deterministic --samples 3 --baseline runs/baseline/results.json

# Filter specific cases or configurations
pnpm adaptive-execution --out runs/subset --case trivial-localized-fix,multi-root-security-conflict --config native-single,team-full,adaptive-auto --samples 2

# Live API run (requires credentials in repo root .env or vibeproxy)
pnpm adaptive-execution --out runs/live-check --mode live --model claude-haiku-4-5 --case trivial-localized-fix --config native-single,adaptive-auto --samples 1
```

### CLI Flags

- `--out <dir>` (required): Output directory for `results.json`, `results.jsonl`, and `summary.md`.
- `--mode <deterministic|live>`: Execution mode (default: `deterministic`).
- `--model <id>`: Target model / pricing reference (default: `claude-sonnet-4-6`).
- `--samples <n>`: Repeated trials per `(case, config)` pair, 1-50 (default: `3`).
- `--case <ids>`: Optional case ID filter (repeatable or comma-separated).
- `--config <ids>`: Optional configuration ID filter (repeatable or comma-separated).
- `--baseline <path>`: Optional path to an earlier `results.json` report for metric delta comparisons.

## Cost Model

Pricing is computed from transparent reference rates in `MODEL_PRICING_PER_MILLION` (`cases.ts`):

| Model                         | Input ($ / 1M) | Cached Input ($ / 1M) | Output ($ / 1M) |
| ----------------------------- | -------------: | --------------------: | --------------: |
| `claude-sonnet-4-6` (default) |          $3.00 |                 $0.30 |          $15.00 |
| `claude-haiku-4-5`            |          $0.80 |                 $0.08 |           $4.00 |
| `gpt-5.4`                     |          $2.50 |                 $0.25 |          $10.00 |
| `gpt-5.4-mini`                |          $0.40 |                 $0.04 |           $1.60 |
| `gpt-6-luna`                  |          $0.50 |                 $0.05 |           $2.00 |
| `gpt-6.1-terra`               |          $1.50 |                 $0.15 |           $6.00 |

- **`--mode deterministic` cost:** `$0.00` real API spend (estimated cost column reflects modeled tokens priced at `--model`).
- **`--mode live` cost:** Depends on `--model`, `--samples`, and selected `--case` / `--config` count (approx. `$0.05` to `$0.50` for a small subset on `claude-haiku-4-5` or `gpt-5.4-mini`).

## Measured Deterministic Ablation Baseline (`--samples 3`, `claude-sonnet-4-6`)

Executed with `node --env-file-if-exists=../.env adaptive-execution/run.ts --out <tmp> --samples 3 --mode deterministic` (135 isolated real-store trials across all 9 configurations and 5 cases):

| Configuration                 | Func Corr | Accept Crit | Test Pass | Regress | Complete | Code Qual | Context Ret | Recovery | Human Int | Tokens (mean / p95) | Duration ms | Coord Ratio | Est Cost |
| ----------------------------- | --------: | ----------: | --------: | ------: | -------: | --------: | ----------: | -------: | --------: | ------------------: | ----------: | ----------: | -------: |
| `native-single`               |     37.6% |       34.0% |     59.3% |   22.3% |    20.0% |     67.3% |       75.0% |    20.0% |      1.20 |         2865 / 4001 |        5299 |       14.5% |  $0.0288 |
| `single-scratchpad`           |     63.6% |       62.0% |     77.7% |   15.7% |    40.0% |     80.6% |      100.0% |    40.0% |      1.00 |         3608 / 5070 |        5026 |       38.9% |  $0.0304 |
| `single-checklist`            |     61.8% |       57.0% |     76.0% |   10.7% |    45.7% |     78.8% |       75.0% |    50.0% |      0.80 |         3609 / 5022 |        4979 |       39.1% |  $0.0308 |
| `single-scratchpad-checklist` |     82.8% |       80.0% |     89.3% |    4.0% |    66.7% |     90.2% |      100.0% |    70.0% |      0.60 |         3772 / 5512 |        4694 |       46.9% |  $0.0311 |
| `team-bare`                   |     45.0% |       42.0% |     66.0% |   22.3% |    26.8% |     68.8% |       75.0% |    40.0% |      0.80 |        7932 / 11013 |        6416 |       68.2% |  $0.0536 |
| `team-scratchpad`             |     71.0% |       70.0% |     84.3% |   15.7% |    48.6% |     82.1% |      100.0% |    60.0% |      0.60 |        8226 / 11668 |        6161 |       71.9% |  $0.0543 |
| `team-checklist`              |     69.2% |       65.0% |     82.7% |   10.7% |    58.6% |     80.3% |       75.0% |    70.0% |      0.40 |        8243 / 11619 |        6127 |       71.9% |  $0.0547 |
| `team-full`                   |     97.8% |       96.0% |    100.0% |    0.0% |    96.0% |     97.0% |      100.0% |   100.0% |      0.00 |        8389 / 11594 |        5579 |       76.5% |  $0.0535 |
| `adaptive-auto`               |    100.0% |      100.0% |    100.0% |    0.0% |   100.0% |     97.6% |      100.0% |   100.0% |      0.00 |        5433 / 11640 |        4565 |       52.3% |  $0.0380 |

Key takeaways from the measured deterministic baseline:

- On the trivial control (`trivial-localized-fix`), `adaptive-auto` selects Mode A (`native`) with `1304` instruction bytes (`0` injection bytes, `989` tokens, `$0.0067`), matching `native-single` (`1304` bytes, `988` tokens) while avoiding `team-full`'s `7379` instruction bytes and `5471` tokens (`$0.0281`).
- Across all 5 cases, `adaptive-auto` improves mean functional correctness from `37.6%` (`native-single`) to `100.0%` and context retention from `75.0%` to `100.0%`, while reducing mean token consumption by `35.2%` (`5433` vs `8389`), coordination overhead ratio from `76.5%` to `52.3%`, and estimated cost by `28.9%` (`$0.0380` vs `$0.0535`) compared to `team-full`.

## Add a Case

1. Append a new `BenchmarkCase` entry to `BENCHMARK_CASES` in `evals/adaptive-execution/cases.ts` with a unique `id`, `source` provenance, realistic `prompt`, `signalHints`, multi-root `files`, `scratchpadEntries`, `checklistItems`, `acceptanceCriteria`, and optional `faults`.
2. Add deterministic invariant assertions in `evals/adaptive-execution/run.test.ts` if the new case introduces a new fault or routing invariant.
3. Run `vp test run evals/adaptive-execution/run.test.ts` to verify all invariants pass.
