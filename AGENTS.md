# Egress Code

Egress Code is an open-source GUI for coding agents. A Node WebSocket server wraps provider
runtimes and serves web, desktop, and mobile clients. See [Product principles](docs/PRODUCT_PRINCIPLES.md)
for product direction, craft, and terminology.

## Commands & Verification

- Run `vp i` to install and `vp run dev` to start server and web. On Windows use
  `node_modules\.bin\vp.cmd` if needed.
- Use `vp test run <files>` with `-t "<name>"` as needed. Run cached `vp run typecheck`
  (`effect-tsgo tsrs --noEmit`) and `node -e` snippets importing Effect in the owning package.
- Before pushing, run `vp run check:changed`. CI owns repo-wide checks. Run `vp check`,
  `vp run -r test`, or `vp run -r typecheck` only when asked.
- Test backend behavior at the lowest relevant layer. Extend cases and prove bugs fail first.
  Skip tests of trivial logic, copy, types, mock calls, wiring, and static markup.
- After commit, use `OrchestrationEffectWorkerV2.drain` or await a persisted event, `Deferred`, or
  `Queue`. Advance `it.effect` sleeps via `TestClock.adjust`. Use `it.live` for subprocess or
  network fixtures only. Avoid polling, wall-clock assertions, per-test timeouts, and retries.
- Capture visual fixes before and after. Server-only fixes need a test and runtime transcript.
  Use [`vp run scenarios:prove`](docs/operations/scenarios.md) for web-reproducible bugs.
- For user-visible frontend changes, the primary agent verifies once after integration using
  isolated state and [test-ec-app](.agents/skills/test-ec-app/SKILL.md) for web or
  [test-ec-mobile](.agents/skills/test-ec-mobile/SKILL.md) for mobile. Subagents run targeted tests.
  Use Replay (dev) for streaming or the cheapest real model for provider-specific behavior.
- Keep [Testing](docs/internals/testing.md) in sync with the test rules here.

## Safety & Guardrails

- Never kill by pattern (`pkill -f`, `pgrep | kill`, name, path, or worktree). Use a tracked PID or
  a port owner from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
- Read or copy from live `~/.ec/userdata` only. Never write, run a server against it, or clean it up.
  Copy data into disposable state. Never symlink it.
- Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev. Vite serves a single origin and proxies
  `/api`, `/ws`, `/oauth`, and `/.well-known`.
- If a repo rule conflicts with the task, surface it and get maintainer sign-off before breaking it.

## Monorepo Map & Architecture

- `apps/server` owns WebSocket, providers, orchestration, and checkpoints. Start with
  [Effect services](docs/internals/effect-services.md). For upstream guidance, run
  `vp run sync:repos --repo effect` from the repo root, then read `.repos/effect/LLMS.md`.
- `apps/web` is React/Vite, `apps/desktop` is Electron/IPC, `apps/mobile` is React Native
  with its own navigation, and `apps/marketing` is the site.
- `packages/contracts` defines wire types and small helpers. `packages/shared` exports runtime
  utilities by subpath. `packages/client-runtime` shares client behavior, `packages/provider-core`
  shares provider interfaces, and `oxlint-plugin-eccode` defines repo lint rules.
