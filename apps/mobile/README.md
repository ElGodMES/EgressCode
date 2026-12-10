# Egress Code Mobile

> [!NOTE]
> To install the released app from the App Store, see [Mobile app](../../docs/user/install.md#mobile-app). This guide covers building it from source.

## Quickstart

> [!NOTE]
> Uses native modules so using Expo Go is not supported. You need to use the Expo Dev Client.

This app has three variants:

- `development`: Expo dev client, installable side-by-side as `Egress Code Dev`
- `preview`: persistent internal preview build, installable side-by-side as `Egress Code Preview`
- `production`: store/release build as `Egress Code`

Run commands from `apps/mobile`.

EC Connect is optional and disabled in a fresh clone. Public configuration belongs in the
repository-root `.env` or `.env.local`, not an `apps/mobile/.env` file. See
[`../../.env.example`](../../.env.example).

## Development

The iPhone companion connects to your Egress Code server, including a server running on Windows.
Use a Mac with Xcode for the iOS Simulator and native builds. From Windows, use a linked Mac or
device session and an isolated backend origin reachable from the simulator. See
[test-ec-mobile](../../.agents/skills/test-ec-mobile/SKILL.md) for Device panel verification.

Boot an iOS Simulator, then install the native client that matches this checkout before starting Metro:

```bash
vp run mobile:install ios [simulator-udid]
vp run dev:client
```

The device argument can be omitted when exactly one simulator is booted. The helper
compares this checkout's Expo fingerprint and the installed binary with its last install record,
and reuses a matching client. Otherwise it installs the build for that fingerprint from
`~/.cache/eccode/native-clients/artifacts`, then the shared task cache, and builds only when
neither has it. A build runs in the `Mobile Dev Client` workflow on Blacksmith macOS when `gh` may dispatch workflows on
`ElGodMES/EgressCode` and HEAD is pushed; the helper waits for the client in the shared cache.
Otherwise, or when HEAD lacks your native edits or `EC_NATIVE_CLIENT_BUILD=local` is set, it builds
on the Apple silicon Mac. The workflow builds the simulator client on native changes to main.
One iOS simulator build serves the supported iPhone and iPad simulators. Build output goes to the
log file it prints (`EC_NATIVE_CLIENT_VERBOSE=1` streams it instead). Builds are shared back when
your task-cache login (`bash infra/task-cache/install.sh`) can write. `EC_NATIVE_CLIENT_CACHE=read`
skips the upload and `off` skips the shared cache. Physical iPhones still use `vp run ios:dev`.

`--session <name>` installs into an agent-device session opened elsewhere, such as a device pool
or a cloud simulator. Run `vp run mobile:install ios --session <name> --config <file>
--metro http://<metro-host>:8081` with the config from `device_open`. If the fingerprint is not
cached, prepare it with `vp run mobile:install ios --prepare` on the Mac before opening a leased
simulator.

For a read-only decision, run `node ../../scripts/mobile-native-client.ts check ios
[device]`: exit 0 means compatible, 2 means an install is needed, and 1 means an operational error.
An externally installed client is unverified until the helper installs it once.

Start Metro for an already verified dev client:

```bash
vp run dev:client
```

Metro keeps its transform cache between ordinary starts. If the cache itself is causing stale or
invalid output, clear it for one development-client start:

```bash
vp run dev:client:reset
```

Run that reset once after installing or changing the Uniwind dependency patch. Cached transforms
can otherwise reference its previous pnpm package path. Ordinary Metro starts still keep the cache.

Component edits use Fast Refresh. See [mobile development lifecycle](../../docs/internals/mobile-development.md)
before changing runtime ownership or refresh behavior.

Build and run the local iOS dev client:

```bash
vp run ios:dev
```

After changing a native dependency patch, rerun CocoaPods before rebuilding an existing iOS
project. pnpm gives each patch hash a new package path; Pods can otherwise keep compiling the
previous directory.

If your Xcode account only has a Personal Team, use a bundle identifier you control and opt into the
reduced-capability local build. Personal Team builds omit the widget and share extensions, push
entitlement, and native Sign in with Apple entitlement; builds without this opt-in are unchanged.

```bash
ECCODE_IOS_PERSONAL_TEAM=1 \
ECCODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.eccode.dev \
vp run ios:dev
```

Build and install a self-contained Release app that does not need Metro:

```bash
vp run ios:release
```

The Personal Team equivalent also needs a unique bundle identifier:

```bash
ECCODE_IOS_PERSONAL_TEAM=1 \
ECCODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.eccode \
vp run ios:release
```

Build and run the local iOS preview app:

```bash
vp run ios:preview
```

Inspect the resolved Expo config for a variant:

```bash
vp run config:dev
vp run config:preview
```

Run static checks for mobile native code:

```bash
node ../../scripts/mobile-native-static-check.ts
```

The native lint task runs SwiftLint. If it is missing, the task warns and skips it locally.
CI installs it from `apps/mobile/Brewfile` before running the native checks.

Verify ActivityKit presentation and notification deep links on a simulator. Use a signed build with
push entitlements on a physical iPhone to verify APNs registration and relay delivery.

## EAS Builds

Preview and production variants use Expo fingerprinting so OTA updates only reach binaries with matching native dependencies, config plugins, and patches. CI uses the `preview:dev` profile to reuse a compatible native build when possible.

The development variant uses `appVersion` to avoid recalculating the native fingerprint for each Metro launch manifest. `MOBILE_VERSION_POLICY` can override either default. If you distribute a custom Release build with the development identity and publish OTA updates to it, set `MOBILE_VERSION_POLICY=fingerprint` for both its build and updates. Changing the runtime policy requires a native rebuild for OTA matching; an existing dev client can still load local Metro bundles.

For preview or production EAS environments, set `ECCODE_CLERK_PUBLISHABLE_KEY`,
`ECCODE_CLERK_JWT_TEMPLATE`, and `ECCODE_RELAY_URL`
as EAS environment variables. Expo config maps the canonical values into the mobile build.

Create a PR preview dev-client build manually:

```bash
vp run eas:ios:preview:dev
```

Create a cloud dev-client build:

```bash
vp run eas:ios:dev
```

Create a persistent preview build:

```bash
vp run eas:ios:preview
```
