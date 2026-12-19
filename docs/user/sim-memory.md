# SIM memory

On web or desktop, open **Settings → Memory** (`/settings/memory`) to see the **SIM memory** ledger.
It is the view for browsing project and environment-wide lessons and comparing evidence
across models. There is no native mobile Memory page.

**Settings → Memory** is connected live to the selected environment's SIM
memory ledger via `SimMemoryService`. Browsing, creating, revising, superseding,
promoting to global, moving to a private project, retiring or reactivating, and
recording observations all work end to end.

`.agents/lessons.md` seed lessons and private project overlay records appear in the
ledger alongside global records and stay synchronized with MCP lesson tools
(`ec_lesson_read`, `ec_lesson_search`, `ec_lesson_add`, `ec_lesson_revise`,
`ec_lesson_record_observation`). SIM memory automatically adds relevant lessons to live
turns and records outcomes from verification, reviews, completion receipts, and the
team checklist. You can also add evidence with **Record observation** in Settings
or `ec_lesson_record_observation`.

A lesson saved by a native Codex turn can show **Requested model**. This is the
model Egress Code asked Codex to use for that turn. Codex can reroute the request,
so the value does not identify the model that ran the tool and does not count as
model evidence.

For Claude, Memory can show **Source model** when the SDK identifies the model
that issued the successful lesson tool call. The source model is kept separate
from verification or review outcomes.

## Where lessons live

- The project seed is `.agents/lessons.md` in the checkout. It can be committed to Git
  to share project guidance with collaborators.
- A registered project can also have a **Private project** overlay in the environment's
  server state, outside the checkout. The project lesson tools read the seed and overlay
  together, preferring the overlay when a lesson has the same ID or text. Saving to the
  overlay does not edit or commit the seed. Private means scoped to that project on that
  environment, not private to your device or user account.
- **Global** means available to projects on the selected environment, not across all
  your connected environments. The ledger in that environment's `statev2.sqlite`
  stores global lesson content, record metadata, and per-model evidence.
  Linking environments does not sync their ledgers.

## Find or add a lesson

Use **Search memory** and the **Environment**, **Scope**, or **Status** filters to find
a lesson. Open a record to see its details. By default **Revisions** is set to **All**,
which includes older and superseded records; choose **Latest revisions only** under
**Revisions** to hide older and superseded revisions, or switch back to **All** to
include them again.

To browse memory, your connection needs read access (`orchestration:read`) on that
environment. Creating, revising, moving, retiring, reactivating, or recording an
observation needs operate access (`orchestration:operate`) on the destination
environment. If an environment is offline or you lack access, an empty list does
not mean it has no lessons. You can check your current connection under
**Permissions** in the environment's route details. See [Remote access](./remote-access.md).

Choose **New memory**, pick the **Environment**, and enter a **Lesson**. The default
scope is **Private project**. Pick a **Project** on that environment, or select
**Global** if the lesson is useful and safe to share across projects there. Use
**Additional details** to add context such as the root cause or expected outcome.
If you include paths, enter workspace-relative paths one per line. Select
**Create memory** to submit.

## Revise, move, or retire a lesson

- **Revise** → **Update in place** → **Save revision** corrects the same record.
  Use **Supersede** → **Supersede memory** when you want a replacement and want
  to keep the old record in the history. **Revision lineage** links the records
  when both are available. A superseded record does not offer **Revise**,
  **Supersede**, **Promote to global**, **Move to project**, **Retire**, or
  **Reactivate**.
- To share a private lesson, choose **Promote to global** and review what will
  become visible to other projects on that environment, including its paths,
  causal details, and observation summaries. Choose **Promote to global memory**
  to confirm. If the record changes during review, choose **Refresh latest** and
  review the new version before confirming.
- To narrow a global lesson's scope, choose **Move to project**, select the
  **Destination project** on the same environment, and choose **Move to a private project**.
  Moving a record does not recall information already shared.
- Choose **Retire** → **Retire memory** to take a lesson out of use without
  deleting it. To make it available again in its current scope, find the retired
  record and choose **Reactivate** → **Reactivate memory**.

After a scope or status change, **Memory updated.** can offer **Undo** while the
record, destination, and permissions still allow it. If undo would make a private
lesson global again, you must review and confirm the promotion again. Undo does
not reverse a supersession.

## Read model evidence

