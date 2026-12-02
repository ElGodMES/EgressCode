import * as NodeServices from "@effect/platform-node/NodeServices";
import { SecretProviderId, ThreadId, type ServerSettings } from "@egresscode/contracts";
import * as MarketplaceMcp from "@egresscode/provider-core/server/MarketplaceMcp";
import * as SecretResolver from "@egresscode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { CommandResolutionCache } from "@egresscode/shared/shell";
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

const withHarness = Effect.fn("marketplaceMcp.test.withHarness")(function* <A, E>(
  input: {
    readonly settings?: Partial<ServerSettings>;
    readonly platform?: NodeJS.Platform;
    readonly extraEnv?: NodeJS.ProcessEnv;
    readonly binFiles?: ReadonlyArray<string>;
    readonly execPath?: string;
    readonly isExecutable?: boolean;
    readonly secretValues?: Readonly<Record<string, string>>;
  },
  body: (ctx: {
    readonly env: NodeJS.ProcessEnv;
    readonly marketplace: MarketplaceMcp.MarketplaceMcp["Service"];
    readonly discovery: ServerMarketplaceMcp.McpServersDiscovery["Service"];
  }) => Effect.Effect<A, E>,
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
    Layer.succeed(FileSystem.FileSystem, fileSystem),
    Layer.succeed(Path.Path, path),
    makeSecretResolver(input.secretValues ?? {}),
  );
  const serviceLayer = ServerMarketplaceMcp.layer.pipe(Layer.provide(baseLayer));

  return yield* Effect.gen(function* () {
    const marketplace = yield* MarketplaceMcp.MarketplaceMcp;
    const discovery = yield* ServerMarketplaceMcp.McpServersDiscovery;
    return yield* body({ env, marketplace, discovery });
  }).pipe(
    Effect.provide(serviceLayer),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Environment, env),
    Effect.provideService(HostProcess.ExecutablePath, input.execPath ?? path.join(binDir, "node")),
    Effect.provideService(HostProcess.Arguments, [
      input.execPath ?? path.join(binDir, "node"),
      path.join(binDir, "ec"),
    ]),
    Effect.provideService(HostProcess.IsExecutable, input.isExecutable ?? false),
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
          enabledMcpMarketplaceIds: ["filesystem", "memory"],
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
                id: "filesystem",
                command: "npx.cmd",
                args: ["-y", "@modelcontextprotocol/server-filesystem", "C:\\repo"],
              },
              {
                id: "memory",
                command: "npx.cmd",
                args: ["-y", "@modelcontextprotocol/server-memory"],
              },
            ],
          );

          const result = yield* discovery.discover;
          assert.isTrue(result.npxAvailable);
          assert.equal(result.servers.find((s) => s.id === "filesystem")?.configStatus, "ready");
          assert.equal(result.servers.find((s) => s.id === "memory")?.configStatus, "ready");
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
            enabledMcpMarketplaceIds: ["filesystem", "memory", "postgres"],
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
                { id: "filesystem", runtimeAvailable: false, configStatus: "unavailable" },
                { id: "memory", runtimeAvailable: false, configStatus: "unavailable" },
                { id: "postgres", runtimeAvailable: false, configStatus: "unavailable" },
                { id: "ponytail", runtimeAvailable: true, configStatus: "ready" },
                { id: "superpowers", runtimeAvailable: false, configStatus: "unavailable" },
                { id: "playwright", runtimeAvailable: false, configStatus: "unavailable" },
                { id: "deepwiki", runtimeAvailable: false, configStatus: "unavailable" },
              ],
            );
            assert.notInclude(JSON.stringify(result), "postgres://ro:pw@localhost:5432/app");
          }),
      ),
  );

  it.effect(
    "launches embedded Ponytail through the current Egress Code entrypoint without npx",
    () =>
      withHarness(
        {
          platform: "linux",
          binFiles: [],
          extraEnv: {
            XDG_CONFIG_HOME: "/tmp/xdg-config",
            PONYTAIL_DEFAULT_MODE: "lite",
            UNRELATED_SECRET: "do-not-leak",
          },
          settings: {
            enabledMcpMarketplaceIds: ["ponytail"],
          },
        },
        ({ env, marketplace, discovery }) =>
          Effect.gen(function* () {
            const servers = yield* marketplace.servers({
              cwd: "/workspace",
              env,
            });
            assert.equal(servers.length, 1);
            const ponytail = servers[0];
            assert.equal(ponytail?.id, "ponytail");
            assert.equal(ponytail?.runtime, "embedded");
            assert.match(ponytail?.command ?? "", /node$/);
            assert.match(ponytail?.args[0] ?? "", /ec$/);
            assert.equal(ponytail?.args[1], "__mcp-ponytail");
            assert.deepEqual(ponytail?.env, {
              PATH: env.PATH ?? "",
              XDG_CONFIG_HOME: "/tmp/xdg-config",
              ELECTRON_RUN_AS_NODE: "1",
              PONYTAIL_DEFAULT_MODE: "lite",
            });

            const result = yield* discovery.discover;
            const item = result.servers.find((server) => server.id === "ponytail");
            assert.deepEqual(item, {
              id: "ponytail",
              runtimeAvailable: true,
              configStatus: "ready",
              credentialSource: "none",
            });
          }),
      ),
  );

  it.effect("launches embedded Ponytail via packaged executable with ELECTRON_RUN_AS_NODE=1", () =>
    withHarness(
      {
        platform: "win32",
        binFiles: [],
        execPath: "C:\\Program Files\\EgressCode\\EgressCode.exe",
        isExecutable: true,
        extraEnv: {
          APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
          UNRELATED_SECRET: "do-not-leak",
        },
        settings: {
          enabledMcpMarketplaceIds: ["ponytail"],
        },
      },
      ({ env, marketplace }) =>
        Effect.gen(function* () {
          const servers = yield* marketplace.servers({
            cwd: "C:\\workspace",
            env,
          });
          assert.equal(servers.length, 1);
          const ponytail = servers[0];
          assert.equal(ponytail?.id, "ponytail");
          assert.equal(ponytail?.runtime, "embedded");
          assert.equal(ponytail?.command, "C:\\Program Files\\EgressCode\\EgressCode.exe");
          assert.deepEqual(ponytail?.args, ["__mcp-ponytail"]);
          assert.deepEqual(ponytail?.env, {
            PATH: env.PATH ?? "",
            APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
            ELECTRON_RUN_AS_NODE: "1",
          });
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
            assert.deepEqual(servers[0]?.args, [
              "-y",
              "@bytebase/dbhub",
              "--transport",
              "stdio",
              "--readonly",
            ]);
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

      // 3. Unconfigured postgres & filesystem without cwd are skipped.
      yield* withHarness(
        {
          platform: "linux",
          binFiles: ["npx"],
          settings: { enabledMcpMarketplaceIds: ["filesystem", "postgres"] },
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
            enabledMcpMarketplaceIds: ["filesystem", "memory"],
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
            ["filesystem", "memory"],
          );

          const result = yield* discoveryOption.value.discover;
          assert.isTrue(result.npxAvailable);
          assert.deepEqual(
            result.servers.map((item) => item.id),
            [
              "filesystem",
              "memory",
              "postgres",
              "ponytail",
              "superpowers",
              "playwright",
              "deepwiki",
            ],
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
            enabledMcpMarketplaceIds: ["filesystem", "postgres"],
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
            ["filesystem", "postgres"],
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
            ["filesystem", "postgres"],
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

        const allEnabled = [
          "filesystem",
          "memory",
          "postgres",
          "ponytail",
          "superpowers",
          "playwright",
          "deepwiki",
        ] as const;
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
            enabledMcpMarketplaceIds: [...allEnabled],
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
              ["filesystem", "ponytail", "superpowers"],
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
              ["filesystem", "ponytail", "superpowers"],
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
            allowedMarketplaceIds: ["filesystem", "postgres"],
          });
          assert.deepEqual(
            explicitServers.map((server) => server.id),
            ["filesystem", "postgres"],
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
            enabledMcpMarketplaceIds: ["filesystem", "ponytail", "superpowers"],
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
              allowedMarketplaceIds: ["filesystem", "postgres"],
            });
            assert.deepEqual(
              servers.map((server) => server.id),
              ["filesystem"],
            );
          }),
      ),
  );

  it.effect(
    "filters specialized designer, research, and orchestrator roles with browserToolsAvailable and thread scope overrides",
    () =>
      withHarness(
        {
          platform: "linux",
          binFiles: ["npx"],
          settings: {
            enabledMcpMarketplaceIds: [
              "filesystem",
              "memory",
              "postgres",
              "ponytail",
              "superpowers",
              "playwright",
              "deepwiki",
            ],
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
              ["filesystem", "ponytail", "superpowers", "playwright"],
            );

            const designNoBrowserServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              role: "design",
              browserToolsAvailable: false,
            });
            assert.deepEqual(
              designNoBrowserServers.map((server) => server.id),
              ["filesystem", "ponytail", "superpowers"],
            );

            const researcherServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              role: "researcher",
            });
            assert.deepEqual(
              researcherServers.map((server) => server.id),
              ["filesystem", "ponytail", "superpowers", "deepwiki"],
            );

            const researchServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              role: "research",
            });
            assert.deepEqual(
              researchServers.map((server) => server.id),
              ["filesystem", "ponytail", "superpowers", "deepwiki"],
            );

            const orchestratorNoBrowserServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              role: "orchestrator",
              browserToolsAvailable: false,
            });
            assert.deepEqual(
              orchestratorNoBrowserServers.map((server) => server.id),
              ["filesystem", "memory", "postgres", "ponytail", "superpowers", "deepwiki"],
            );

            const subagentOrchestratorServers = yield* marketplace.servers({
              cwd: "/repo",
              env,
              subagent: true,
              role: "orchestrator",
            });
            assert.deepEqual(
              subagentOrchestratorServers.map((server) => server.id),
              ["filesystem", "ponytail", "superpowers"],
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
                ["filesystem", "ponytail", "superpowers", "deepwiki"],
              );

              const threadDesignerBrowserServers = yield* marketplace.servers({
                cwd: "/repo",
                env,
                threadId,
                role: "designer",
                browserToolsAvailable: true,
              });
              assert.deepEqual(
                threadDesignerBrowserServers.map((server) => server.id),
                ["filesystem", "ponytail", "superpowers", "playwright"],
              );

              const threadDesignerNoBrowserServers = yield* marketplace.servers({
                cwd: "/repo",
                env,
                threadId,
                role: "designer",
                browserToolsAvailable: false,
              });
              assert.deepEqual(
                threadDesignerNoBrowserServers.map((server) => server.id),
                ["filesystem", "ponytail", "superpowers"],
              );
            }).pipe(Effect.ensuring(Effect.sync(() => clearThreadMarketplaceScope(threadId))));
          }),
      ),
  );
});
