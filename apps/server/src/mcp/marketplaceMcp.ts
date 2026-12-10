import {
  type McpServerDiscoveryItem,
  type McpServersDiscoveryResult,
  type ServerSettings,
  type SettingsSecretValue,
} from "@egresscode/contracts";
import * as MarketplaceMcp from "@egresscode/provider-core/server/MarketplaceMcp";
import * as SecretResolver from "@egresscode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  MCP_MARKETPLACE_SERVERS,
  marketplaceStdioServers,
  normalizeEnabledMcpMarketplaceIds,
  scopeEnabledMcpMarketplaceIds,
  type McpMarketplaceResolvedCredentials,
  type McpMarketplaceScopeInput,
} from "@egresscode/shared/mcpMarketplace";
import { mergePathEntries, resolveCommandPath, setWindowsPath } from "@egresscode/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as ServerSettingsModule from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { readThreadMarketplaceScope } from "./marketplaceMcpScope.ts";

export const NPX_INSTALL_HINT =
  "Install Node.js (which includes npx) and ensure npx is on the server PATH.";

const UNRESOLVED_SECRET_DETAIL = "Saved secret reference could not be resolved.";

const POSTGRES_DBHUB_CONFIG = [
  "[[sources]]",
  'id = "default"',
  'dsn = "${DSN}"',
  "",
  "[[tools]]",
  'name = "execute_sql"',
  'source = "default"',
  "readonly = true",
  "",
  "[[tools]]",
  'name = "search_objects"',
  'source = "default"',
  "",
].join("\n");

interface ResolvedCredential {
  readonly value: string | undefined;
  readonly source: McpServerDiscoveryItem["credentialSource"];
  readonly envVarName?: string;
  readonly detail?: string;
}

export class McpServersDiscovery extends Context.Service<
  McpServersDiscovery,
  {
    readonly discover: Effect.Effect<McpServersDiscoveryResult>;
  }
>()("ec/mcp/marketplaceMcp/McpServersDiscovery") {}

function readEnvMatch(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
  platform: NodeJS.Platform,
): { readonly name: string; readonly value: string } | undefined {
  for (const name of names) {
    const direct = env[name]?.trim();
    if (direct) return { name, value: direct };
    if (platform !== "win32") continue;
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() !== lower) continue;
      const trimmed = value?.trim();
      if (trimmed) return { name, value: trimmed };
    }
  }
  return undefined;
}

