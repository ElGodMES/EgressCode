import { type AntigravitySettings, UsageReadError } from "@egresscode/contracts";
import { expandHomePath } from "@egresscode/provider-core/server/pathExpansion";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import type {
  ProviderUsageInstance,
  ProviderUsageReader,
  ProviderUsageScan,
  UsageRecord,
} from "@egresscode/provider-core/server/usage";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_USAGE_DB_CACHE_FILE,
  type AntigravityScanStats,
  type AntigravityUsageDirectory,
  antigravityRateModel,
  type InFlightOutcome,
  makeAntigravityUsageCache,
  readAntigravityUsage,
} from "./antigravityUsageReader.ts";

export class AntigravityUsage extends Context.Service<
  AntigravityUsage,
  {
    readonly scan: (input: {
      readonly instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>;
      readonly windowStartMs: number;
    }) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError>;
  }
>()("ec/provider/Drivers/AntigravityUsage") {}

export interface AntigravityUsageLayerOptions {
  readonly onDecode?: (path: string) => void;
  readonly onStats?: (stats: AntigravityScanStats) => void;
}

interface FullScanResult {
  readonly files: ReadonlyArray<{
    readonly root: string;
    readonly path: string;
    readonly records: ReadonlyArray<UsageRecord>;
  }>;
  readonly errors: ReadonlyArray<string>;
  readonly existsByDir: ReadonlyMap<string, boolean>;
}

interface InFlightScanEntry {
  readonly sinceMs: number;
  readonly deferred: Deferred.Deferred<InFlightOutcome<FullScanResult, never>>;
}

const encodeTupleKey = (parts: ReadonlyArray<string>): string =>
  parts.map((part) => `${part.length}:${part}`).join(",");

