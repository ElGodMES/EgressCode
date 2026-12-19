# Egress Code

Open-source GUI for coding agents: a Node WebSocket server wraps provider runtimes for web,
desktop, and mobile. See [Product principles](docs/PRODUCT_PRINCIPLES.md).

Orientation:

- Root-only `AGENTS.md`; use targeted `ec_ws_read` on supplied paths/lines/symbols.
- Root: `vp test run <files>`, `vp run typecheck` (`node_modules\.bin\vp.cmd` on Windows).
- Server: `apps/server/src/config.ts` (`deriveServerPaths`, `logs/server.trace.ndjson`),
  `apps/server/src/review/ReviewVerificationService.ts`, `apps/server/src/persistence/SimMemoryRepository.ts`,
  `apps/server/src/mcp/delegatedRootContext.ts` (`runSimMemorySelection`), `apps/server/src/mcp/toolkits/workspace/handlers.ts`.

## Commands & Verification

- `vp i` to install; `vp run dev` for server and web (Windows: `node_modules\.bin\vp.cmd`).
- `vp test run <files>` (`-t "<name>"`), cached `vp run typecheck` (`effect-tsgo tsrs --noEmit`),
  and `node -e` Effect snippets in the owning package.
- Run `vp run check:changed` before pushing; CI owns repo-wide checks. Run `vp check`,
  `vp run -r test`, or `vp run -r typecheck` only when asked.
- Test backend behavior at the lowest relevant layer; extend cases and prove bugs fail first. Skip tests
  of trivial logic, copy, types, mock calls, wiring, and static markup.
- After commit, use `OrchestrationEffectWorkerV2.drain` or await a persisted event, `Deferred`, or
  `Queue`. Advance `it.effect` sleeps with `TestClock.adjust`. Use `it.live` only for subprocess or
  network fixtures. Avoid polling, wall-clock assertions, per-test timeouts, and retries.
- Capture visual fixes before/after; server-only fixes need a test and runtime transcript. Use
  [`vp run scenarios:prove`](docs/operations/scenarios.md) for web-reproducible bugs.
- For user-visible frontend changes, the primary agent verifies once after integration with isolated
  state ([test-ec-app](.agents/skills/test-ec-app/SKILL.md) / [test-ec-mobile](.agents/skills/test-ec-mobile/SKILL.md));
  subagents run targeted tests. Use Replay (dev) for streaming or cheapest real model for providers.
- Keep [Testing](docs/internals/testing.md) in sync with these test rules.

## Safety & Guardrails

- Never kill by pattern (`pkill -f`, `pgrep | kill`, name, path, worktree). Use a tracked PID or
  port owner from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
- Read/copy live `~/.ec/userdata` only; never write, run a server against, clean up, or symlink it.
  Copy data into disposable state.
- Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev; Vite proxies `/api`, `/ws`, `/oauth`, `/.well-known`.
- Surface rule conflicts and get maintainer sign-off before breaking them.

## Monorepo Map & Architecture

- `apps/server`: WebSocket, providers, orchestration, checkpoints. Start with
  [Effect services](docs/internals/effect-services.md); for upstream guidance run
  `vp run sync:repos --repo effect` from the repo root, then read `.repos/effect/LLMS.md`.
- `apps/web` (React/Vite), `apps/desktop` (Electron/IPC), `apps/mobile` (React Native), `apps/marketing` (site).
- `packages/contracts` (wire types/helpers), `packages/shared` (subpath utils), `packages/client-runtime`,
  `packages/provider-core`, `oxlint-plugin-eccode`.