function augmentPathEnv(
  baseEnv: NodeJS.ProcessEnv,
  entries: readonly string[],
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv | undefined {
  if (entries.length === 0) {
    return undefined;
  }

  const existingPath = readEnvMatch(baseEnv, ["PATH"], platform)?.value;
  const delimiter = platform === "win32" ? ";" : ":";
  const mergedPath = mergePathEntries(existingPath, entries.join(delimiter), platform);
  if (mergedPath === undefined || mergedPath === existingPath) {
    return undefined;
  }

  const next = { ...baseEnv };
  if (platform === "win32") {
    setWindowsPath(next, mergedPath);
  } else {
    next.PATH = mergedPath;
  }
  return next;
}

const resolveMarketplaceEnv = Effect.fn("MarketplaceMcp.resolveMarketplaceEnv")(function* (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Effect.fn.Return<
  {
    readonly env: NodeJS.ProcessEnv;
    readonly npxAvailable: boolean;
    readonly uvxAvailable: boolean;
    readonly uvxCommand: string | undefined;
  },
  never,
  FileSystem.FileSystem | Path.Path
> {
  let effectiveEnv = env;
  let npxPath = yield* resolveCommandPath("npx", { env });
  let uvxPath = yield* resolveCommandPath("uvx", { env });
  const path = yield* Path.Path;
  const workingDirectory = yield* HostProcess.WorkingDirectory;

  if (npxPath === null) {
    const npxExtraEntries: string[] = [];
    const execPath = yield* HostProcess.ExecutablePath;
    const execDir = execPath.trim().length > 0 ? path.dirname(execPath) : "";
    if (execDir.length > 0) {
      npxExtraEntries.push(execDir);
    }
    if (platform === "win32") {
      const programFiles = readEnvMatch(env, ["ProgramFiles", "PROGRAMFILES"], platform)?.value;
      if (programFiles !== undefined) {
        npxExtraEntries.push(path.join(programFiles, "nodejs"));
      }
      const appData = readEnvMatch(env, ["APPDATA"], platform)?.value;
      if (appData !== undefined) {
        npxExtraEntries.push(path.join(appData, "npm"));
      }
    }

    const npxEnv = augmentPathEnv(env, npxExtraEntries, platform);
    if (npxEnv !== undefined) {
      const augmentedNpxPath = yield* resolveCommandPath("npx", { env: npxEnv });
      if (augmentedNpxPath !== null) {
        effectiveEnv = npxEnv;
        npxPath = augmentedNpxPath;
      }
    }
  }

  if (uvxPath === null) {
    const uvxExtraEntries: string[] = [];
    if (platform === "win32") {
      const userProfile = readEnvMatch(env, ["USERPROFILE"], platform)?.value;
      if (userProfile !== undefined) {
        uvxExtraEntries.push(path.join(userProfile, ".local", "bin"));
        uvxExtraEntries.push(path.join(userProfile, ".cargo", "bin"));
      }
      const localAppData = readEnvMatch(env, ["LOCALAPPDATA"], platform)?.value;
      if (localAppData !== undefined) {
        uvxExtraEntries.push(path.join(localAppData, "Microsoft", "WinGet", "Links"));
      }
    } else {
      const home = readEnvMatch(env, ["HOME"], platform)?.value;
      if (home !== undefined) {
        uvxExtraEntries.push(path.join(home, ".local", "bin"));
        uvxExtraEntries.push(path.join(home, ".cargo", "bin"));
      }
      if (platform === "darwin") {
        uvxExtraEntries.push("/opt/homebrew/bin");
      }
    }

    const uvxEnv = augmentPathEnv(env, uvxExtraEntries, platform);
    if (uvxEnv !== undefined) {
      uvxPath = yield* resolveCommandPath("uvx", { env: uvxEnv });
    }
  }

  return {
    env: effectiveEnv,
    npxAvailable: npxPath !== null,
    uvxAvailable: uvxPath !== null,
    uvxCommand: uvxPath !== null ? path.resolve(workingDirectory, uvxPath) : undefined,
  };
});

const resolveSavedSecretValue = Effect.fn("MarketplaceMcp.resolveSavedSecretValue")(function* (
  value: SettingsSecretValue | undefined,
  capturedResolver: Option.Option<SecretResolver.SecretResolver["Service"]>,
): Effect.fn.Return<
  | { readonly status: "absent" }
  | { readonly status: "resolved"; readonly value: string }
  | { readonly status: "unresolved" }
> {
  if (value === undefined) return { status: "absent" };
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed === SECRET_REDACTED) return { status: "absent" };
    return { status: "resolved", value: trimmed };
  }
  const currentResolver = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const resolver = Option.orElse(capturedResolver, () => currentResolver);
  if (Option.isNone(resolver)) return { status: "unresolved" };
  const resolved = yield* resolver.value
    .read([value])
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string | undefined> => [undefined]));
  const trimmed = resolved[0]?.trim();
  if (!trimmed) return { status: "unresolved" };
  return { status: "resolved", value: trimmed };
});

const resolvePostgresCredential = Effect.fn("MarketplaceMcp.resolvePostgresCredential")(
  function* (input: {
    readonly settings: ServerSettings | null;
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly capturedResolver: Option.Option<SecretResolver.SecretResolver["Service"]>;
  }): Effect.fn.Return<ResolvedCredential> {
    const fromSettings = yield* resolveSavedSecretValue(
      input.settings?.mcpMarketplaceCredentials?.postgresDatabaseUrl,
      input.capturedResolver,
    );
    if (fromSettings.status === "resolved") {
      return { value: fromSettings.value, source: "settings" };
    }
    if (fromSettings.status === "unresolved") {
      return { value: undefined, source: "none", detail: UNRESOLVED_SECRET_DETAIL };
    }

    const fromEnv = readEnvMatch(input.env, ["DATABASE_URL"], input.platform);
    if (fromEnv !== undefined) {
      return { value: fromEnv.value, source: "environment", envVarName: fromEnv.name };
    }

    return { value: undefined, source: "none" };
  },
);

