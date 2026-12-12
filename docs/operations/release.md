# Release Checklist

> For maintainers. Using Egress Code? See [docs/user](../user/).

This document covers the unified release workflow for stable and nightly desktop releases.

Beta is the product label, not a release channel or version suffix. Release channels
remain stable and nightly. To ship 0.1.0 Beta, use `channel=stable` and
`version=0.1.0`. Removing the Beta label later is a branding change independent of
the version.

## What the workflow does

- Workflow: `.github/workflows/release.yml`
- Triggers:
  - manual `workflow_dispatch` with `channel=stable`, the normal way to ship stable. Stable
    and nightly dispatches must select `main`; preview may select any branch. The channel defaults
    to preview so an omitted selection cannot publish a stable release.
  - push tag matching `v*.*.*` for a stable release of an explicit commit
  - scheduled nightly check every 30 minutes
  - manual `workflow_dispatch` with `channel=nightly`
  - manual `workflow_dispatch` with `channel=preview`, the maintainers' test train. It exercises the release flow up to a draft release (build, sign, notarize, smoke) for a commit that end users must never receive, which is how an unmerged branch or a risky change gets a real release run before it lands. It builds the triggering commit with nightly's versioning under the `preview` prerelease identifier (`0.0.41-preview.<date>.<run>`) and leaves its GitHub prerelease as a draft. It publishes nothing to npm. It stays a draft because a draft has no git tag, and published preview tags hide nightlies from the updater (see [Update feed](#update-feed)). Do not publish a preview draft by hand. Preview is not on the schedule, its desktop builds carry no update feed, and no updater manifest (`latest*.yml`, `nightly*.yml`, blockmaps) is attached, so a stable or nightly install cannot be offered one. The only ways onto a new preview are by hand: the draft release, which maintainers can open, and the run's Actions artifacts. A draft's files are not public, so `ECCODE_CHANNEL=preview` and `ec update --channel preview` see only previews published before this rule, and a fresh `npx ec@preview` fails while npm's `preview` dist-tag names a draft. Rebase a branch onto `main` before dispatching a preview from it. The run uses the branch's own `release.yml`, and an older copy publishes the preview with a tag. The release itself is named as a maintainer test build and its body is a warning rather than generated notes: a changelog of unmerged branch history is not a changelog, and nightly and stable notes are unaffected because each series resolves its previous tag within its own channel. The hosted web app and Discord announcements are skipped. Keep it; it costs nothing when idle.
- A manual stable release builds the commit of the latest published nightly, not `main` HEAD.
  Nightly is the release candidate: verify the nightly, then promote it. Merges to `main` keep
  landing while you verify and never leak into the stable build.
  - The version defaults to the one the nightly previewed (`0.0.39-nightly.*` ships as `0.0.39`).
    Pass the `version` input to override it, for example for a minor bump.
  - The stable tag is created on the nightly's commit when the GitHub Release is published.
  - For the first stable promotion after the distribution switch, explicitly pin a nightly built
    with the new Windows-only metadata layout. Confirm it has both NSIS installers and the merged
    `nightly.yml`, then create the stable tag on that nightly's commit as described
    below.
  - Pushing a `vX.Y.Z` tag by hand still works and builds exactly the tagged commit. Use it when
    the commit to ship is not the latest nightly, such as a cherry-picked fix on a release branch.
- Runs lint, typecheck, and tests alongside artifact builds. Publishing waits for every check.
- Reads the shared production EC Connect relay URL and Clerk client configuration before packaging clients.
- Builds the platform-independent JS (server bundle, web client, Electron main) once in the `build_bundle` job and hands it to every platform job as the `js-bundle` artifact; the platform jobs only package it, so no runner rebuilds it.
- Packages Windows `x64` and `arm64` NSIS installers in `desktop_win_x64` and
  `desktop_win_arm64`. Each job depends on the shared relay config and the
  matching Linux CLI archive, which it embeds for WSL. Both package and sign with
  jsign on Linux. Native verification runs on `windows-2025` and
  `windows-11-arm` respectively. It checks the packaged payload and runs the
  CLI archive and resource monitor.
- Publishes one GitHub Release with all produced files.
  - Stable tags with a suffix after `X.Y.Z` (for example `1.2.3-alpha.1`) are published as GitHub prereleases.
  - Only plain stable `X.Y.Z` releases are marked as the repository's latest release.
  - Nightly runs are always GitHub prereleases and never marked latest.
  - Automatically generated release notes are pinned to the previous tag in the same channel, so stable compares to the previous stable tag and nightly compares to the previous nightly tag.
  - The release job's **Write release notes** step (`scripts/generate-release-notes.ts`) builds the body: a computed header line, a short summary from `gpt-6.1-terra`, and GitHub's generated list folded under `<details>`. It needs the `OPENAI_API_KEY` secret. The desktop update popover shows up to seven highlights and the number of other fixes and performance improvements. Mobile-only commits count toward release totals but cannot be highlights. The offered release's age comes from the update feed's `releaseDate`. The nightly Discord post shows the part above `<details>`. If summary generation fails, the release uses GitHub's generated notes.
- Includes Electron auto-update metadata (for example `latest*.yml`, `nightly*.yml`, and `*.blockmap`) in release assets.
- Builds five standalone CLI archives (`ec-<version>-<platform>-<arch>.tar.gz`,
  `.zip` on Windows) and publishes `SHA256SUMS` from the final bytes.
  `cli_linux_x64`, `cli_linux_arm64`, and `cli_mac_arm64` run in CLI-only mode.
  The Windows desktop jobs also produce the matching Windows CLI archives.
  All five are smoke-tested on target hardware. There is no Intel Mac archive.
  - The archive holds the server as a Node single-executable (`scripts/build-cli-archive.ts`), so unpacking it needs neither Node, npm, nor a compiler. It is the only form in which Egress Code manages a runtime: the desktop's SSH environments, the boot service, `ec update`, and the install scripts all download and verify this archive against `SHA256SUMS`. The `ec` npm package exists for people who run `npx ec` or `npm install -g ec` themselves, and it downloads this same archive too; nothing in the product installs from npm. The `curl | sh` installers are `scripts/install.sh` and `scripts/install.ps1`; the marketing site copies them into its `public/` at build time (`apps/marketing/scripts/stage-install-scripts.mjs`) and serves them at `/install.sh` and `/install.ps1` on the marketing domain.
  - The root `package.json` pins `engines.node` to the exact Node version used by development, CI and standalone executables. Keep it exact: cross-target builds download that version, and native executable builds reject a different host Node version. TEMPORARY: Linux arm64 executables build only on a Linux arm64 host and are injected with postject, because Node's `--build-sea` output cannot load on 16 or 64 KiB page kernels. Revert when [nodejs/node#67048](https://github.com/nodejs/node/issues/67048) is fixed. Runtime changes need a new Egress Code release version because installed runtimes are cached by that version.
  - macOS archives are signed with the Developer ID certificate and notarized when the Apple secrets are present (ad hoc otherwise, which still runs from `curl`/`tar` installs). Windows executables use the same Azure Trusted Signing setup as the installer. Every native addon in the macOS archive is signed too, since the hardened runtime refuses unsigned libraries.
  - Each archive is extracted and executed (`scripts/smoke-cli-archive.ts`) on its build runner, or on the `verify_runner` for Windows.
- After the GitHub Release is published, publishes the `ec` npm package with OIDC trusted publishing from the same workflow file. It is only a launcher (`scripts/npm-launcher/ec.mjs`): on first run it downloads its exact version's CLI archive from the GitHub Release, verifies it against `SHA256SUMS`, and unpacks it into `<EC home>/runtime/versions/<version>`, the layout the install scripts and `ec update` share. The executables are not on npm. They used to be, as `@eccode/ec-<platform>-<arch>` optional dependencies, but npm's publish-time scanning held those 80-250 MB packages back for up to an hour after the launcher was live, and every install in that window got a launcher with no executable. Those packages stay on npm at their old versions and get no new ones. Because the launcher reads from the release, `publish_cli` runs after `release`, never before.
  - stable releases publish npm dist-tag `latest`
  - nightly releases publish npm dist-tag `nightly`
  - preview releases publish nothing to npm
  - one-time setup: package `ec` needs a trusted publisher registered for this workflow file (see below).
- Builds the hosted web app on Vercel while the desktop jobs run, and makes it live only after a release is published:
  - stable releases are aliased to the `latest` hosted app channel
  - nightly releases are aliased to the `nightly` hosted app channel
- Signing is optional and auto-detected per platform from secrets.

## Required release credentials

Stable releases require these GitHub Actions secrets in addition to the platform and deployment
credentials documented below:

- `RELEASE_APP_ID`
- `RELEASE_APP_PRIVATE_KEY`

The finalize job uses them to commit and push aligned package versions to `main` as the Release App.
GitHub Release publication uses the repository-scoped workflow token so it has a rate-limit quota
independent from the shared Release App installation.

## EC Connect relay deployment

The relay is a shared control plane versioned separately from client releases. Stable and nightly
client builds must point at the same relay so users see the same linked environments when switching
release channels.

`.github/workflows/deploy-relay.yml` deploys Alchemy stage `prod` on every push to `main`. Stable
and nightly releases read the relay URL and Clerk client configuration from the existing
`production` GitHub Actions environment before building desktop, CLI, or hosted web artifacts. That
environment admits only `main` and `v*` tags, so preview releases, which may run from any branch,
take the same public identifiers from `.env.example`; keep it in step with the `production` values.
Every channel reads the relay client tracing config from Alchemy state with the repository-level
`CLOUDFLARE_API_TOKEN`, so moving that token into `production` would break preview releases.

Required repository variables shared by relay deployments:

- `CLOUDFLARE_ACCOUNT_ID`
- `PLANETSCALE_ORGANIZATION`
- `AXIOM_ORG_ID`

Required repository secrets shared by relay deployments:

- `CLOUDFLARE_API_TOKEN`
- `PLANETSCALE_API_TOKEN_ID`
- `PLANETSCALE_API_TOKEN`
- `AXIOM_TOKEN`

Required `production` environment variables:

- `RELAY_API_ZONE_NAME`
- `RELAY_TUNNEL_ZONE_NAME`
- `CLERK_PUBLISHABLE_KEY`
- `CLERK_JWT_AUDIENCE`
- `CLERK_JWT_TEMPLATE`
- `CLERK_CLI_OAUTH_CLIENT_ID`
- `APNS_ENVIRONMENT`
- `APNS_TEAM_ID`
- `APNS_KEY_ID`
- `APNS_BUNDLE_ID`

Optional `production` environment variables:

- `RELAY_DOMAIN` when overriding the derived `relay.<RELAY_API_ZONE_NAME>` domain
- `RELAY_TUNNEL_CLEANUP_MODE` with `off`, `dry-run`, or `enabled`. Missing and blank values use
  `off`.
- `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` with the same values, for tunnels whose host never registered
  recovery. Missing and blank values use `off`.

Required `production` environment secrets:

- `CLERK_SECRET_KEY`
- `APNS_PRIVATE_KEY`

Optional `production` environment secrets:

- `ECCHAT_LINK_SECRET` for the EC Chat account link. It must match
  `ECCODE_LINK_SECRET` on EC Chat.

After changing a variable or secret, run the **Deploy EC Connect relay** workflow manually from
`main` with **force** unchecked. Alchemy compares the values the Worker reads and redeploys it when
one changed. Check **force** only to redeploy resources with no detected change.

The account-scoped repository credentials are consumed by Alchemy while provisioning relay stages; they
are not bound into the relay Worker. The production deployment uses an Axiom personal access token,
so `AXIOM_ORG_ID` must accompany `AXIOM_TOKEN`. The `prod` stage owns the retained PlanetScale
database. Local personal stages provision isolated branches from it and are never deployed by CI.
Production adopts the configured relay API and tunnel DNS zones as retained Cloudflare resources.
Personal stages reference the production-owned zones.

Developers deploy personal stages locally:

```sh
vp run --filter eccode-relay deploy -- --stage "$USER" --env-file .env.local
```

A same-repository PR labeled `relay:preview` deploys stage `pr-<number>` through
`.github/workflows/relay-preview.yml`, after approval in the `relay-preview` environment. Removing the
label or closing the PR runs `.github/workflows/relay-preview-cleanup.yml`, which destroys the stage
and sweeps its managed tunnels and DNS records. A nightly run destroys stages of closed labeled PRs
whose teardown failed. Fork PRs get no preview.

### Managed tunnel cleanup rollout

Keep `RELAY_TUNNEL_CLEANUP_MODE=off` for the first production deploy. That deploy applies the
nullable allocation migration and adds the recovery endpoints. Web and mobile clients need no
coordinated release. CLI and desktop server builds must reach users before cleanup is enabled,
because those builds register recovery and replace a deleted tunnel after wake.

1. Deploy the relay and migration with cleanup `off`.
2. Release the server build and confirm current hosts register recovery. Older hosts stay marked
   legacy and are only candidates under the legacy switch below.
3. Set `dry-run`, run a relay deploy, and read the sweep counters (`scanned`, `wouldDelete`,
   `skippedLegacy`, `skippedOrphan`, `failed`, `truncated`) across several sweeps. Each sweep records
   them, and the active `mode`, as `relay.managed_endpoint_reaper.*` attributes on its
   `relay.managed_endpoint_reaper.sweep` span in Axiom.
4. Run the disposable-host canary below.
5. Set `enabled` only after the canary recovers without a server restart.

The job runs every five minutes with a five-minute grace period for tunnels that lost their
connector, so a candidate is usually removed five to ten minutes after it goes down. Tunnels that
never connected wait an hour. One sweep attempts at most 100 deletions, so a backlog takes longer.
Changing `RELAY_TUNNEL_CLEANUP_MODE`, including turning cleanup off during an incident, needs a relay
deploy without force. Confirm the new `mode` on the next sweep span.

To roll back, set cleanup to `off` and run a relay deploy before downgrading any host. Keep the
recovery endpoints deployed while current server builds are in use. The nullable columns can stay.

### Legacy tunnel cleanup

A legacy tunnel belongs to a host that never registered recovery, usually one that went offline
before the recovery build shipped. `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` deletes these once Cloudflare
reports them down, or never connected, for more than 7 days. It is independent of
`RELAY_TUNNEL_CLEANUP_MODE`, and every other check still applies.

A deleted legacy tunnel keeps its allocation, so its hostname is kept. When the host comes back:

- On a build with recovery, the connector is rejected and the host requests a replacement tunnel at
  the same hostname.
- On an older build with a CLI link, startup provisions a new tunnel.
- On an older build linked from web or mobile, the host stays offline until Egress Code on that computer
  is updated.

Ship the web and mobile builds that show the offline reason before enabling legacy cleanup, so a
user whose host is affected sees what to do. The relay adds the `tunnel_released_at` allocation
column in its first deploy with this change; the legacy switch stays `off` until you set it.

1. Run `vp run --filter eccode-relay tunnels:census` with a read-only Cloudflare token. It counts
   tunnels in every relay stage. The reaper only sees its own stage's tunnels, so clean up the rest
   by hand.
2. Set the legacy mode to `dry-run`, deploy, and read `wouldDeleteLegacy`, `legacyOver30Days`,
   `totalDown`, and `totalInactive` on the sweep spans for a day. `wouldDeleteLegacy` counts only the
   tunnels a sweep inspected, at most 500 per status. `totalDown` and `totalInactive` are Cloudflare's
   counts of this stage's tunnels down for over five minutes and never connected for over an hour.
   They include ones the reaper skips, so they are an upper bound on the backlog. The share of `wouldDeleteLegacy` in each sweep's `scanned` estimates how
   much of that total is eligible.
3. Run the legacy steps of the disposable-host canary below.
4. Before enabling, confirm the web and mobile builds that show the "update Egress Code on that computer"
   message are live. Without them, a user whose older host lost its tunnel only sees it as offline.
5. Set the legacy mode to `enabled`. One sweep deletes at most 100 tunnels, four at a time, and
   stops starting new deletions after 90 seconds. A backlog of 20,000 takes about 17 hours if each
   sweep finishes its 100. Watch `deletedLegacy`, `attempted`, `failed`, and `truncated`. An
   `attempted` well under 100 with `truncated` set means the sweep stopped early: either the time
   budget ran out or Cloudflare rate-limited a deletion. The counters don't say which; the relay
   logs a warning with the Cloudflare error for each failed deletion.

In Axiom, filter the relay traces dataset on `name == "relay.managed_endpoint_reaper.sweep"` and
chart the `attributes.custom.relay.managed_endpoint_reaper.*` fields over time.

Set the legacy mode back to `off` and deploy if any of these happen:

- `failed` stays above a few per sweep. Read the warning log for the Cloudflare error.
- Users report an environment that is offline with the update message after they have updated Egress Code
  Code on that computer and restarted it.
- Relay request errors rise while sweeps run. Deletions share the Postgres connection pool with
  request handlers.

Turning the legacy mode off stops new legacy deletions; `RELAY_TUNNEL_CLEANUP_MODE` keeps deleting
tunnels of hosts with recovery while it is `enabled`. Deleted tunnels stay deleted; their hosts
recover as described above.

### Disposable-host canary

This test has not been run against a real Cloudflare account. Run it against a disposable relay
stage, test Cloudflare account, disposable host, and disposable EC home. Keep production cleanup at
`off` or `dry-run` until it passes. Do not stop a daily-use EC server.

1. Deploy the disposable stage with cleanup `dry-run`. Link a first disposable environment through
   web or mobile settings and confirm its tunnel is healthy and recovery is registered.
2. Stop that host and restart the same EC home on a different local port. Confirm the public
   hostname reaches the new port and sends nothing to the old one.
3. Link a second disposable environment with a server build that predates recovery registration.
   Capture its managed `cloudflared` child PID, confirm it belongs to that host, and pause only that
   child with `kill -STOP <legacy-pid>`. Wait until Cloudflare reports it down for over five minutes.
4. Capture the first environment's `cloudflared` child PID from its server logs, confirm ownership,
   and pause it with `kill -STOP <first-pid>`. Wait until Cloudflare reports it down for over five
   minutes.
5. Confirm dry-run counts the first tunnel in `wouldDelete` and the second in `skippedLegacy`.
6. Set cleanup `enabled` on the disposable stage and deploy. Confirm in the test Cloudflare account
   that the first tunnel is deleted and the legacy tunnel still exists.
7. Resume the first child with `kill -CONT <first-pid>`. Confirm the running server detects the
   repeated rejection, requests recovery, and becomes reachable at the same hostname without a
   restart.
8. Resume the legacy child with `kill -CONT <legacy-pid>` and confirm its tunnel reconnects.
9. Repeat with a physical sleep and wake cycle on a disposable laptop before broad rollout.

Legacy cleanup, on the same disposable stage:

10. Set `RELAY_LEGACY_TUNNEL_GRACE_MINUTES=10` and the legacy mode to `dry-run`, then deploy. The
    override shortens the 7-day grace period and is ignored on `prod`. Pause the legacy child again
    and wait until Cloudflare reports it down for over ten minutes.
11. Confirm the sweep counts it in `wouldDeleteLegacy`, then set the legacy mode to `enabled` and
    deploy. Confirm the legacy tunnel is deleted and its allocation row remains.
12. With the legacy host still on its old build, resume the child. A CLI-linked host provisions a
    new tunnel on its next restart; a web- or mobile-linked host stays offline.
13. Update that host to the current build and start it. Confirm it requests recovery and is
    reachable at the same hostname.
14. Remove `RELAY_LEGACY_TUNNEL_GRACE_MINUTES` from the disposable stage.

## Marketing site deployment

[Marketing](../../.github/workflows/marketing.yml) deploys independently of
product releases. It runs on trusted `main` pushes that affect marketing or
its installer scripts and can also be dispatched manually from `main`.
A manual run stages and smoke-tests a candidate by default. Enable `promote`
to make that candidate live. The smoke test compares both served install scripts
byte-for-byte with the source scripts and requests all four legal pages.

The workflow uses `VERCEL_TOKEN`, `VERCEL_ORG_ID` and optionally
`VERCEL_TEAM_SLUG`. If Vercel Deployment Protection is enabled for candidates,
set `VERCEL_MARKETING_AUTOMATION_BYPASS_SECRET` to the project's bypass secret.
Set the `eccode-marketing` project root to `apps/marketing` and keep Git
deployments disabled in `apps/marketing/vercel.ts`. If the build cannot read
the GitHub repository anonymously, configure a read-only `GITHUB_TOKEN` in
the marketing project's Vercel build environment.

## Mobile TestFlight and store releases

Merges to main publish compatible OTAs and build iOS prereleases with the `testflight`
profile at version `3.0.0`. Build numbers increment automatically. The committed app
version remains the App Store release version.

To release iOS, dispatch **Mobile EAS Production** with `mode=build`,
`profile=production`, `platform=ios`, and the intended version, such as `2.0.1`.
The workflow commits and pushes the version before building and uploading it.
Select that build in App Store Connect for App Store review.

To force a TestFlight rebuild, select `profile=testflight`, `platform=ios`, and
leave the version blank. Submit the first `3.0.0` build for external beta review
in App Store Connect. Later builds may still require review; uploads alone do
not guarantee external approval. TestFlight builds expire after 90 days.

Both release and TestFlight binaries receive compatible production-channel OTAs,
separated by their major-version fingerprints. Manual `mode=update` uses the
selected profile's version. Before releasing `3.0.0` to the App Store, advance
`build.testflight.env.ECCODE_MOBILE_VERSION` in `apps/mobile/eas.json` to the next
unreleased major and get its first beta build approved.

## Hosted web app release deployment

The hosted app is intentionally not deployed by Vercel's Git integration. The
web project disables automatic Git deployments in `apps/web/vercel.ts` via
`git.deploymentEnabled: false`. `.github/workflows/release.yml` builds the web
app with Vercel CLI as a staged production deployment (`--skip-domain`) while
the desktop jobs run, and aliases the channel domains to it after the GitHub
Release succeeds. Before aliasing, CI requests the extensionless Apple universal
link file and checks it against the checked-in JSON, including every iOS app
identifier. For a protected candidate, configure
`VERCEL_WEB_AUTOMATION_BYPASS_SECRET` for the web project.

Required GitHub Actions secrets:

- `VERCEL_TOKEN`
- `VERCEL_ORG_ID`
- `VERCEL_PROJECT_ID`

Optional GitHub Actions variables:

- `VERCEL_TEAM_SLUG`: overrides the Vercel CLI scope when the team slug is preferred over the `VERCEL_ORG_ID` secret.
- `ECCODE_WEB_ROUTER_URL`: defaults to `https://github.com/ElGodMES/EgressCode`.
- `ECCODE_WEB_LATEST_DOMAIN`: defaults to `github.com/ElGodMES/EgressCode`.
- `ECCODE_WEB_NIGHTLY_DOMAIN`: defaults to `github.com/ElGodMES/EgressCode`.

Required Vercel domains:

- `github.com/ElGodMES/EgressCode`: the router domain users open, updated by stable releases.
- `github.com/ElGodMES/EgressCode`: channel alias updated by stable releases.
- `github.com/ElGodMES/EgressCode`: channel alias updated by nightly releases.

The router domain uses `apps/web/vercel.ts` routes. Users opt into a channel by
visiting `/__eccode/channel?channel=latest` or
`/__eccode/channel?channel=nightly`; the router stores the
`eccode_web_channel` cookie and rewrites future requests on `github.com/ElGodMES/EgressCode` to
the matching channel alias.

The release deploy job rewrites release package versions before upload so the
hosted app's About panel renders the release version. Stable deploys alias the
same deployment to both the `latest` channel and the router domain so the router
rules stay current. Nightly deploys only alias the `nightly` channel. The job
also passes `VITE_HOSTED_APP_CHANNEL=latest|nightly`, which renders the hosted
update track selector in the About panel. Changing the selector navigates
through `/__eccode/channel` on the router domain so the user's channel cookie is
updated before redirecting to the hosted app root.

One-time Vercel dashboard setup:

1. Confirm the web project root directory remains `apps/web`.
2. Add the three domains above to the web project.
3. Disable automatic Git deployments in the dashboard if desired; the committed
   `vercel.ts` setting is the source-of-truth, but disconnecting Git in the
   dashboard is also safe.
4. Run one stable release deployment, or manually alias the current stable
   deployment, so `github.com/ElGodMES/EgressCode` points at a deployment containing the router
   rules in `apps/web/vercel.ts`. Future stable releases keep this alias current.

## Nightly builds

- Workflow: `.github/workflows/release.yml`
- Triggers:
  - scheduled check every 30 minutes
  - manual `workflow_dispatch` with `channel=nightly`
- Automatic nightlies require new commits and at least six hours since the last nightly was published, including manual nightlies.
- To pause automatic nightlies, run `gh variable set PAUSE_NIGHTLY -b true -R ElGodMES/EgressCode`. Scheduled runs then skip. Stable, preview, and manual nightly runs are unaffected. Resume with `gh variable delete PAUSE_NIGHTLY -R ElGodMES/EgressCode`.
- Manual nightlies bypass the time and change checks. Nightly runs remain serialized. Scheduled runs wait for an active nightly to finish, then check the publication gap before building.
- Runs the same desktop quality gates and artifact matrix as the tagged release flow.
- Publishes a GitHub prerelease only:
  - current tag format: `vX.Y.Z-nightly.YYYYMMDD.<run_number>`
  - `nightly-v...` is accepted only as a legacy previous-nightly tag
  - release name includes the short commit SHA
  - `make_latest` is always `false`
- Uses the next stable patch version as the nightly base. For example, `0.0.17` produces nightlies on `0.0.18-nightly.*`.
- Publishes Electron auto-update metadata to the dedicated `nightly` updater channel, so desktop users can opt into that track independently from stable.
- Publishes the `ec` npm launcher to the `nightly` npm dist-tag using the same nightly version.
- Does not commit version bumps back to `main`.

## Server self-update release invariant

Connected servers update to the client's exact version, not to an npm dist-tag. Servers that update
themselves download that version's CLI archive from the GitHub Release; servers run through npm are
handed a `ec@<version>` command to run. Every released client version must therefore have its
release archives, and then its npm launcher, available before users can receive that client.

The workflow enforces this ordering:

1. `release` publishes the GitHub Release with the CLI archives and `SHA256SUMS`. Stable and
   nightly upload to a draft and publish only after all assets are attached, so a new version in the
   desktop update feed already has its archives. **Update everything** relies on this to update
   background-service hosts before npm has the version. Rerunning `release` after publication
   replaces assets in a public release, so service updates can fail until the upload finishes.
2. `publish_cli` publishes the `ec@<version>` launcher, which downloads from that release, on
   stable and nightly. A preview stays a draft and publishes no launcher.
3. `deploy_web` depends on both before moving the hosted channel to the new client.
   `build_web` builds that client earlier with `vercel deploy --prod --skip-domain`, which
   leaves the custom domains alone but moves the project's own `*.vercel.app` production
   hostname. That hostname is behind Vercel SSO, so users only get the client through the
   custom domains.

Desktop auto-update reads the GitHub Release directly, so a desktop client can see the new version
a few minutes before `ec@<version>` is on npm. Only the copied manual command for npm-run servers
depends on npm, and it works once `publish_cli` finishes.

Preserve these dependencies when changing the release graph. Publishing a client first would leave
the **Update server** action targeting a package version that does not exist yet.

For a release smoke test, confirm `npm view ec@<version> version` returns the expected version, then
connect the new client to a server on the previous version and verify that the update action
reconnects to the matching server. When the release adds database migrations, verify that the
remote update applies them and reconnects. A failed trial must restore the database snapshot and
restart the previous server. If the installed launcher does not support the target protocol,
verify that the update stops before restart and run `npx ec@<version> service update` once on the
server machine. Also test the manual or desktop-managed guidance when those environments are
available.

## Update feed

A nightly install finds the newest nightly in up to three places.

- `releases.atom` lists the 10 newest git tags in the repository, of any kind, and a day's
  `preview` tags can sort above its `nightly` ones. Every install reads it first and takes its first
  nightly entry. Nightlies before `0.1.10-nightly.20261112.4603`, and stable `0.1.9` and older
  switched to the nightly channel, read nothing else. Ten other tags in a row hide every nightly
  from them.
- `releases/download/update-feed/nightly.json` names the newest nightly. Installs that know the
  pointer read it after the feed and take the newer of the two, so their updates do not depend on
  tag order. The `update-feed` release holds that file. Never delete it.
- The GitHub REST API, without auth, at 60 requests per hour per IP. Installs from `4603` on scan
  it when the feed has no nightly. Installs that know the pointer do so only when the pointer also
  offers nothing new.

The release workflow's `Check the update feed` job runs on every scheduled tick, unless
`PAUSE_NIGHTLY` is set, and after every nightly. It waits in the same queue as nightlies and
previews. It rewrites a missing or outdated pointer. Its last step fails when the first nightly
in the feed is not the newest one. A feed it could not read is only a warning: that says nothing
about the tags, and the next tick reads it again.

When that step fails, installs that read only the feed cannot reach the newest nightly. If the
feed still names an older nightly first, installs from `4603` up to the first build with the
pointer miss it too, because their API scan runs only when the feed has no nightly at all. The job
log lists the tags in the feed. The usual cause is a preview dispatched from a branch that was not
rebased onto `main`. Delete the tags nothing needs with `git push origin :refs/tags/<tag>`.
Converting a release to a draft keeps its tag, so it does not help. To keep this from happening,
anything users should not be offered as an update stays a draft.

To pull a bad nightly, delete its release and tag, then run
`gh release delete-asset update-feed nightly.json`. Installs fall back to the feed until the next
unpaused tick or manual nightly rewrites the pointer. Without that command, installs that know the
pointer report an update error until then. If npm's `nightly` dist-tag still names the pulled
build, also move it to the last good one with `npm dist-tag add ec@<version> nightly`. The channel
switch in Settings reads that tag and refuses an older desktop build.

## Desktop auto-update notes

- Updater runtime: `apps/desktop/src/updates/DesktopUpdates.ts`.
- `electron-updater` adapter: `apps/desktop/src/electron/ElectronUpdater.ts`.
- `apps/desktop/src/main.ts` only wires the updater layers into the desktop runtime.
- Update UX:
  - Background checks run on startup delay + interval.
  - No automatic download or install.
  - The desktop UI shows a rocket update button when an update is available; click once to download, click again after download to restart/install.
- Provider: GitHub Releases (`provider: github`) configured at build time.
- Repository slug source:
  - `ECCODE_DESKTOP_UPDATE_REPOSITORY` (format `owner/repo`), if set.
  - otherwise `GITHUB_REPOSITORY` from GitHub Actions.
- Required release assets for updater:
  - Windows `x64` and `arm64` NSIS installers (`.exe`)
  - `latest.yml` for stable or `nightly.yml` for nightly, merged from the two Windows architectures
  - Windows `*.blockmap` files for differential downloads

### Windows payload topology and update validation

Windows packages the bundled server and only its runtime-external/native
dependency closure in `resources/server.asar`. Native modules and helper
executables declared as unpacked by that archive must be present at the matching
paths below `resources/server.asar.unpacked`. The Windows-native backend reads
the archive in place through Electron. Packaged Windows builds also ship
`resources/wsl-runtime.tar.gz` plus its SHA-256 sidecar: the Linux CLI archive
(`ec-<version>-linux-<arch>.tar.gz`, the same arch as the Windows host) built
by the matching Linux CLI job and handed to the Windows desktop build as
`--wsl-runtime`, copied in verbatim so WSL runs the exact bytes a Linux user
downloads. WSL verifies and extracts that archive
into `~/.ec/wsl-runtime/sha256-<archive-digest>` inside the selected distro,
then reuses it for later launches of the same update.

Windows keeps JavaScript and package metadata inside `app.asar` and unpacks only
native libraries and helper executables. Avoid enabling whole-package smart
unpacking: each loose file adds work to NSIS installation and counts against
the payload limit.

The artifact builder rejects a Windows package when any of these invariants
break:

- `resources/server.asar` is absent or does not contain the server entry.
- Any file marked unpacked in the ASAR header is absent from
  `resources/server.asar.unpacked`.
- On same-architecture Windows builds, the packaged primary cannot load the fff
  native library from inside `server.asar` through its `.unpacked` sibling.
- The isolated, extracted sidecar cannot load the server entry with plain Node.
- A Windows build given `--wsl-runtime` omits the WSL archive or SHA-256
  sidecar, or the sidecar digest does not match the emitted archive.
- The emitted WSL archive is not a Linux CLI release archive: it must unpack to
  a single `ec-<version>-linux-<arch>` directory holding `ec`, `client/`, and
  `node_modules/` with the Linux node-pty binary, and must not carry a loose
  server bundle (`bin.mjs`).
- The external Windows resource monitor is absent.
- The unpacked Windows application contains more than 120 files.

Cross-architecture Windows builds retain every structural and extracted-sidecar
check, but skip executing the target Electron binary. A same-architecture build
for each release target must exercise the primary native-load probe.

NSIS differential packaging remains enabled. A sidecar layout transition can
produce a larger one-time download; subsequent small releases retain their
blockmaps, with a 60 MB maximum for a representative sidecar-to-sidecar update.

### Windows installed-app release gate

The x64 job runs on GitHub-hosted `windows-2025` and the arm64 job runs on
`windows-11-arm`. Each job verifies the extracted payload, then exercises a silent
per-user install. Stable and nightly jobs require the earlier published release
selected by preflight on the same channel. Both predecessor installers must match
the published merged manifest. Missing releases, assets, and hash mismatches block
publication.

The job launches the predecessor with a seeded thread, checks for the exact
candidate through a loopback update feed, and verifies the downloaded installer
against the candidate manifest before running it silently. The installed candidate
must reopen the thread and retain a renderer storage value in the same profile.
The job uninstalls the app and removes the disposable profile. The job has 30
minutes, with 120 seconds per installer, 60 seconds per UI step, and 180 seconds
for the download.

Previews exercise candidate install and relaunch. To authorize a channel's first
published installer, set the repository variable `WINDOWS_UPGRADE_BOOTSTRAP_TAG` to
the exact release tag for that run. The job still requires a successful paginated
release lookup showing there is no earlier published release on that channel.
Git-only tags can appear in changelog history before the first published installer.
Remove the variable after the bootstrap.

Keep the manual Windows upgrade check until a true predecessor upgrade has passed
on both GitHub-hosted architectures. The automated gate drives the desktop check
and download actions and runs the cached installer directly. Manual verification
still covers the updater's install action and restart.

## 0) npm OIDC trusted publishing setup (CLI)

`build_bundle` builds the version-matched `ec.tgz` with `node scripts/build-npm-launcher.ts` and
uploads it as the `npm-launcher` artifact. After the GitHub Release is published, `publish_cli`
checks out only what it needs to set up the project's Node.js, downloads that exact upload by the
artifact ID `build_bundle` outputs (never by name), checks the tarball version, and runs
`npm publish --provenance` on it. That is the only package published per release.

Checklist:

1. Confirm the npm org owns package `ec`.
2. For `ec`, configure a Trusted Publisher in the npm package settings:
   - Provider: GitHub Actions
   - Repository: this repo
   - Workflow file: `.github/workflows/release.yml`
   - Environment (if used): match your npm trusted publishing config
3. Ensure npm account and org policies allow trusted publishing for the package.
4. Create release tag `vX.Y.Z` and push; the workflow publishes the GitHub Release and then the
   launcher with npm dist-tag `latest`.
5. Nightly runs publish with npm dist-tag `nightly`; preview runs do not publish.

## 1) Release validation and unsigned builds

There is no dry-run tag path. Pushing any accepted non-nightly tag, including
`v0.0.0-test.1`, classifies the run as the stable channel. It publishes `ec` with npm dist-tag
`latest`, creates a real GitHub Release, aliases the hosted app to `github.com/ElGodMES/EgressCode` and
`github.com/ElGodMES/EgressCode`, and can commit a version bump to `main` in the finalize job. Do not push a test tag
to validate the workflow.

Use `workflow_dispatch` with `channel=preview` to exercise packaging, signing,
verification, and draft release assembly without publishing a release or npm
package. Do not publish the draft. A manual nightly is a live release and does
not deploy marketing.

Manual `channel=stable` is also a real stable-channel release. Omitting signing secrets only makes
platform artifacts unsigned; it does not prevent publication.

### Run workflow tests from Windows

The workflow fixtures use Git for Windows Bash. Marketing, Apple universal link, and relay tests
also need jq. For checkout-local setup, download `jq-windows-amd64.exe` from the jq 1.8.1 release
and verify its SHA-256 with `Get-FileHash -Algorithm SHA256`. The expected digest is
`23cb60a1354eed6bcc8d9b9735e8c7b388cd1fdcb75726b93bc299ef22dd9334`. Save the verified file as
`node_modules/.cache/workflow-tools/jq.exe`. If that file is absent, the tests use jq if it is
already available to Git Bash. The Windows-filtered installer workflow cases require only Git Bash.

From PowerShell at the checkout root, run:

```powershell
$tests = Get-ChildItem -LiteralPath .github/scripts -Filter '*.test.cjs' -File
node --test @($tests.FullName)
```

### Local Windows installer handoff

Locally built Windows installers are handed off through the primary checkout's Git-ignored
`release/` directory. On the maintainer workstation this is `C:\Github\EgressCode\release`; the path
is workstation-specific, not a requirement for other maintainers.

- Builds may stage in isolated worktrees or scratch directories. Staging is disposable, not delivery.
- Copy the finished versioned installer (for example `EgressCode-0.1.35-x64.exe`) and its SHA-256
  checksum into `release/`, then recompute the copied installer's digest and confirm it matches.
- The mapped update feed on that workstation, `Z:\HWSCH\Web\egresscode-updates`, is a separate
  distribution destination, not the default local handoff. Write to it, or any other mapped update
  feed, only when explicitly asked.

This handoff does not change GitHub publication or the desktop builder's behavior.

## 2) Apple signing and notarization for the macOS CLI

Export the Developer ID Application certificate and private key as a
password-protected `.p12`. Store its base64 as `CSC_LINK` and the export password
as `CSC_KEY_PASSWORD`. Set `APPLE_API_KEY` to the raw App Store Connect Team API
key (the `.p8` contents), and set `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`.

The CLI-only job imports the certificate, signs the ARM64 CLI and its native
addons, and waits for Apple to accept notarization before uploading the
archive. No Electron provisioning profile or desktop entitlements are needed
for this archive. iPhone signing remains part of the separate EAS workflow.

## 3) Azure Trusted Signing setup (Windows)

Required secrets used by the workflow:

- `AZURE_TENANT_ID`
- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`
- `AZURE_TRUSTED_SIGNING_ENDPOINT`
- `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`
- `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`
- `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`

Checklist:

1. Create Azure Trusted Signing account and certificate profile.
2. Record ATS values:
   - Endpoint
   - Account name
   - Certificate profile name
   - Publisher name
3. Create/choose an Entra app registration (service principal).
4. Grant service principal permissions required by Trusted Signing.
5. Create a client secret for the service principal.
6. Add Azure secrets listed above in GitHub Actions secrets.
7. Re-run a tag release and confirm Windows installer is signed.

## 4) Ongoing release checklist

1. Pick the latest nightly and verify it: run the smoke test above against its artifacts and
   check the nightly channel for regressions.
2. Dispatch the Release workflow with `channel=stable`. Leave `version` empty unless the version
   should differ from the one the nightly previewed.
3. Confirm the `Resolve release commit` notice names the nightly tag and commit you verified. If a
   newer nightly published in between, the run builds that one instead.
4. Verify workflow steps:
   - preflight passes
   - release quality checks pass
   - `build_bundle` and all platform builds pass
   - `publish_cli` publishes the exact release version after the release job
   - release job uploads expected files
5. Smoke test downloaded artifacts.

## 5) Troubleshooting

- macOS CLI archive unsigned when expected signed:
  - Check the Developer ID certificate and export password, and the three Apple notarization secrets.
- Windows build unsigned when expected signed:
  - Check all Azure ATS and auth secrets are populated and non-empty.
- Build fails with signing error:
  - Retry with secrets removed to confirm unsigned path still works.
  - Re-check certificate/profile names and tenant/client credentials.