- Treat `.repos/` as a read-only reference cache and keep it out of product imports. When bumping
  Effect or Alchemy, update its version and commit in `scripts/lib/reference-repos.ts` alongside the catalog.
  See [Reference snapshots](docs/operations/development.md#reference-snapshots).

Typed WebSocket requests become commands. The V2 orchestrator serializes commands and decides events
without I/O. The sink commits events, projections, receipts, and outbox effects together.
The worker sends back effect results as commands. Adapters translate provider subprocess events.
Hidden Git checkpoints support diff and restore.
See [Architecture](docs/internals/overview.md).

## Key Invariants & Lint Rules

### Hit every surface

Before declaring frontend work done, report which checks applied.

- Check chat, Settings, palette, and keybindings across web, desktop, and mobile. Update
  contracts, server, and clients together. Share client behavior in `packages/client-runtime`.
- For provider-shaped changes, decide behavior for Codex, Claude, Cursor, Grok, OpenCode, Antigravity,
  Kiro, Pi, Muse Code, fx, and ACP Registry.
- Share services across clients, MCP tools, and schedules. Handlers decode, call a service, and map errors.
- Expose reverse actions and current state. Check local, relay, and tunnel across devices and environments.
- Translate user-facing strings in `apps/{web,mobile}/src/i18n/translations` and `apps/marketing/src/i18n`.
  Run `vp run i18n:generate` and `vp run i18n:check` for new keys. Check the relevant user docs.

### Coding conventions

- Use inferred types and keep orchestration pure. Put provider-specific complexity in adapters.
- Use `createEnvironmentRpcCommand` for mutations. Protected methods need `CLIENT_GUARDED_RPC_SCOPES`,
  UI `permissionAtom`, and tests. The destination server enforces grants. Keep raw clients in `rpc/`.
- Use `Effect.fn("Service.operation")` for reusable functions. Keep span names and options and pass
  combinators to the builder. Use `Effect.gen` inline or in layers. Explain `Effect.fnUntraced` for
  hot paths or duplicate spans.
- Shared UI uses `variant` or `size`, parent layout, and feature-local styling. See
  [Web UI](docs/internals/web-ui.md) and `shadcn/no-restyle`.
- Keep comments for constraints and invariants the code cannot show, at most four lines
  (`eccode/no-low-value-comments`). Keep em dashes out of TS copy (`eccode/no-em-dash-copy`).
- Derive React state in render and act in handlers. Effects synchronize external systems and need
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

## Build command

After the reviewed commit is pushed.

From `C:\Github\EgressCode`, use PowerShell 5.1.

```powershell
$out = "release\"

$env:ECCODE_DESKTOP_SIGNED = 'false'
$env:ECCODE_DESKTOP_SKIP_BUILD = 'false'
$env:ECCODE_DESKTOP_MOCK_UPDATES = 'false'

.\node_modules\.bin\vp.cmd run dist:desktop:win:x64 --build-version 0.#.## --output-dir $out --keep-stage
```

Expected installer `release\EgressCode-0.#.##-x64.exe`.

## Confirmed behavior

- [package.json:55](C:/Github/EgressCode/package.json:55) selects Windows, NSIS and x64. No additional platform flags are required.
- Both [desktop](C:/Github/EgressCode/apps/desktop/package.json:3) and [server](C:/Github/EgressCode/apps/server/package.json:3) are version `0.1.49`. Explicitly pinning that version avoids the [stable-tag override](C:/Github/EgressCode/scripts/lib/tagged-source-version.ts:16).
- The [packager](C:/Github/EgressCode/scripts/build-desktop-artifact.ts:3973) rebuilds the application and embeds the abbreviated Git HEAD as [`eccodeCommitHash`](C:/Github/EgressCode/scripts/build-desktop-artifact.ts:4200). Electron-builder always receives [`--publish never`](C:/Github/EgressCode/scripts/build-desktop-artifact.ts:4353).
- The default output is `release/`. [Artifact copying](C:/Github/EgressCode/scripts/build-desktop-artifact.ts:4450) recursively removes conflicting destinations. The fresh commit-specific directory protects existing installers and updater metadata.
- [Windows prerequisites](C:/Github/EgressCode/docs/operations/development.md:326) include Python 3, Cargo, `x86_64-pc-windows-msvc`, Visual Studio C++ Build Tools, Windows SDK and x64 Spectre libraries. Electron-builder downloads NSIS. The checkout's `vp.cmd` supplies the build entry point. WSL embedding is optional and omitted.

## Read-only verification

Require a successful build exit and the built-in [Windows payload validation](C:/Github/EgressCode/scripts/build-desktop-artifact.ts:4388). Then inspect the installer without executing it.

```powershell
$exe = Join-Path $out 'EgressCode-0.#.##-x64.exe'
Get-Item -LiteralPath $exe | Select-Object FullName,Length,LastWriteTime
Get-FileHash -LiteralPath $exe -Algorithm SHA256
Get-AuthenticodeSignature -LiteralPath $exe | Select-Object Status
```

Inspect the retained temporary stage's `app\dist\win-unpacked\resources\app.asar` using the existing [`@electron/asar`](C:/Github/EgressCode/scripts/package.json:17) dependency. Read its embedded package manifest and require `version` and `buildVersion` to equal `0.1.49`, with `eccodeCommitHash` exactly matching `$head`. Reject `unknown`. Confirm the staged installer and copied installer have identical SHA-256 hashes.

**Stop condition** — Report the installer path, size, SHA-256, unsigned status and embedded commit. No publication or version bump. This survey inspected source only. Host prerequisites, existing artifacts and build success remain unverified.