In the record details, **Model evidence** shows results for the lesson revision,
separated by model and, when known, provider instance. **Injections** increases when
a provider accepts a turn whose context includes that lesson revision. It measures
exposure, not success. **Passes**, **Failures**, and **Retries** update from recorded
verification results, review verdicts, completion receipts, and checklist outcomes.
A review verdict counts toward the model that did the implementation, not the model
that reviewed it. If the reviewed run cannot be identified, the verdict isn't counted.
**Pass rate** divides passes by passes plus failures, excluding retries, notes,
and injections. Check **Last observation** for context before drawing a conclusion.

**Transfer status** is separate from record status. It describes the evidence for
using the lesson with a model and updates as outcomes are recorded. **Untested**
means transfer has not been established,
**Confirmed** indicates supporting evidence, **Adapted** indicates it worked with
adjustments, and **Regressed** flags evidence that it no longer worked as expected.
At the record level, any **Regressed** model takes priority, then **Adapted**, then
**Confirmed**. A confirmed record is not necessarily confirmed for every model.

**No model evidence recorded.** means there are no model rows for that record.
**No pass/fail verdicts** means a model has a row but neither verdict has been
recorded. Injections, retries, or notes alone do not make a pass rate. A missing
model or observation is unknown, not a failure, including for older lessons.

Use **Record observation** to log an outcome yourself. Choose or enter a model,
pick **Pass**, **Fail**, **Retry**, or **Note** under **Result**, and write an
**Observation summary**. Choose **Save observation** to submit.

## Strict injection promotion

New lessons created through `SimMemoryService.create`, `ec_lesson_add`, or an ordinary
content revision start with `injectionPolicy.status: "candidate"`. In `shadow` mode
(the default `ECCODE_SIM_MEMORY_MODE`), legacy prompts stay unchanged and candidate
records are counted under `candidate_policy`. In `strict` mode, candidate records are
excluded before scoring. Existing `.agents/lessons.md` seed entries without an
`injectionPolicy` remain grandfathered until edited.

To promote a candidate revision to strict `active`, record two distinct manual
observations for the same record, revision, model, and `providerInstanceId` (a baseline
`fail` followed later by a probe `pass`). Promotion requires an explicit human-attested
measurement prefix at the start of both summaries (Egress Code does not infer
measurements from prose):

- Grammar: `[case=<id> <exit|failures>=<n>]` followed by optional space-separated human details.
- `<id>`: nonempty ASCII case ID, 1–64 characters, starting with `[A-Za-z0-9]` and using `[A-Za-z0-9._:/-]` thereafter (case-sensitive).
- `<metric>`: lowercase `exit` or `failures`. Both observations must use the same case ID and metric.
- `<n>`: decimal integer without leading zeros (`0|[1-9][0-9]*`) within safe integer range. Baseline must be nonzero positive (`>= 1`); probe must be `0`.

Ordinary observations recorded in **Record observation** or `ec_lesson_record_observation`
remain unrestricted; the prefix is checked only during promotion.

Record the baseline `fail` observation:

```json
{
  "id": "<lesson-id>",
  "requestId": "obs-baseline-1",
  "model": "gpt-5.4",
  "providerInstanceId": "codex",
  "result": "fail",
  "summary": "[case=ws-retry exit=1] baseline failed before applying rule"
}
```

Record a later probe `pass` observation with the same case ID and metric (`failures=2`
and `failures=0` work the same way, and trailing details are optional):

```json
{
  "id": "<lesson-id>",
  "requestId": "obs-probe-1",
  "model": "gpt-5.4",
  "providerInstanceId": "codex",
  "result": "pass",
  "summary": "[case=ws-retry exit=0] probe passed after applying rule"
}
```

Then call `ec_lesson_revise` with `mode: "update_in_place"`, the unchanged text,
`expectedRevision`, and `promoteWith`:

```json
{
  "id": "<lesson-id>",
  "expectedRevision": 1,
  "mode": "update_in_place",
  "text": "<unchanged lesson text>",
  "promoteWith": {
    "baselineRequestId": "obs-baseline-1",
    "probeRequestId": "obs-probe-1"
  }
}
```

Shared automatic run outcomes, duplicate or missing request IDs, missing or malformed
measurement prefixes, differing case IDs or metrics, zero baseline or nonzero/reversed
probe values, provider or model mismatches, caller-supplied `active` flags, and edits
made during promotion are rejected. Promotion keeps the lesson's existing fields and provider
restrictions, stamps `active`, `verifiedRevision`, date, and opaque evidence
references, and keeps policy metadata out of prompts and traces. Activation is separate
from global scope: moving a promoted lesson to **Global** bumps its revision and
requires fresh evidence before it becomes strict-active globally. Editing a promoted
lesson returns it to `candidate`, and `graduated` or `archived` policies are kept
across omitted policy fields on ordinary revisions.
