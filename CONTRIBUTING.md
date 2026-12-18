# Contributing to Egress Code

Thank you for your interest in contributing. Read [AGENTS.md](./AGENTS.md) for repository
guardrails and [docs/operations/development.md](./docs/operations/development.md) for full setup
details.

## Setup

Prerequisites:

- **Git**
- **[Vite+](https://viteplus.dev/guide/) (`vp`)**, which supplies the pinned **Node 26** runtime
  (`engines.node` in [package.json](./package.json))
- **Optional:** Copy `.env.example` to `.env` only if you want to configure optional EC Connect or
  mobile settings; local development does not require it. Never commit `.env`.
- **Optional (iOS companion):** macOS with Xcode is required for iOS Simulator and native iPhone
  builds (see [apps/mobile/README.md](./apps/mobile/README.md)).

From the repository root:

```bash
git clone https://github.com/ElGodMES/EgressCode.git
cd EgressCode
vp i
vp run dev
```

On Windows, use `.\node_modules\.bin\vp.cmd` if `vp` is not on your `PATH`. For a plain clone's
isolated state, run `vp run dev --home-dir .ec` (never point dev servers at live `~/.ec/userdata`).

## Reporting Bugs and Opening PRs

Report bugs in [GitHub Issues](https://github.com/ElGodMES/EgressCode/issues). GitHub Discussions
are disabled on this repository.

For security vulnerabilities, do not open a public issue; follow [SECURITY.md](./SECURITY.md).

Use plain-language [Conventional Commits](https://www.conventionalcommits.org/) for PR titles,
such as `fix(web): new threads no longer spike CPU`. Follow the sections in
[`.github/pull_request_template.md`](./.github/pull_request_template.md):

- **Problem:** State the bug or broken behavior, expected behavior, and reproduction steps.
- **Change:** Explain the fix and why every touched component or client is required.
- **Scope:** Link the issue showing the bug, or explain why a small obvious fix needs no issue.
- **Verification:** Describe the focused commands/checks you ran and observed results, plus any
  gaps. Attach before/after screenshots (or a short recording for motion/timing) on GitHub for UI
  changes; never commit PR-only assets.

### Prior approval

We accept bug fixes, not unsolicited features. For a bug fix, link the issue showing the failure
and intended behavior (or explain a small, obvious bug). Larger changes require an explicit
maintainer request before opening a PR.

### Vouched features

Small, focused features are eligible without a prior request when the author is listed in
[`.github/VOUCHED.td`](./.github/VOUCHED.td) as `github:<login>`.

### One problem

Solve one underlying problem per PR. Necessary changes across contracts, server, clients, tests,
and docs for the same fix belong together; split unrelated refactors, cleanups, or separate fixes
into separate PRs. The same rules apply to draft PRs.

## Verification

Run the narrowest checks covering your change before pushing:

```bash
vp run check:changed
vp run typecheck
vp lint
vp fmt --check <changed-files>
vp test run <test-files>
```

- **`vp lint` and `oxlint-plugin-eccode`:** Repository lint rules live in
  [`oxlint-plugin-eccode`](./oxlint-plugin-eccode) (for example `eccode/no-low-value-comments`,
  `eccode/no-em-dash-copy`, and `eccode/no-unreasoned-state-sync`). Fix violations in code you
  touch instead of disabling rules broadly.
- **Tests:** Keep tests focused at the lowest relevant layer, prove bugs fail first when practical,
  and avoid trivial or brittle timing assertions.
- **Formatting:** Ensure `vp fmt --check` and `git diff --check` pass on changed files.
- **No broad reruns required:** CI owns repo-wide suites; run `vp check`, `vp run -r test`, or
  `vp run -r typecheck` only when requested.

See [docs/internals/testing.md](./docs/internals/testing.md) and
[AGENTS.md](./AGENTS.md#commands--verification) for full verification conventions.

## Models

If you used an AI coding agent to help produce the PR, end the PR description with the model and
harness that performed the work.

## Open PR limit

Unvouched external contributors may have at most **3** open PRs at a time (drafts included). Bots,
collaborators with write, maintain, or admin access, vouched contributors in
[`.github/VOUCHED.td`](./.github/VOUCHED.td), and authors listed in
[`.github/TRIAGE_EXEMPTIONS.td`](./.github/TRIAGE_EXEMPTIONS.td) are exempt; PRs labeled
`triage:keep-open` or reopened by someone other than the author are also skipped. When
`PR_LIMITS_ENFORCE` is `true`, additional PRs are closed automatically until an existing PR is
merged or closed (otherwise the workflow runs in dry-run mode).

## Conflict window

When a PR from an unvouched, non-exempt contributor has merge conflicts (unless labeled
`triage:keep-open`), automation comments to request a rebase (or merge of the base branch) and adds
`needs-rebase` when `PR_LIMITS_ENFORCE` is `true` (otherwise it runs in dry-run mode). If the PR
still conflicts after **7 days** with no activity, it is eligible for automatic closure; any
activity resets the 7-day clock. The separate **72-hour** window applies only to `triage:closing`
notices below. Rebase and open a new PR linking the closed one to continue.

## Closure and reconsideration

PRs flagged for closure under triage receive a **72-hour** notice window (`triage:closing`). To ask
for reconsideration, address the issue explained in the notice and comment on the PR, or open a
focused replacement PR that links the original.

## Bans

Contributors explicitly denounced in [`.github/VOUCHED.td`](./.github/VOUCHED.td)
(`-github:<login>`) are banned from contributing; their issues and PRs are closed without review.
