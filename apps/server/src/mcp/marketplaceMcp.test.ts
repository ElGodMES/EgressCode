import * as NodeServices from "@effect/platform-node/NodeServices";
import { SecretProviderId, ThreadId, type ServerSettings } from "@egresscode/contracts";
import * as MarketplaceMcp from "@egresscode/provider-core/server/MarketplaceMcp";
import * as SecretResolver from "@egresscode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  claudeMarketplaceMcpServers,
  codexMarketplaceConfig,
  openCodeMarketplaceMcpServers,
} from "@egresscode/shared/mcpMarketplace";
import { CommandResolutionCache, resolveCommandPath } from "@egresscode/shared/shell";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerSettingsModule from "../serverSettings.ts";
import * as ServerMarketplaceMcp from "./marketplaceMcp.ts";
import {
  clearThreadMarketplaceScope,
  recordThreadMarketplaceScope,
} from "./marketplaceMcpScope.ts";

function makeSecretResolver(values: Readonly<Record<string, string>>) {
  return Layer.succeed(SecretResolver.SecretResolver, {
    label: (provider) => Effect.succeed(provider),
    read: (references) =>
      Effect.succeed(references.map((reference) => values[reference.reference])),
    invalidate: () => Effect.void,
  });
}

const withHarness = Effect.fn("marketplaceMcp.test.withHarness")(function* <A, E, R>(
  input: {
    readonly settings?: Partial<ServerSettings>;
    readonly platform?: NodeJS.Platform;
    readonly extraEnv?: NodeJS.ProcessEnv;
    readonly binFiles?: ReadonlyArray<string>;
    readonly workingDirectory?: string;
    readonly fileSystemOverride?: FileSystem.FileSystem;
    readonly secretValues?: Readonly<Record<string, string>>;
    readonly failConfigCreation?: boolean;
  },
  body: (ctx: {
    readonly env: NodeJS.ProcessEnv;
    readonly binDir: string;
    readonly marketplace: MarketplaceMcp.MarketplaceMcp["Service"];
    readonly discovery: ServerMarketplaceMcp.McpServersDiscovery["Service"];
  }) => Effect.Effect<A, E, R>,
) {
  const platform = input.platform ?? "linux";
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-mcp-bin-" });
  for (const name of input.binFiles ?? []) {
    const filePath = path.join(binDir, name);
    yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
    yield* fileSystem.chmod(filePath, 0o755).pipe(Effect.ignore);
  }
  const env: NodeJS.ProcessEnv = {
    PATH: binDir,
    ...input.extraEnv,
  };
  const baseLayer = Layer.mergeAll(
    ServerSettingsModule.layerTest(input.settings),
    Layer.succeed(
      FileSystem.FileSystem,
      input.failConfigCreation === true
        ? {
            ...fileSystem,
            makeTempFileScoped: (options) =>
              fileSystem.makeTempFileScoped({
                ...options,
                directory: path.join(binDir, "missing"),
              }),
          }
        : (input.fileSystemOverride ?? fileSystem),
    ),
    Layer.succeed(Path.Path, path),
    makeSecretResolver(input.secretValues ?? {}),
  );
  const serviceLayer = ServerMarketplaceMcp.layer.pipe(Layer.provide(baseLayer));

  return yield* Effect.gen(function* () {
    const marketplace = yield* MarketplaceMcp.MarketplaceMcp;
    const discovery = yield* ServerMarketplaceMcp.McpServersDiscovery;
    return yield* body({ env, binDir, marketplace, discovery });
  }).pipe(
    Effect.provide(serviceLayer),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Environment, env),
    Effect.provideService(HostProcess.WorkingDirectory, input.workingDirectory ?? binDir),
    Effect.provideService(HostProcess.ExecutablePath, path.join(binDir, "node")),
    Effect.provideService(CommandResolutionCache, new Map()),
  );
});

