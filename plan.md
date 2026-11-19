# Egress Code — Egress Code Fork Plan

Our own build of `ElGodMES/EgressCode` (MIT), branded **Egress Code**.
Two goals: **own the build** (updates under our control) and **multi-root
workspaces** (Devin/VS Code style). Repo: `C:\Github\eccode`.

## Decisions (from Q&A)

- **Branding**: display name "Egress Code". Keep upstream `appId`/product
  identity so we **share `~/.ec`** — real projects, threads and provider
  logins work immediately in our build.
- **Updates**: self-hosted feed on **RustWeb static dir**
  (`https://10.0.5.199:3443/egresscode-updates/` holding `latest.yml` + installer).
  Our build's `feedUrl` points there; LAN-only.
- **Multi-root scope — ALL of it**:
  1. Multi-root file tree (sibling roots, VS Code style)
  2. Agents reach every root (ACP `workspaceFolders`)
  3. Per-root threads (a thread's git/diff context can bind to one root)
  4. Quick workspace switch
- **Root model**: "all roots always" — every agent gets every root via
  workspaceFolders; a thread may still _bind_ to one root for git/diff UI.
- **Providers in scope**: Devin, Claude Code, Codex, Cursor.
- **Multi-model**: BOTH — per-provider model picker when starting a thread,
  AND parallel multi-agent fan-out (one prompt -> several providers/models,
  outputs side by side).
- **Bypass Permissions**: single **global** auto-approve toggle — all four
  providers run tool calls without per-action prompts (Devin's mode, but
  fork-wide).
- **Order**: one combined push — feature + branding + feed + installer in
  the first own-build.
- **Distribution**: this PC only for now (team install not requested).

## Status — done

- [x] Clone `ElGodMES/EgressCode` -> `C:\Github\eccode` (main, MIT license)
- [x] `pnpm install` — 43 workspace projects, `vp` toolchain verified
      (`vp run --filter @egresscode/contracts typecheck` clean)
- [x] Updates frozen on the **installed** app via managed policy (admin):
      `HKLM\SOFTWARE\Policies\EgressCode\T3Code` -> `Updates=1 (DWORD)`,
      `UpdatesMode="off" (REG_SZ)`. Reversible: delete `UpdatesMode`/set `auto`.
      Alternative (not used): `C:\Program Files\T3Code\policy.json`.

## Environment notes

- pnpm must run via `cmd //c "pnpm ..."` — pnpm 12.14.0 panics on Git-Bash
  cwd paths ("current dir is an absolute path with drive letter").
- Real user data lives in `C:\Users\elgod\.t3` — never point a dev server at
  it. Dev in worktrees defaults to a local gitignored `.t3`.
- Repo rules (AGENTS.md): no repo-wide checks; `vp run check:changed` before
  push; effect-tsgo is the typechecker; additive schema changes preferred.

## Work items

### A — Branding + own build

- [x] A1 (M1) Display name -> "Egress Code" (electron-builder productName,
      window titles, installer). Keep `appId com.egresscode.app` + ECCODE_HOME.
- [x] A2 Icon: the IDE mark is a white E plus orange IDE on a navy tile,
      so it is not the orange E used by EgressHS. Windows `.ico`, web
      favicons, and the dev/prod pngs use that mark. Remaining: `.icon`
      (macOS Icon Composer) + dmg backgrounds.
- [x] A3 NSIS installer on this PC: `release/EgressCode-0.1.10-x64.exe`.
      The Windows payload check passed at 90 files (the cap is 120; it was
      80). This PC's Visual Studio install has no Spectre libraries, so the
      resource monitor was built with the existing MSVC tools and reused
      (`ECCODE_DESKTOP_REUSE_RESOURCE_MONITOR`). The bundle self-check needs
      `TEMP` outside the user profile while `C:\Users\elgod\node_modules`
      exists. The packaged app uses `C:\Users\elgod\.t3` and that database's
      projects (EgressHS, RustWeb). Not published. The existing Egress Code
      (Beta) install was left in place; it shares the app id. A later install
      of the E+IDE build replaced that Beta copy in the same folder.
      The Windows program file is `EgressCode.exe`. A fresh install lands in
      `%LOCALAPPDATA%\Programs\EgressCode`. `appId` and `~\.t3` stay shared.
- [x] A4 Computer use on this Windows desktop: `computer_screenshot`,
      `computer_click`, `computer_type`, `computer_key`, `computer_scroll`.
      Local MCP tools. The agent aims in screenshot pixels. Off Windows they
      fail closed. They are hidden from outside MCP clients.

### B — Self-hosted update feed

- [x] B1 Serve `egresscode-updates/` from RustWeb. Files in the Web root
      `egresscode-updates\` are served at `/egresscode-updates/` (same disk rule as
      SharedImages). The Windows build writes `latest.yml` for
      `https://10.0.5.199:3443/egresscode-updates/`.
- [x] B2 Windows builds use that feed when managed policy does not set
      `UpdatesFeedUrl`. Policy `mode: off` still disables checks. A policy
      feed URL still wins.

### C — Multi-root workspaces

- [x] C1 (M1, revised) Stored as project-scoped server setting
      `additionalWorkspaceRoots` (settings.json, no DB migration — a migration
      would make the frozen official app refuse the shared DB). Was:
      Contracts: `additionalRoots: string[]` (optionalKey — additive, no
      event migration) on project record + create/update commands.
- [x] C2 (M1) Server: RuntimePolicy -> `additionalDirectories` for all
      adapters; Claude/ACP(Devin)/Codex(writableRoots)/Cursor(local.dirs) wired.
      Was: Server: persist roots; agent launch -> ACP `workspaceFolders`
      `[root, ...additionalRoots]` for Devin/Claude/Codex/Cursor adapters;
      file/asset services index extra roots.
- [x] C3 Web UI: file browser renders each root top-level; extra-folder
      pickers — "Add workspace folder" in the explorer and a Browse button
      on the settings row. Extra folders stay a step after the project
      exists, from the file tree (not inside Add Project). Switch project
      is Ctrl+Alt+P: the project list opens immediately, and Enter opens
      that project's latest open thread, or a new thread when none is open.
- [x] C4 Thread root binding: workspaceStrategy gains optional `root`
      (root + worktree variants); createThread.root / prepareWorktree.root
      carry it; ThreadLaunchService validates the bound root against
      [primary + additionalWorkspaceRoots] then substitutes it for the
      whole launch (git checks, worktree creation, branch ops). Draft
      state persists `boundWorkspaceRoot`; composer strip shows a root
      selector when the project has >1 root. Thread details name that
      root, and git/diff use it when the thread has no worktree checkout.
- [x] C5 Desktop activation/deep links resolve across roots.
      A new-thread link may carry an absolute `root` (Windows and POSIX).
      Opening it picks the project that owns that folder — primary root or
      `additionalWorkspaceRoots` — and binds the draft there. A root equal
      to the project's primary stays unbound. Copying a prompt link writes
      the draft's bound root back out. An unknown root fails and asks to
      add the folder. Desktop `eccode://` activation keeps the link search
      string, so the root survives the handoff.

### D — Multi-model + Bypass Permissions

**Upstream reuse map (verified in source):**

- RuntimeMode contract already has `approval-required` / `auto-accept-edits`
  / `auto` (full access) + managed-policy `maxRuntimeMode` ceiling
  (packages/contracts/src/providerPolicy.ts). D2 = default threads to
  `auto` globally — a setting, not a new mechanism.
- Composer already has model controls (ChatComposer/ComposerControls*).
  D1 = verify coverage across our 4 providers, fill gaps.
- orchestrationV2 + orchestratorMcp + subagent child-work machinery exists.
  D3/D4 reuse it — new work is the user-facing fan-out + role map.

- [x] D1 Per-provider model picker: existing ProviderModelPicker covers all
      providers via provider instance entries; no gaps found.
- [x] D2 ALREADY UPSTREAM: Settings -> default runtime mode (`full-access`
      is the default, per-project overridable). Nothing to build. Was: Global Bypass toggle: one setting that defaults every new thread's
      RuntimeMode to `auto` across all providers (respect managed-policy
      ceiling; our build sets its own default).
- [x] D3 ALREADY UPSTREAM: composer multi-select (selectedModels/onToggleModel)
      fans one prompt out via useMultipleModelSend — one background thread +
      worktree per model. Done: role metadata now rides along (see D4).
- [x] D4 Agent roles: a clear option assigning each provider/model a role —
      orchestrator/lead, coder, designer, reviewer. Lead breaks down the
      task and delegates; coder implements; designer owns UI/UX; reviewer
      checks output before it's presented. Role picker UI + per-role
      provider/model mapping; orchestrator gets the coordination prompt.
      Decided: orchestrator is a ROLE one of the four providers holds (not
      a 5th agent); roles are USER-EXTENSIBLE (add "tester", "docs"...);
      role assignments live as PROJECT DEFAULTS (per-project role map,
      reusable across runs — per-run override is a maybe-later).
      DONE: `agentRoles` + `agentRoleAssignments` project-scoped settings
      (defaults: orchestrator/coder/designer/reviewer); Agent team section in
      Project Defaults settings (rename, assign provider+model, edit role
      prompt, add/remove roles); role badges in the model picker; fan-out
      threads titled "Role: <prompt>" with the role prompt prepended.
      TEAM MODE (Devin-style): with an Orchestrator role assigned, a
      multi-model send routes ONE message to the orchestrator's model —
      buildAgentTeamSendPlan composes the roster (teammate roles,
      providerInstanceId/model, role briefs) so the lead delegates via the
      upstream orchestration toolkit (`delegate_task`,
      `orchestrator_capabilities`) and children report into one thread tree.
      Falls back to parallel fan-out when no orchestrator is assigned.
      Planner-aware: a "planner" role in the roster adds plan-first
      sequencing instructions; Planner is a default role + missing built-in
      roles get one-click preset chips in Agent team settings.
      Per-run override: on a new thread with several models and an
      Orchestrator assigned, "Send without the team" fans that send out
      instead of routing it through the orchestrator.
- [x] D5 Usage/time visibility: thread-level rollup shipped —
      ThreadDetailsTokenUsage sums providerTurns (turns + total time,
      input/output/cached/reasoning tokens) in the details panel.
      Per-turn counts join run → attempt → provider turn onto the
      "Worked for" row. Loaded delegate threads roll up under Team.
      A Cost row appears when a provider reports a price (OpenCode step
      cost is copied onto the turn).
- [x] D6 ScratchPad, Checklist & MCP for Agent Team (REA): - Shared `scratchpad.md` parser/serializer (`@egresscode/shared/scratchpad`)
      combining `## Checklist` (enforcing at most one `in_progress` item at a
      time, with optional `[Role]` owner tags) and `## Notes`. - New T3 MCP tools `ec_scratchpad` (`read`, `append`, `write`, `clear`)
      and `ec_checklist` (`read`, `set`, `add`, `update`, `clear`) in
      `apps/server/src/mcp/toolkits/scratchpad/`. Delegated child threads
      walk up to the root thread's workspace root so the whole team shares
      one `scratchpad.md`. - Exposed directly in `McpToolExposure` (`DIRECT_TOOLS`), `tool_search`,
      and HTTP MCP enabled for Devin (`acpRegistry`). - Updated `DEFAULT_AGENT_ROLES`, `TEAM_LEAD_INSTRUCTIONS`,
      `TEAM_PLANNER_INSTRUCTIONS`, and `EC_CODE_ORCHESTRATION_SECTIONS` to
      drive the ScratchPad + Checklist MCP workflow, plus a "Use default role
      prompts" action in AgentTeamSettings. - Live Checklist & Scratchpad UI (`ThreadDetailsScratchpadPanel`) in the
      Thread Details panel.

## Ideas / notes (add everything here)

- Feed URL needs care: RustWeb serves `static/` — a `egresscode-updates` dir there
  ships with Web releases; confirm the static route shape first.
- Thread model note: "per-root threads" + "all roots always" coexist —
  agents always see all roots; the thread's bound root is only the default
  context for git status/diff/file pickers.

## Open questions

- Which T3 "workspace" becomes the switcher unit — project, or a new
  workspace record grouping roots? (Check whether upstream has anything
  workspace-shaped already before designing.)
- Upstream sync policy: stay close to `main` (easy merges) vs diverge?
