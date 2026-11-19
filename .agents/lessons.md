## 2026-11-18

- 57fb6154 PowerShell Measure-Object -Line counts non-blank lines only. A 90–120 line README budget means total file lines, which is (Get-Content README.md).Count, not Measure-Object -Line.
- 7f0183fc The user overrode the README fact lock: remove every T3, t3.codes, pingdotgg/t3code, and T3Tools trace and identify the repo as EgressCode. Do not keep upstream T3 names as the published identity.
- 7d479ce6 When writing rebrand replace-regexes, bound tokens to real delimiters: `npx t3@(\S+)` swallowed closing backticks/periods (use `([^\s`]+)`or a char class), and a host class`[a-zA-Z0-9-]+`ate the`-`in shell`${VAR:-default}` expansions. Grep the replacements afterward for glued or mangled output.
- 0ae33e53 Vercel alias defaults in release.yml are hostnames passed to vercel alias set. Do not replace latest.app or nightly.app defaults with bare github.com or a URL path.

## 2026-11-19

- 84e72bc7 During a staged megacommit, never run repo-wide `vp lint --fix`: it removes stale `t3code/` oxlint-disable lines without always adding `eccode/` replacements, exposes hundreds of rule hits, and can corrupt ternaries (e.g. AgentActivity.tsx, branding.logic.ts). Fix only the files pre-commit names, or migrate disable prefixes in bulk before fix.
- 985e454d Hook-time knip rebuilds mobile WebView streams and fails if those entries still import @t3tools/client-runtime. Rename those imports to @egresscode/client-runtime and stage them before commit. A standalone knip:check can pass while the hook still fails.
- 34fabf93 When verifying bounded workspace search coverage, compare an identical known literal at the root and at its source file and assert completeness independently of hit count. The current root call can miss a known hit and still report truncated=false.
- 4e587da7 When adapting a bounded search backend for scoped MCP queries, apply scope before the backend cap and keep files examined distinct from files with matches. A mock returning one in-scope hit cannot catch starvation from earlier out-of-scope results. Use a fixture that actually exceeds the old budget.
- 2dd281b3 A second active-child snapshot before an asynchronous delegation dispatch does not make admission atomic. Enforce the invariant at serialized admission or reserve a slot through commit, and verify with concurrent requests using distinct command IDs.
- 087cb3bd Effect 4 SynchronizedRef.modifyEffect consumes [result, nextState] and returns result directly. Destructuring its output again can throw after committing the reservation. Scope admission and dispatch so cancellation or an error cannot strand a reservation, and exercise the real service with concurrent distinct command IDs.