const makeMarketplaceMcp = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsModule.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const capturedResolver = yield* Effect.serviceOption(SecretResolver.SecretResolver);

  const provideFsPath = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const scope = yield* Scope.Scope;
  // Provider sessions can outlive the call that resolves their launch arguments.
  const postgresConfigPath = yield* Effect.cached(
    Effect.gen(function* () {
      const configPath = yield* fileSystem.makeTempFileScoped({ prefix: "ec-dbhub-" });
      const absolutePath = path.resolve(configPath);
      yield* fileSystem.writeFileString(absolutePath, POSTGRES_DBHUB_CONFIG);
      return absolutePath;
    }).pipe(
      Scope.provide(scope),
      Effect.catch(() =>
        Effect.logWarning("Postgres MCP disabled: could not create read-only DBHub config.").pipe(
          Effect.as(undefined),
        ),
      ),
    ),
  );

  return MarketplaceMcp.MarketplaceMcp.of({
    servers: Effect.fn("MarketplaceMcp.MarketplaceMcp.servers")(function* (input) {
      const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings === null) return [];
      const enabledIds = normalizeEnabledMcpMarketplaceIds(settings.enabledMcpMarketplaceIds);
      if (enabledIds.length === 0) return [];

      const recorded =
        input.threadId == null ? undefined : readThreadMarketplaceScope(input.threadId);
      const role = input.role ?? recorded?.role;
      const subagent = input.subagent ?? recorded?.subagent;
      const allowedMarketplaceIds = input.allowedMarketplaceIds ?? recorded?.allowedMarketplaceIds;
      const mergedScope: McpMarketplaceScopeInput = {
        ...(role !== undefined ? { role } : {}),
        ...(subagent !== undefined ? { subagent } : {}),
        ...(allowedMarketplaceIds !== undefined ? { allowedMarketplaceIds } : {}),
        ...(input.browserToolsAvailable !== undefined
          ? { browserToolsAvailable: input.browserToolsAvailable }
          : {}),
        ...(input.deviceToolsAvailable !== undefined
          ? { deviceToolsAvailable: input.deviceToolsAvailable }
          : {}),
      };
      const scopedIds = scopeEnabledMcpMarketplaceIds(enabledIds, mergedScope);
      if (scopedIds.length === 0) return [];

      const platform = yield* HostProcess.Platform;
      const {
        env: effectiveEnv,
        npxAvailable,
        uvxAvailable,
        uvxCommand,
      } = yield* provideFsPath(resolveMarketplaceEnv(input.env, platform));

      const needsPostgres = scopedIds.includes("postgres");
      const postgres = needsPostgres
        ? yield* resolvePostgresCredential({
            settings,
            env: effectiveEnv,
            platform,
            capturedResolver,
          })
        : undefined;

      const credentials: McpMarketplaceResolvedCredentials =
        postgres?.value !== undefined ? { postgresDatabaseUrl: postgres.value } : {};
      const resolvedEnabledIds = scopedIds.filter((id) => {
        if (id === "postgres") return postgres?.value !== undefined;
        return true;
      });

      return marketplaceStdioServers({
        enabledIds: resolvedEnabledIds,
        cwd: input.cwd,
        env: effectiveEnv,
        platform,
        npxAvailable,
        uvxAvailable,
        uvxCommand,
        credentials,
        postgresConfigPath:
          npxAvailable && postgres?.value !== undefined ? yield* postgresConfigPath : undefined,
        ...mergedScope,
      });
    }),
  });
});

const makeMcpServersDiscovery = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsModule.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const capturedResolver = yield* Effect.serviceOption(SecretResolver.SecretResolver);

  const provideFsPath = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  return McpServersDiscovery.of({
    discover: Effect.gen(function* () {
      const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
      const platform = yield* HostProcess.Platform;
      const env = yield* HostProcess.Environment;
      const {
        env: effectiveEnv,
        npxAvailable,
        uvxAvailable,
      } = yield* provideFsPath(resolveMarketplaceEnv(env, platform));

      const postgres = yield* resolvePostgresCredential({
        settings,
        env: effectiveEnv,
        platform,
        capturedResolver,
      });

      const servers: McpServerDiscoveryItem[] = MCP_MARKETPLACE_SERVERS.map((server) => {
        if (server.id === "postgres") {
          const detail = !npxAvailable
            ? undefined
            : postgres.source === "environment"
              ? postgres.envVarName
              : postgres.detail;
          return {
            id: server.id,
            runtimeAvailable: npxAvailable,
            configStatus: !npxAvailable
              ? "unavailable"
              : postgres.value !== undefined
                ? "ready"
                : "not_configured",
            credentialSource: postgres.source,
            ...(detail !== undefined ? { detail } : {}),
          };
        }
        if (server.runtime === "uvx") {
          return {
            id: server.id,
            runtimeAvailable: uvxAvailable,
            configStatus: uvxAvailable ? "ready" : "unavailable",
            credentialSource: "none",
          };
        }
        const runtimeAvailable = server.runtime === "embedded" || npxAvailable;
        return {
          id: server.id,
          runtimeAvailable,
          configStatus: runtimeAvailable ? "ready" : "unavailable",
          credentialSource: "none",
        };
      });

      return {
        npxAvailable,
        installHint: NPX_INSTALL_HINT,
        servers,
      } satisfies McpServersDiscoveryResult;
    }),
  });
});

export const discoveryLayer = Layer.effect(McpServersDiscovery, makeMcpServersDiscovery);

export const layer = Layer.merge(
  Layer.effect(MarketplaceMcp.MarketplaceMcp, makeMarketplaceMcp),
  discoveryLayer,
);
