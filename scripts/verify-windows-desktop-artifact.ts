#!/usr/bin/env node

// Validates the extracted installer on a Windows host of the target architecture.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { Command, Flag } from "effect/cli";

import { validateWindowsPackagedPayload } from "./build-desktop-artifact.ts";

const verifyWindowsDesktopArtifactCli = Command.make("verify-windows-desktop-artifact", {
  appDir: Flag.String("app-dir").pipe(
    Flag.withDescription("The app directory extracted from the Windows installer."),
  ),
  arch: Flag.Literals("arch", ["arm64", "x64"] as const),
  buildVersion: Flag.String("build-version").pipe(
    Flag.withDescription("The artifact's build version."),
  ),
  expectWslRuntime: Flag.Boolean("expect-wsl-runtime").pipe(Flag.withDefault(false)),
  verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Verify the Windows installer payload and native runtime."),
  Command.withHandler(({ appDir, arch, buildVersion, expectWslRuntime, verbose }) =>
    Effect.gen(function* () {
      yield* validateWindowsPackagedPayload({
        packagedAppDir: appDir,
        appExecutableName: "EgressCode.exe",
        targetArch: arch,
        appVersion: buildVersion,
        expectWslRuntime,
        requireNativeProbe: true,
        verbose,
      });
      yield* Effect.log(`[verify-windows-desktop-artifact] ${buildVersion} ${appDir} passed.`);
    }),
  ),
);

// No import.meta.main guard: CI bundles this file into one module together with
// build-desktop-artifact.ts, whose own guard is defined false in that bundle.
Command.run(verifyWindowsDesktopArtifactCli, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
  NodeRuntime.runMain,
);