const make = Effect.fn("AntigravityUsage.make")(function* (options?: AntigravityUsageLayerOptions) {
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const cache = makeAntigravityUsageCache({
    persistPath: path.join(host.paths.stateDir, ANTIGRAVITY_USAGE_DB_CACHE_FILE),
    ...(options?.onDecode !== undefined ? { onDecode: options.onDecode } : {}),
    ...(options?.onStats !== undefined ? { onStats: options.onStats } : {}),
  });
  const inFlightScans = new Map<string, InFlightScanEntry>();

  const dataRoots = Effect.fn("AntigravityUsage.dataRoots")(function* (
    environment: NodeJS.ProcessEnv,
  ) {
    const home = yield* HostProcess.HomeDirectory;
    const configured = environment["ANTIGRAVITY_DATA_DIR"]
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const defaults = [
      ...["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-backup"].map((name) =>
        path.join(home, ".gemini", name),
      ),
      path.join(home, ".config", "antigravity"),
    ];
    const canonical = new Map<string, boolean>();
    for (const root of configured?.length ? configured : defaults) {
      const resolved = path.resolve(expandHomePath(root, home));
      const real = yield* fileSystem.realPath(resolved).pipe(Effect.option);
      const target = Option.isSome(real) ? real.value : resolved;
      canonical.set(target, Option.isSome(real));
    }
    return [...canonical.entries()].map(([root, exists]) => ({ root, exists }));
  });

  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    windowStartMs,
  }) {
    const roots: Array<{
      readonly root: string;
      readonly exists: boolean;
      readonly instanceId: string;
    }> = [];
    for (const instance of instances) {
      for (const { root, exists } of yield* dataRoots(instance.environment)) {
        roots.push({ root, exists, instanceId: instance.instanceId });
      }
    }
    for (const { instanceId } of instances.filter((instance) => instance.configured)) {
      const directories = yield* resolveAntigravityInstanceDirectories(
        host.paths.stateDir,
        instanceId,
      ).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Antigravity profile directory could not be resolved.",
              cause,
            }),
        ),
      );
      const profileRoot = path.join(directories.profile, "antigravity-acp");
      const real = yield* fileSystem.realPath(profileRoot).pipe(Effect.option);
      roots.push({
        root: Option.isSome(real) ? real.value : profileRoot,
        exists: Option.isSome(real),
        instanceId,
      });
    }
    const ownersByDir = new Map<string, Set<string>>();
    const existsByDir = new Map<string, boolean>();
    for (const { root, exists, instanceId } of roots) {
      let canonicalDir = root;
      let dirExists = exists;
      if (exists) {
        const nested = path.join(root, "conversations");
        const nestedExists = yield* fileSystem
          .exists(nested)
          .pipe(Effect.catchCause(() => Effect.succeed(false)));
        if (nestedExists) {
          canonicalDir = yield* fileSystem
            .realPath(nested)
            .pipe(Effect.orElseSucceed(() => nested));
          dirExists = true;
        }
      }
      existsByDir.set(canonicalDir, (existsByDir.get(canonicalDir) ?? false) || dirExists);
      let owners = ownersByDir.get(canonicalDir);
      if (owners === undefined) {
        owners = new Set<string>();
        ownersByDir.set(canonicalDir, owners);
      }
      owners.add(instanceId);
    }
    const scopedDirs: ReadonlyArray<AntigravityUsageDirectory> = [...ownersByDir.entries()].map(
      ([directory, owners]) => ({
        directory,
        modelScope: encodeTupleKey([...owners].sort()),
      }),
    );
    const dirs = scopedDirs.map(({ directory }) => directory);
    const scanKey = encodeTupleKey(
      scopedDirs.flatMap(({ directory, modelScope }) => [directory, modelScope ?? ""]),
    );
    // Untraced: AntigravityUsage.scan and readAntigravityUsage already carry operation spans.
    const runScan = Effect.fnUntraced(function* (
      sinceMs: number,
    ): Effect.fn.Return<FullScanResult> {
      const result = yield* readAntigravityUsage(scopedDirs, sinceMs, cache).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      return { files: result.files, errors: result.errors, existsByDir };
    });
    // Coalesce with an active scan only when its window is at least as wide; wider scans still share per-DB decode coalescing.
    const full = yield* Effect.gen(function* () {
      while (true) {
        const existing = inFlightScans.get(scanKey);
        if (existing !== undefined && existing.sinceMs <= windowStartMs) {
          const outcome = yield* Deferred.await(existing.deferred);
          if (outcome._tag === "Success") return outcome.value;
          if (outcome._tag === "Failure") return yield* Effect.failCause(outcome.cause);
          continue;
        }
        if (existing !== undefined) {
          return yield* runScan(windowStartMs);
        }
        const deferred = yield* Deferred.make<InFlightOutcome<FullScanResult, never>>();
        const entry: InFlightScanEntry = { sinceMs: windowStartMs, deferred };
        inFlightScans.set(scanKey, entry);
        return yield* runScan(windowStartMs).pipe(
          Effect.onExit((exit) =>
            Effect.uninterruptible(
              Effect.gen(function* () {
                if (inFlightScans.get(scanKey) === entry) inFlightScans.delete(scanKey);
                if (Exit.isSuccess(exit)) {
                  yield* Deferred.succeed(deferred, { _tag: "Success", value: exit.value });
                } else if (Cause.hasInterruptsOnly(exit.cause)) {
                  yield* Deferred.succeed(deferred, { _tag: "Interrupted" });
                } else {
                  yield* Deferred.succeed(deferred, { _tag: "Failure", cause: exit.cause });
                }
              }),
            ),
          ),
        );
      }
    });
    const scanned: ProviderUsageScan[] = [];
    for (const dir of dirs) {
      const exists = full.existsByDir.get(dir) ?? false;
      const failed = full.errors.some(
        (error) => error === dir || error.startsWith(`${dir}${path.sep}`),
      );
      scanned.push({
        dir,
        files:
          !exists && !failed
            ? null
            : full.files
                .filter((file) => file.root === dir)
                .map((file) => ({
                  ...file,
                  records: file.records.filter((record) => record.timestampMs >= windowStartMs),
                })),
        status: failed ? "partial" : "ok",
        ...(failed ? { message: "Some Antigravity history could not be read." } : {}),
      });
    }
    return scanned;
  });

  return AntigravityUsage.of({ scan });
});

export const makeLayer = (options?: AntigravityUsageLayerOptions) =>
  Layer.effect(AntigravityUsage, make(options));

export const layer = makeLayer();

export const antigravityUsageReader: ProviderUsageReader<AntigravitySettings, AntigravityUsage> = {
  kind: "scan",
  provider: "antigravity",
  rateModel: antigravityRateModel,
  scan: ({ instances, windowStartMs }) =>
    AntigravityUsage.pipe(Effect.flatMap((usage) => usage.scan({ instances, windowStartMs }))),
};
