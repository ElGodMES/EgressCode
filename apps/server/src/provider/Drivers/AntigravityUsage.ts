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
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_USAGE_DB_CACHE_FILE,
  type AntigravityUsageDirectory,
  antigravityRateModel,
  coalesceInFlight,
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
  });
  const inFlightScans = new Map<
    string,
    Deferred.Deferred<InFlightOutcome<FullScanResult, never>>
  >();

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
    const canonical = new Set<string>();
    for (const root of configured?.length ? configured : defaults) {
      const resolved = path.resolve(expandHomePath(root, home));
      canonical.add(
        yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)),
      );
    }
    return [...canonical];
  });

  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    windowStartMs,
  }) {
    const roots: Array<{ readonly root: string; readonly instanceId: string }> = [];
    for (const instance of instances) {
      for (const root of yield* dataRoots(instance.environment)) {
        roots.push({ root, instanceId: instance.instanceId });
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
      roots.push({ root: path.join(directories.profile, "antigravity-acp"), instanceId });
    }
    const ownersByDir = new Map<string, Set<string>>();
    for (const { root, instanceId } of roots) {
      const resolvedRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      const nested = path.join(resolvedRoot, "conversations");
      const dir = (yield* fileSystem
        .exists(nested)
        .pipe(Effect.catchCause(() => Effect.succeed(false))))
        ? nested
        : resolvedRoot;
      const canonicalDir = yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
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
    const full = yield* coalesceInFlight(inFlightScans, scanKey, () =>
      Effect.gen(function* () {
        const result = yield* readAntigravityUsage(
          scopedDirs,
          Number.NEGATIVE_INFINITY,
          cache,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        const existsByDir = new Map<string, boolean>();
        for (const dir of dirs) {
          existsByDir.set(
            dir,
            yield* fileSystem.exists(dir).pipe(Effect.catchCause(() => Effect.succeed(false))),
          );
        }
        return { files: result.files, errors: result.errors, existsByDir };
      }),
    );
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