- Keep `.repos/` read-only and out of product imports. When bumping Effect/Alchemy, update
  its version and commit in `scripts/lib/reference-repos.ts` alongside the catalog
  ([Reference snapshots](docs/operations/development.md#reference-snapshots)).

Typed WebSocket requests become commands. The pure V2 orchestrator decides events; the sink commits
events, projections, receipts, and outbox effects together; the worker sends results back. Adapters
translate provider subprocess events. Hidden Git checkpoints handle diff/restore ([Architecture](docs/internals/overview.md)).

## Key Invariants & Lint Rules

### Hit every surface

Before declaring frontend work done, report which checks applied.

- Check chat, Settings, palette, and keybindings across web, desktop, mobile. Update contracts,
  server, and clients together; share client behavior in `packages/client-runtime`.
- For provider-shaped changes, decide for Codex, Claude, Cursor, Grok, OpenCode, Antigravity,
  Kiro, Pi, Muse Code, fx, and ACP Registry.
- Share services across clients, MCP tools, and schedules; handlers decode, call a service, map errors.
- Expose reverse actions and current state; check local, relay, tunnel across devices/environments.
- Translate user-facing strings in `apps/{web,mobile}/src/i18n/translations` and `apps/marketing/src/i18n`;
  run `vp run i18n:generate` and `vp run i18n:check` for new keys. Check user docs.

### Coding conventions

- Use inferred types and keep orchestration pure; put provider complexity in adapters.
- Use `createEnvironmentRpcCommand` for mutations. Protected methods need `CLIENT_GUARDED_RPC_SCOPES`,
  UI `permissionAtom`, and tests; the destination server enforces grants. Keep raw clients in `rpc/`.
- Use `Effect.fn("Service.operation")` for reusable fns (keep spans/options, pass combinators to builder),
  `Effect.gen` inline/layers, and comment why for `Effect.fnUntraced`.
- Shared UI uses `variant`/`size`, parent layout, feature-local styling ([Web UI](docs/internals/web-ui.md), `shadcn/no-restyle`).
- Keep comments for non-obvious constraints/invariants, <=4 lines (`eccode/no-low-value-comments`). No em dashes in TS copy (`eccode/no-em-dash-copy`).
- Derive React state in render and act in handlers; effects sync external systems with
  `// oxlint-disable-next-line eccode/no-unreasoned-state-sync -- <why>`. Avoid perpetual animations.

## Dev Servers & Isolated State

- Worktrees install via `ec.json`. Wait while `.ec/setup-running` names a live PID. Check
  `.ec/setup-done` or the error tail in `.ec/setup-failed`. Run `vp i` when there is no marker.
- Worktree dev state defaults to `.ec` ahead of ambient `ECCODE_HOME`. Explicit `--home-dir` wins.
  A plain `git clone` is not a worktree: it shares `~/.ec/dev` with the main checkout and is not
  seeded. To isolate one, run `vp run migrate-dev-db --base-dir <clone>/.ec`, then
  `vp run dev --home-dir <clone>/.ec`. Read actual ports from `[dev-runner]`. Port selection is
  stable by worktree unless a port is occupied.
- For tailnet sharing, run `vp run dev --share` and give the full `pairingUrl:` to the unpaired browser.
  Leave the link for the user and let the dev runner manage Tailscale. A reusable dev cookie can use
  the bare origin. Mint a fresh standard-scope link with `node apps/server/src/bin.ts pair` if needed.
  The startup link has admin scopes for Connections. Keep credentials and startup links private.
  See [Reusable dev credential](docs/operations/development.md#reusable-dev-credential) for `ECCODE_DEV_AUTH_TOKEN`
  in the main checkout's gitignored `.env`, which `ec.json` links into worktrees.
- Run servers, Metro, and builds in your own session. Stop the dev runner through the harness so
  Vite and the server stop together. Detach only when asked. On Linux the dev runner enforces
  `--memory-limit-gb` (default half of RAM, capped at 16 GiB).
- Create extra Git worktrees next to this checkout and remove them when done.

### Test data

- The first worktree dev run seeds a missing database from a read-only snapshot when the source
  is at most 500 MiB. Larger sources warn and start empty. Skip with `--no-seed` or `ECCODE_DEV_SEED=0`.
  Manual migration accepts larger sources and may need extra disk space before pruning.
- Stop the dev server before `vp run migrate-dev-db`. It rebuilds `<worktree>/.ec/userdata/statev2.sqlite`
  from `~/.ec/userdata/statev2.sqlite`, retaining recent projects and stopped threads while dropping
  scheduled tasks, pending work, auth sessions, and environment links. Raise `--projects` and
  `--threads-per-project` as needed.
- Refresh `statev2.sqlite`. The server copies V1 `state.sqlite` only when V2 is missing.
  Copy `secrets` or `settings.json` only when the flow needs them.
- Verify the iPhone companion on an iOS Simulator on a Mac, using a linked device host from Windows.
  Before Metro, run `vp run mobile:install ios [device-id]` for a missing or stale simulator client.
  It defaults to the only booted simulator and reuses builds by native fingerprint. Read the build
  log path from its JSON output. See [test-ec-mobile](.agents/skills/test-ec-mobile/SKILL.md).

### Test conventions

- Use browser tests for behavior requiring a browser (layout, scrolling, input, workers, hook integration).
  Keep pure logic in unit tests. Use `expect.element` or `vi.waitFor` instead of frame or transition waits.
- Name browser tests `*.browser.test.ts(x)` and use `await using screen = await render(...)` from
  `apps/web/test/render.tsx`. Acquire first-render dependencies before mount and driven resources
  after mount. A helper that mounts and drives the UI keeps the screen in an `AsyncDisposableStack`
  and transfers it with `move()` on success. Rerender with fresh elements.
- Use per-test `setup()` to reset factory mock state. Avoid lifecycle hooks and module-level mutable
  state. Keep router enabled unless the test documents why it needs `router: false`.
  Avoid spreading real Shiki or diff-worker modules in `vi.mock` factories.
- Put `// quarantine: #1234 <why>` immediately before any skipped test.

## Evals

Read [Evals](evals/README.md) before editing model-facing text, including agent instructions, MCP
descriptions and schemas, and generated titles. Run applicable evals. For a model behavior bug, add
a case that fails on the previous behavior.

## Pull Requests & Documentation

- Open PRs only when asked. Run `git remote get-url origin` before forge commands and use the
  appropriate CLI and skill. See [Forge mirror](docs/operations/development.md#forge-mirror-optional).
- Use conventional titles such as `fix(web): new threads no longer spike CPU`. Describe the problem
  and fix and end with the model and harness. Upload before/after UI evidence to GitHub, with video
  for motion or timing. Keep PR-only assets out of Git.
- Keep one request per PR unless the maintainer asks to split it. Outside contributions follow
  [One problem per PR](CONTRIBUTING.md#one-problem). When babysitting, call `watch_pull_request` and
  end the turn. On wake, verify feedback against source, fix real findings, and give written reasons
  for false positives. Stop when checks and reviews are green on the latest commit.
- Keep planning, research, and scratch files outside the worktree. `.plans/` is a legacy safety net.
  Track maintainer work in its issue or project item and update it after merge. Use Ideas discussions
  for outside proposals per [CONTRIBUTING.md](CONTRIBUTING.md).
- Use `docs/internals/` for durable decisions, cross-component constraints, and traps the source
  cannot explain. Link to the source and update or remove stale guidance in place.
- Use `docs/user/` for what a feature does, how to start, and unintuitive decisions in product
  language. Update it when usage changes. Keep maintainer setup, release, and debugging in
  `docs/operations/` and installed-server guidance in user docs.

## Release Workflow ("release it")

An explicit user request to `"release it"` authorizes the full workflow below without redundant
confirmation prompts. Never run a release implicitly, and never publish, tag, or install unless
explicitly requested.

- Inspect `git status`. Confirm `apps/desktop/package.json` and `apps/server/package.json` have
  matching versions, then increment both once by one patch (for example, `0.1.49` to `0.1.50`),
  unless the user specifies an explicit version (set both to that version). Stop if they differ and
  no version was specified.
- Stage all repository changes with `git add -A` so existing pending changes and new non-ignored
  files are included with the version bump. Keep secrets, credentials, and unintended private files
  out, inspect the staged diff, and create a conventional release commit (for example,
  `chore(release): v<version>`).
- Run `vp run check:changed` (on Windows PowerShell 5.1: `.\node_modules\.bin\vp.cmd run check:changed`)
  before pushing. Push the current branch normally, including any pending commits, and verify remote
  `HEAD` matches local `HEAD`.
- Only after the push succeeds, build the unsigned Windows x64 NSIS installer from that pushed
  commit in PowerShell 5.1: prepend the checkout's `node_modules\.bin` to `PATH`, set `TEMP`, `TMP`,
  and `TMPDIR` to a clean directory outside both the user profile and repo with no `node_modules`
  ancestor, and pick a fresh output directory `$out` under `release/`.
- Run `.\node_modules\.bin\vp.cmd run dist:desktop:win:x64 --build-version $version --output-dir $out --keep-stage`
  as a fresh rebuild with signing and mock updates off (omit `--skip-build`, `--signed`, and
  `--mock-updates`, and leave the corresponding `ECCODE_DESKTOP_*` env vars unset/off).
- Verify the installer payload in `$out`, check the staged `app.asar` `package.json` confirms
  `version` and `buildVersion` equal `$version` and `eccodeCommitHash` matches
  `git rev-parse --short=12 HEAD`, and verify the staged installer SHA256 matches the copied
  installer SHA256 in `$out`.
- Report the installer path, file size, SHA256 hash, Authenticode signature status, and commit hash.
  If the build fails after push, retry at the same pushed commit and version without bumping again.