it.layer(NodeServices.layer)("MarketplaceMcp and McpServersDiscovery", (it) => {
  it.effect("uses npx.cmd on win32 when npx.cmd is on PATH", () =>
    withHarness(
      {
        platform: "win32",
        extraEnv: { SystemRoot: "C:\\Windows" },
        binFiles: ["npx.cmd"],
        settings: {
          enabledMcpMarketplaceIds: ["deepwiki"],
        },
      },
      ({ env, marketplace, discovery }) =>
        Effect.gen(function* () {
          const servers = yield* marketplace.servers({
            cwd: "C:\\repo",
            env,
          });
          assert.deepEqual(
            servers.map((server) => ({
              id: server.id,
              command: server.command,
              args: server.args,
            })),
            [
              {
                id: "deepwiki",
                command: "npx.cmd",
                args: ["-y", "mcp-remote@0.17.2", "https://mcp.deepwiki.com/mcp"],
              },
            ],
          );

          const result = yield* discovery.discover;
          assert.isTrue(result.npxAvailable);
          assert.equal(result.servers.find((s) => s.id === "deepwiki")?.configStatus, "ready");
        }),
    ),
  );

  it.effect(
    "returns [] for npx-backed servers and reports them unavailable when npx is missing",
    () =>
      withHarness(
        {
          platform: "linux",
          binFiles: [],
          settings: {
            enabledMcpMarketplaceIds: ["deepwiki", "postgres"],
            mcpMarketplaceCredentials: {
              postgresDatabaseUrl: "postgres://ro:pw@localhost:5432/app",
            },
          },
        },
        ({ env, marketplace, discovery }) =>
          Effect.gen(function* () {
            const servers = yield* marketplace.servers({
              cwd: "/workspace",
              env,
            });
            assert.deepEqual(servers, []);

            const result = yield* discovery.discover;
            assert.isFalse(result.npxAvailable);
            assert.equal(result.installHint, ServerMarketplaceMcp.NPX_INSTALL_HINT);
            assert.deepEqual(
              result.servers.map((item) => ({
                id: item.id,
                runtimeAvailable: item.runtimeAvailable,
                configStatus: item.configStatus,
              })),
              [
                { id: "postgres", runtimeAvailable: false, configStatus: "unavailable" },
                { id: "deepwiki", runtimeAvailable: false, configStatus: "unavailable" },
                { id: "blender", runtimeAvailable: false, configStatus: "unavailable" },
              ],
            );
            const blender = result.servers.find((item) => item.id === "blender");
            assert.isDefined(blender);
            assert.isFalse("detail" in blender!);
            assert.notInclude(JSON.stringify(result), "postgres://ro:pw@localhost:5432/app");
          }),
      ),
  );

  it.effect("resolves blender when uvx is available even if npx is missing", () =>
    withHarness(
      {
        platform: "linux",
        binFiles: ["uvx"],
        settings: {
          enabledMcpMarketplaceIds: ["deepwiki", "blender"],
        },
      },
      ({ env, binDir, marketplace, discovery }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const servers = yield* marketplace.servers({ cwd: "/workspace", env });
          assert.deepEqual(servers, [
            {
              id: "blender",
              command: path.join(binDir, "uvx"),
              args: ["mcp-for-blender"],
              runtime: "uvx",
            },
          ]);

          const result = yield* discovery.discover;
          assert.isFalse(result.npxAvailable);
          const blender = result.servers.find((item) => item.id === "blender");
          assert.deepEqual(blender, {
            id: "blender",
            runtimeAvailable: true,
            configStatus: "ready",
            credentialSource: "none",
          });
        }),
    ),
  );

  it.effect("resolves Blender's provider command when uvx is only in the Windows user bin", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const userProfile = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-profile-" });
      const userBin = path.join(userProfile, ".local", "bin");
      const expectedUvxExePath = path.join(userBin, "uvx.exe");
      yield* fs.makeDirectory(userBin, { recursive: true });
      yield* fs.writeFileString(expectedUvxExePath, "");

      yield* withHarness(
        {
          platform: "win32",
          extraEnv: { USERPROFILE: userProfile, SystemRoot: "C:\\Windows" },
          settings: { enabledMcpMarketplaceIds: ["blender"] },
        },
        ({ env, binDir, marketplace, discovery }) =>
          Effect.gen(function* () {
            const result = yield* discovery.discover;
            assert.deepEqual(
              result.servers.find((item) => item.id === "blender"),
              {
                id: "blender",
                runtimeAvailable: true,
                configStatus: "ready",
                credentialSource: "none",
              },
            );

            const servers = yield* marketplace.servers({ cwd: "C:\\repo", env });
            const command = claudeMarketplaceMcpServers(servers, { platform: "win32" }).blender!
              .command;
            const resolvedCommand = yield* resolveCommandPath(command, {
              env: { PATH: binDir, SystemRoot: "C:\\Windows" },
            });
            assert.equal(resolvedCommand?.toLowerCase(), expectedUvxExePath.toLowerCase());
            assert.equal(command.toLowerCase(), expectedUvxExePath.toLowerCase());
            assert.equal(servers.find((server) => server.id === "blender")?.command, command);
            assert.equal(
              codexMarketplaceConfig(servers, { platform: "win32" })["mcp_servers.blender"]
                ?.command,
              command,
            );
            assert.deepEqual(
              openCodeMarketplaceMcpServers(servers, { platform: "win32" })[0]?.config.command,
              [command, "mcp-for-blender"],
            );
          }),
      );
    }),
  );

  it.effect("resolves uvx on a relative Windows PATH for providers in another cwd", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverCwd = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-server-" });
      const projectCwd = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-project-" });
      const toolsDir = path.join(serverCwd, "local-tools");
      const expectedCommand = path.join(toolsDir, "uvx.exe");
      yield* fs.makeDirectory(toolsDir);
      yield* fs.writeFileString(expectedCommand, "");

      const fileSystemAt = (cwd: string): FileSystem.FileSystem => ({
        ...fs,
        // PATHEXT probing uses ".EXE", even when running this fixture on a case-sensitive host.
        stat: (candidate) => fs.stat(path.resolve(cwd, candidate).replace(/\.EXE$/, ".exe")),
      });

      yield* withHarness(
        {
          platform: "win32",
          workingDirectory: serverCwd,
          fileSystemOverride: fileSystemAt(serverCwd),
          extraEnv: { PATH: "local-tools", SystemRoot: "C:\\Windows" },
          settings: { enabledMcpMarketplaceIds: ["blender"] },
        },
        ({ env, marketplace, discovery }) =>
          Effect.gen(function* () {
            const result = yield* discovery.discover;
            const blender = result.servers.find((item) => item.id === "blender");
            assert.isTrue(blender?.runtimeAvailable);
            assert.equal(blender?.configStatus, "ready");

            const servers = yield* marketplace.servers({ cwd: projectCwd, env });
            const command = claudeMarketplaceMcpServers(servers, { platform: "win32" }).blender!
              .command;
            assert.isTrue(path.isAbsolute(command), command);
            assert.equal(command.replace(/\.EXE$/, ".exe"), expectedCommand);
            assert.equal(
              codexMarketplaceConfig(servers, { platform: "win32" })["mcp_servers.blender"]
                ?.command,
              command,
            );
            assert.deepEqual(
              openCodeMarketplaceMcpServers(servers, { platform: "win32" })[0]?.config.command,
              [command, "mcp-for-blender"],
            );

            const projectCommand = yield* resolveCommandPath(command, {
              env: { PATH: "", SystemRoot: "C:\\Windows" },
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystemAt(projectCwd)),
              Effect.provideService(HostProcess.WorkingDirectory, projectCwd),
            );
            assert.equal(projectCommand, command);
          }),
      );
    }),
  );

  it.effect("ignores retired marketplace IDs while resolving active servers", () =>
    withHarness(
      {
        binFiles: ["npx"],
        settings: {
          enabledMcpMarketplaceIds: [
            "filesystem",
            "memory",
            "ponytail",
            "playwright",
            "superpowers",
            "deepwiki",
          ],
        },
      },
      ({ env, marketplace, discovery }) =>
        Effect.gen(function* () {
          const servers = yield* marketplace.servers({ cwd: "/workspace", env });
          assert.deepEqual(
            servers.map(({ id }) => id),
            ["deepwiki"],
          );
          const result = yield* discovery.discover;
          assert.deepEqual(
            result.servers.map(({ id }) => id),
            ["postgres", "deepwiki", "blender"],
          );
        }),
    ),
  );

  it.effect(
    "does not fall back silently when an explicit saved SecretReference fails to resolve",
    () => {
      const providerId = SecretProviderId.make("vault");
      return withHarness(
        {
          platform: "linux",
          extraEnv: { DATABASE_URL: "postgres://env:pw@localhost/fallback" },
          binFiles: ["npx"],
          secretValues: {},
          settings: {
            enabledMcpMarketplaceIds: ["postgres"],
            mcpMarketplaceCredentials: {
              postgresDatabaseUrl: {
                provider: providerId,
                reference: "op://Vault/Postgres/missing",
              },
            },
          },
        },
        ({ env, marketplace, discovery }) =>
          Effect.gen(function* () {
            const servers = yield* marketplace.servers({ cwd: "/repo", env });
            assert.deepEqual(servers, []);

            const result = yield* discovery.discover;
            const pgItem = result.servers.find((item) => item.id === "postgres");
            assert.equal(pgItem?.configStatus, "not_configured");
            assert.equal(pgItem?.credentialSource, "none");
            assert.isDefined(pgItem?.detail);
            assert.notInclude(JSON.stringify(result), "postgres://env:pw@localhost/fallback");
          }),
      );
    },
  );

  it.effect("omits Postgres when its read-only config cannot be created", () =>
    withHarness(
      {
        binFiles: ["npx"],
        failConfigCreation: true,
        extraEnv: { DATABASE_URL: "postgres://localhost/app" },
        settings: { enabledMcpMarketplaceIds: ["postgres", "deepwiki"] },
      },
      ({ env, marketplace }) =>
        Effect.gen(function* () {
          const servers = yield* marketplace.servers({ cwd: "/repo", env });
          assert.deepEqual(
            servers.map((server) => server.id),
            ["deepwiki"],
          );
        }),
    ),
  );

  it.effect("resolves Postgres credentials in precedence order and passes DSN via env only", () =>
    Effect.gen(function* () {
      // 1. Settings URL outranks DATABASE_URL env var.
      yield* withHarness(
        {
          platform: "linux",
          extraEnv: { DATABASE_URL: "postgres://env:pw@localhost/envdb" },
          binFiles: ["npx"],
          settings: {
            enabledMcpMarketplaceIds: ["postgres"],
            mcpMarketplaceCredentials: {
              postgresDatabaseUrl: "postgres://settings:pw@localhost/settingsdb",
            },
          },
        },
        ({ env, marketplace, discovery }) =>
          Effect.gen(function* () {
            const servers = yield* marketplace.servers({ cwd: "/repo", env });
            assert.equal(servers.length, 1);
            assert.equal(servers[0]?.id, "postgres");
            const args = servers[0]?.args;
            const configPath = args?.[5];
            assert.deepEqual(args?.slice(0, 5), [
              "-y",
              "@bytebase/dbhub@2.1.0",
              "--transport",
              "stdio",
              "--config",
            ]);
            assert.isDefined(configPath);
            const path = yield* Path.Path;
            const fs = yield* FileSystem.FileSystem;
            assert.isTrue(path.isAbsolute(configPath));
            const config = yield* fs.readFileString(configPath);
            assert.include(config, 'dsn = "${DSN}"');
            assert.include(config, "readonly = true");
            assert.include(config, 'name = "search_objects"');
            assert.notInclude(config, "postgres://");
            assert.equal(servers[0]?.env?.DSN, "postgres://settings:pw@localhost/settingsdb");
            assert.equal(
              servers[0]?.env?.DATABASE_URL,
              "postgres://settings:pw@localhost/settingsdb",
            );

            const result = yield* discovery.discover;
            assert.deepEqual(
              result.servers.find((item) => item.id === "postgres"),
              {
                id: "postgres",
                runtimeAvailable: true,
                configStatus: "ready",
                credentialSource: "settings",
              },
            );
            assert.notInclude(
              JSON.stringify(result),
              "postgres://settings:pw@localhost/settingsdb",
            );
          }),
      );

      // 2. DATABASE_URL environment fallback.
      yield* withHarness(
        {
          platform: "linux",
          extraEnv: { DATABASE_URL: "postgres://env:pw@localhost/envdb" },
          binFiles: ["npx"],
          settings: { enabledMcpMarketplaceIds: ["postgres"] },
        },
        ({ env, marketplace, discovery }) =>
          Effect.gen(function* () {
            const servers = yield* marketplace.servers({ cwd: "/repo", env });
            assert.equal(servers[0]?.env?.DSN, "postgres://env:pw@localhost/envdb");
            const result = yield* discovery.discover;
            assert.deepEqual(
              result.servers.find((item) => item.id === "postgres"),
              {
                id: "postgres",
                runtimeAvailable: true,
                configStatus: "ready",
                credentialSource: "environment",
                detail: "DATABASE_URL",
              },
            );
            assert.notInclude(JSON.stringify(result), "postgres://env:pw@localhost/envdb");
          }),
      );

      // 3. Unconfigured Postgres is skipped.
      yield* withHarness(
        {
          platform: "linux",
          binFiles: ["npx"],
          settings: { enabledMcpMarketplaceIds: ["postgres"] },
        },
        ({ env, marketplace, discovery }) =>
          Effect.gen(function* () {
            const servers = yield* marketplace.servers({ cwd: null, env });
            assert.deepEqual(servers, []);
            const result = yield* discovery.discover;
            assert.deepEqual(
              result.servers.find((item) => item.id === "postgres"),
              {
                id: "postgres",
                runtimeAvailable: true,
                configStatus: "not_configured",
                credentialSource: "none",
              },
            );
          }),
      );
    }),
  );

  it.effect(
    "ServerMarketplaceMcp.layer alone provides both MarketplaceMcp and McpServersDiscovery",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ec-mcp-layer-bin-" });
        const npxFile = path.join(binDir, hostPlatform === "win32" ? "npx.cmd" : "npx");
        yield* fileSystem.writeFileString(
          npxFile,
          hostPlatform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n",
        );
        yield* fileSystem.chmod(npxFile, 0o755).pipe(Effect.ignore);
        const env: NodeJS.ProcessEnv = { PATH: binDir };

        const baseLayer = Layer.mergeAll(
          ServerSettingsModule.layerTest({
            enabledMcpMarketplaceIds: ["deepwiki"],
          }),
          Layer.succeed(FileSystem.FileSystem, fileSystem),
          Layer.succeed(Path.Path, path),
          makeSecretResolver({}),
        );

        const serviceLayer = ServerMarketplaceMcp.layer.pipe(Layer.provide(baseLayer));

        return yield* Effect.gen(function* () {
          const marketplace = yield* MarketplaceMcp.MarketplaceMcp;
          const discoveryOption = yield* Effect.serviceOption(
            ServerMarketplaceMcp.McpServersDiscovery,
          );
          assert.isTrue(Option.isSome(discoveryOption));
          if (Option.isNone(discoveryOption)) return;

          const servers = yield* marketplace.servers({ cwd: "/repo", env });
          assert.deepEqual(
            servers.map((server) => server.id),
            ["deepwiki"],
          );

          const result = yield* discoveryOption.value.discover;
          assert.isTrue(result.npxAvailable);
          assert.deepEqual(
            result.servers.map((item) => item.id),
            ["postgres", "deepwiki", "blender"],
          );
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.Platform, hostPlatform),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(HostProcess.ExecutablePath, path.join(binDir, "node")),
          Effect.provideService(CommandResolutionCache, new Map()),
        );
      }),
  );

  it.effect(
    "augments PATH from HostProcess.ExecutablePath and Windows fallback dirs when npx is absent from PATH",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const emptyPathDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "ec-mcp-empty-path-",
        });
        const nodeBinDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "ec-mcp-node-bin-",
        });
        const npxFile = path.join(nodeBinDir, hostPlatform === "win32" ? "npx.cmd" : "npx");
        yield* fileSystem.writeFileString(
          npxFile,
          hostPlatform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n",
        );
        yield* fileSystem.chmod(npxFile, 0o755).pipe(Effect.ignore);

        const env: NodeJS.ProcessEnv = {
          PATH: emptyPathDir,
          DATABASE_URL: "postgres://ro:pw@localhost/app",
        };
        const baseLayer = Layer.mergeAll(
          ServerSettingsModule.layerTest({
            enabledMcpMarketplaceIds: ["deepwiki", "postgres"],
          }),
          Layer.succeed(FileSystem.FileSystem, fileSystem),
          Layer.succeed(Path.Path, path),
          makeSecretResolver({}),
        );
        const serviceLayer = ServerMarketplaceMcp.layer.pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const marketplace = yield* MarketplaceMcp.MarketplaceMcp;
          const discovery = yield* ServerMarketplaceMcp.McpServersDiscovery;

          const result = yield* discovery.discover;
          assert.isTrue(result.npxAvailable);

          const servers = yield* marketplace.servers({ cwd: "/repo", env });
          assert.deepEqual(
            servers.map((server) => server.id),
            ["deepwiki", "postgres"],
          );
          const postgres = servers.find((server) => server.id === "postgres");
          assert.include(postgres?.env?.PATH ?? "", nodeBinDir);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.Platform, hostPlatform),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(HostProcess.ExecutablePath, path.join(nodeBinDir, "node")),
          Effect.provideService(CommandResolutionCache, new Map()),
        );

        // Windows fallback via %ProgramFiles%\nodejs when PATH and execPath lack npx.cmd
        const programFilesDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "ec-mcp-programfiles-",
        });
        const nodejsDir = path.join(programFilesDir, "nodejs");
        yield* fileSystem.makeDirectory(nodejsDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(nodejsDir, "npx.cmd"), "@echo off\r\n");

        const winEnv: NodeJS.ProcessEnv = {
          Path: emptyPathDir,
          ProgramFiles: programFilesDir,
          DATABASE_URL: "postgres://ro:pw@localhost/app",
        };

        yield* Effect.gen(function* () {
          const marketplace = yield* MarketplaceMcp.MarketplaceMcp;
          const discovery = yield* ServerMarketplaceMcp.McpServersDiscovery;

          const result = yield* discovery.discover;
          assert.isTrue(result.npxAvailable);

          const servers = yield* marketplace.servers({ cwd: "C:\\repo", env: winEnv });
          assert.deepEqual(
            servers.map((server) => server.id),
            ["deepwiki", "postgres"],
          );
          const postgres = servers.find((server) => server.id === "postgres");
          assert.include(postgres?.env?.PATH ?? "", nodejsDir);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Environment, winEnv),
          Effect.provideService(HostProcess.ExecutablePath, path.join(emptyPathDir, "node.exe")),
          Effect.provideService(CommandResolutionCache, new Map()),
        );

        const userProfileDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "ec-mcp-user-profile-",
        });
        const uvxBinDir = path.join(userProfileDir, ".local", "bin");
        yield* fileSystem.makeDirectory(uvxBinDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(uvxBinDir, "npx.cmd"), "@echo off\r\n");

        const deepWikiEnv: NodeJS.ProcessEnv = {
          Path: emptyPathDir,
          USERPROFILE: userProfileDir,
          SystemRoot: "C:\\Windows",
        };
        const deepWikiLayer = ServerMarketplaceMcp.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettingsModule.layerTest({ enabledMcpMarketplaceIds: ["deepwiki"] }),
              Layer.succeed(FileSystem.FileSystem, fileSystem),
              Layer.succeed(Path.Path, path),
              makeSecretResolver({}),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const marketplace = yield* MarketplaceMcp.MarketplaceMcp;
          const discovery = yield* ServerMarketplaceMcp.McpServersDiscovery;

          const result = yield* discovery.discover;
          assert.isFalse(result.npxAvailable);
          assert.deepEqual(
            result.servers.find((server) => server.id === "deepwiki"),
            {
              id: "deepwiki",
              runtimeAvailable: false,
              configStatus: "unavailable",
              credentialSource: "none",
            },
          );
          assert.deepEqual(yield* marketplace.servers({ cwd: "C:\\repo", env: deepWikiEnv }), []);
        }).pipe(
          Effect.provide(deepWikiLayer),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Environment, deepWikiEnv),
          Effect.provideService(HostProcess.ExecutablePath, path.join(emptyPathDir, "node.exe")),
          Effect.provideService(CommandResolutionCache, new Map()),
        );
      }),
  );

  it.effect(
    "scopes marketplace servers by role, subagent, allowedMarketplaceIds, and recorded thread scope without reading postgres secrets when excluded",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const binDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "ec-mcp-scope-bin-",
        });
        yield* fileSystem.writeFileString(path.join(binDir, "npx"), "#!/bin/sh\n");
        yield* fileSystem.chmod(path.join(binDir, "npx"), 0o755).pipe(Effect.ignore);
        yield* fileSystem.writeFileString(path.join(binDir, "npx.cmd"), "@echo off\r\n");

        const allEnabled = ["postgres", "deepwiki"] as const;
        const postgresRef = {
          kind: "secret-ref" as const,
          provider: SecretProviderId.make("op-1"),
          reference: "op://vault/postgres/dsn",
        };
        let secretReadCount = 0;
        const countingResolver = Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => {
            secretReadCount += 1;
            return Effect.succeed(
              references.map((reference) =>
                reference.reference === postgresRef.reference
                  ? "postgres://ro:pw@localhost/app"
                  : undefined,
              ),
            );
          },
          invalidate: () => Effect.void,
        });

        const baseLayer = Layer.mergeAll(
          ServerSettingsModule.layerTest({
            enabledMcpMarketplaceIds: allEnabled,
            mcpMarketplaceCredentials: {
              postgresDatabaseUrl: postgresRef,
            },
          }),
          Layer.succeed(FileSystem.FileSystem, fileSystem),
          Layer.succeed(Path.Path, path),
          countingResolver,
        );
        const serviceLayer = ServerMarketplaceMcp.layer.pipe(Layer.provide(baseLayer));
        const env: NodeJS.ProcessEnv = { PATH: binDir, Path: binDir };
        const hostPlatform: NodeJS.Platform = "linux";
        const threadId = ThreadId.make("thread:scope-recorded");

        yield* Effect.gen(function* () {
          const marketplace = yield* MarketplaceMcp.MarketplaceMcp;

          for (const role of ["coder", "debugger", "reviewer"] as const) {
            const servers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              subagent: true,
              role,
            });
            assert.deepEqual(
              servers.map((server) => server.id),
              [],
            );
          }
          assert.equal(secretReadCount, 0);

          recordThreadMarketplaceScope(threadId, { subagent: true, role: "coder" });
          yield* Effect.gen(function* () {
            const recordedServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              threadId,
            });
            assert.deepEqual(
              recordedServers.map((server) => server.id),
              [],
            );
            assert.equal(secretReadCount, 0);
          }).pipe(Effect.ensuring(Effect.sync(() => clearThreadMarketplaceScope(threadId))));

          const emptyAllowedServers = yield* marketplace.servers({
            cwd: "/repo",
            env,
            subagent: true,
            role: "coder",
            allowedMarketplaceIds: [],
          });
          assert.deepEqual(emptyAllowedServers, []);
          assert.equal(secretReadCount, 0);

          const explicitServers = yield* marketplace.servers({
            cwd: "/repo",
            env,
            subagent: true,
            role: "coder",
            allowedMarketplaceIds: ["postgres"],
          });
          assert.deepEqual(
            explicitServers.map((server) => server.id),
            ["postgres"],
          );
          assert.equal(secretReadCount, 1);

          const rootServers = yield* marketplace.servers({
            cwd: "/repo",
            env,
            subagent: false,
          });
          assert.deepEqual(
            rootServers.map((server) => server.id),
            [...allEnabled],
          );
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.provideService(HostProcess.Platform, hostPlatform),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(HostProcess.ExecutablePath, path.join(binDir, "node")),
          Effect.provideService(CommandResolutionCache, new Map()),
        );
      }),
  );

  it.effect(
    "does not enable servers via allowedMarketplaceIds when omitted from enabledMcpMarketplaceIds",
    () =>
      withHarness(
        {
          platform: "linux",
          binFiles: ["npx"],
          settings: {
            enabledMcpMarketplaceIds: ["deepwiki"],
            mcpMarketplaceCredentials: {
              postgresDatabaseUrl: {
                provider: SecretProviderId.make("op-1"),
                reference: "op://vault/postgres/dsn",
              },
            },
          },
          secretValues: {
            "op://vault/postgres/dsn": "postgres://ro:pw@localhost/app",
          },
        },
        ({ env, marketplace }) =>
          Effect.gen(function* () {
            const servers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              subagent: true,
              role: "coder",
              allowedMarketplaceIds: ["deepwiki", "postgres"],
            });
            assert.deepEqual(
              servers.map((server) => server.id),
              ["deepwiki"],
            );
          }),
      ),
  );

  it.effect(
    "filters specialized designer, research, and orchestrator roles with thread scope overrides",
    () =>
      withHarness(
        {
          platform: "linux",
          binFiles: ["npx"],
          settings: {
            enabledMcpMarketplaceIds: ["postgres", "deepwiki"],
            mcpMarketplaceCredentials: {
              postgresDatabaseUrl: "postgres://ro:pw@localhost/app",
            },
          },
        },
        ({ env, marketplace }) =>
          Effect.gen(function* () {
            const designerServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              role: "designer",
            });
            assert.deepEqual(
              designerServers.map((server) => server.id),
              [],
            );

            const researcherServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              role: "researcher",
            });
            assert.deepEqual(
              researcherServers.map((server) => server.id),
              ["deepwiki"],
            );

            const researchServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              role: "research",
            });
            assert.deepEqual(
              researchServers.map((server) => server.id),
              ["deepwiki"],
            );

            const orchestratorNoBrowserServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              role: "orchestrator",
              browserToolsAvailable: false,
            });
            assert.deepEqual(
              orchestratorNoBrowserServers.map((server) => server.id),
              ["postgres", "deepwiki"],
            );

            const subagentOrchestratorServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              subagent: true,
              role: "orchestrator",
            });
            assert.deepEqual(
              subagentOrchestratorServers.map((server) => server.id),
              [],
            );

            const threadId = ThreadId.make("thread:role-scoped-overrides");
            recordThreadMarketplaceScope(threadId, { subagent: true, role: "coder" });
            yield* Effect.gen(function* () {
              const threadResearchServers = yield* marketplace.servers({
                cwd: "/repo",
                env,
                threadId,
                role: "research",
              });
              assert.deepEqual(
                threadResearchServers.map((server) => server.id),
                ["deepwiki"],
              );

              const threadDesignerServers = yield* marketplace.servers({
                cwd: "/repo",
                env,
                threadId,
                role: "designer",
                browserToolsAvailable: true,
              });
              assert.deepEqual(
                threadDesignerServers.map((server) => server.id),
                [],
              );
            }).pipe(Effect.ensuring(Effect.sync(() => clearThreadMarketplaceScope(threadId))));
          }),
      ),
  );
});
