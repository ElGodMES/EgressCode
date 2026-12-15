import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  WS_METHODS,
  type McpServerDiscoveryItem,
  type McpServersDiscoveryResult,
} from "@egresscode/contracts";
import { MCP_MARKETPLACE_SERVERS } from "@egresscode/shared/mcpMarketplace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createMcpServersEnvironmentAtoms,
  mcpServerDescription,
  mcpServerStatus,
} from "./mcpServers.ts";

const ENVIRONMENT_ID = EnvironmentId.make("mcp-env-1");

describe("createMcpServersEnvironmentAtoms", () => {
  it.effect("queries WS_METHODS.mcpServersDiscovery and refreshes cached discovery state", () =>
    Effect.gen(function* () {
      let callCount = 0;
      let currentResult: McpServersDiscoveryResult = {
        npxAvailable: false,
        installHint: "Install Node.js so npx is available on PATH.",
        servers: [
          {
            id: "deepwiki",
            runtimeAvailable: false,
            configStatus: "unavailable",
            credentialSource: "none",
          },
        ],
      };

      const rpcSession = {
        client: {
          [WS_METHODS.mcpServersDiscovery]: () =>
            Effect.sync(() => {
              callCount += 1;
              return currentResult;
            }),
        },
      } as unknown as RpcSession;

      const session = yield* SubscriptionRef.make(Option.some(rpcSession));
      const state = yield* SubscriptionRef.make({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected" as const,
      });
      const supervisor = {
        target: new BearerConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "Test Environment",
          connectionId: "mcp-test",
        }),
        session,
        state,
      } as EnvironmentSupervisor.EnvironmentSupervisor["Service"];

      const environmentRegistry = {
        run: (environmentId: EnvironmentId, effect: Effect.Effect<unknown>) => {
          expect(environmentId).toBe(ENVIRONMENT_ID);
          return Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisor,
          );
        },
        followStream: (
          environmentId: EnvironmentId,
          stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor.EnvironmentSupervisor>,
        ) => {
          expect(environmentId).toBe(ENVIRONMENT_ID);
          return Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisor,
          );
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];

      const clock = yield* Clock.Clock;
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(Clock.Clock, clock),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
        ),
      );

      const atoms = createMcpServersEnvironmentAtoms(runtime);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const queryAtom = atoms.discovery({ environmentId: ENVIRONMENT_ID, input: {} });
      const readDiscovery = () =>
        AtomRegistry.getResult(registry, queryAtom, {
          suspendOnWaiting: true,
        }).pipe(Effect.tap(() => Effect.yieldNow));

      const first = yield* readDiscovery();
      expect(callCount).toBe(1);
      expect(first).toEqual(currentResult);

      currentResult = {
        npxAvailable: true,
        installHint: "Install Node.js so npx is available on PATH.",
        servers: [
          {
            id: "deepwiki",
            runtimeAvailable: true,
            configStatus: "ready",
            credentialSource: "none",
          },
          {
            id: "postgres",
            runtimeAvailable: true,
            configStatus: "ready",
            credentialSource: "settings",
          },
        ],
      };

      atoms.refresh(registry, ENVIRONMENT_ID);
      const refreshed = yield* readDiscovery();
      expect(callCount).toBe(2);
      expect(refreshed).toEqual(currentResult);
    }),
  );
});

describe("mcpServerDescription", () => {
  it("resolves every curated catalog server description through the resolver and passes unknown descriptions through", () => {
    for (const server of MCP_MARKETPLACE_SERVERS) {
      expect(mcpServerDescription(server)).toBe(server.description);
    }

    const prefixResolve = ((descriptor: Parameters<typeof mFallback>[0]) =>
      `i18n:${mFallback(descriptor)}`) as unknown as MFunctionType;
    for (const server of MCP_MARKETPLACE_SERVERS) {
      expect(mcpServerDescription(server, prefixResolve)).toBe(`i18n:${server.description}`);
    }

    expect(
      mcpServerDescription({ description: "Uncataloged server description." }, prefixResolve),
    ).toBe("Uncataloged server description.");
  });
});

describe("mcpServerStatus", () => {
  const deepwiki = MCP_MARKETPLACE_SERVERS.find((server) => server.id === "deepwiki")!;
  const postgres = MCP_MARKETPLACE_SERVERS.find((server) => server.id === "postgres")!;

  it("returns null when discovery has not loaded", () => {
    expect(mcpServerStatus(deepwiki, undefined, false)).toBeNull();
    expect(mcpServerStatus(postgres, undefined, true)).toBeNull();
  });

  it("uses the npx runtime hint for Sculta when discovery omits the unavailable detail", () => {
    const sculta = MCP_MARKETPLACE_SERVERS.find((server) => server.id === "sculta")!;
    const unavailable: McpServerDiscoveryItem = {
      id: "sculta",
      runtimeAvailable: false,
      configStatus: "unavailable",
      credentialSource: "none",
    };
    expect(mcpServerStatus(sculta, unavailable, true)).toBe(
      "npx is not available on the server host. Install Node.js to run this server.",
    );
    const customResolve = ((descriptor: Parameters<typeof mFallback>[0]) =>
      `i18n:${mFallback(descriptor)}`) as unknown as MFunctionType;
    expect(mcpServerStatus(sculta, unavailable, false, customResolve)).toBe(
      "i18n:npx is not available on the server host. Install Node.js to run this server.",
    );
    expect(
      mcpServerStatus(
        sculta,
        { ...unavailable, detail: "Install Node.js on this host." },
        false,
        customResolve,
      ),
    ).toBe("Install Node.js on this host.");
  });

  it("describes unavailable and not_configured states truthfully", () => {
    const unavailable: McpServerDiscoveryItem = {
      id: "deepwiki",
      runtimeAvailable: false,
      configStatus: "unavailable",
      credentialSource: "none",
    };
    expect(mcpServerStatus(deepwiki, unavailable, true)).toBe(
      "npx is not available on the server host. Install Node.js to run this server.",
    );

    const unavailableWithDetail: McpServerDiscoveryItem = {
      ...unavailable,
      detail: "Node.js 20+ is required.",
    };
    expect(mcpServerStatus(deepwiki, unavailableWithDetail, false)).toBe(
      "Node.js 20+ is required.",
    );

    const unconfiguredPostgres: McpServerDiscoveryItem = {
      id: "postgres",
      runtimeAvailable: true,
      configStatus: "not_configured",
      credentialSource: "none",
    };
    expect(mcpServerStatus(postgres, unconfiguredPostgres, true)).toBe(
      "Enabled, but not configured. Add a Postgres connection string to start this server.",
    );
    expect(mcpServerStatus(postgres, unconfiguredPostgres, false)).toBe(
      "Not configured. Add a Postgres connection string or set DATABASE_URL.",
    );

    expect(
      mcpServerStatus(
        deepwiki,
        {
          id: "deepwiki",
          runtimeAvailable: true,
          configStatus: "not_configured",
          credentialSource: "none",
          detail: "Custom config required.",
        },
        true,
      ),
    ).toBe("Custom config required.");
    expect(
      mcpServerStatus(
        deepwiki,
        {
          id: "deepwiki",
          runtimeAvailable: true,
          configStatus: "not_configured",
          credentialSource: "none",
        },
        false,
      ),
    ).toBeNull();
  });

  it("describes ready states by enabled flag and credential source, threading a custom resolver", () => {
    expect(
      mcpServerStatus(
        deepwiki,
        {
          id: "deepwiki",
          runtimeAvailable: true,
          configStatus: "ready",
          credentialSource: "none",
        },
        true,
      ),
    ).toBe("Enabled · starts with agent sessions");

    expect(
      mcpServerStatus(
        deepwiki,
        {
          id: "deepwiki",
          runtimeAvailable: true,
          configStatus: "ready",
          credentialSource: "none",
        },
        false,
      ),
    ).toBeNull();

    expect(
      mcpServerStatus(
        postgres,
        {
          id: "postgres",
          runtimeAvailable: true,
          configStatus: "ready",
          credentialSource: "settings",
        },
        true,
      ),
    ).toBe("Enabled · using saved credential");

    expect(
      mcpServerStatus(
        postgres,
        {
          id: "postgres",
          runtimeAvailable: true,
          configStatus: "ready",
          credentialSource: "environment",
          detail: "DATABASE_URL",
        },
        false,
      ),
    ).toBe("Disabled · DATABASE_URL detected in environment");

    expect(
      mcpServerStatus(
        postgres,
        {
          id: "postgres",
          runtimeAvailable: true,
          configStatus: "ready",
          credentialSource: "environment",
          detail: "DATABASE_URL",
        },
        true,
      ),
    ).toBe("Enabled · using DATABASE_URL from environment");

    const customResolve = (() => "translated-status") as unknown as MFunctionType;
    expect(
      mcpServerStatus(
        postgres,
        {
          id: "postgres",
          runtimeAvailable: true,
          configStatus: "ready",
          credentialSource: "settings",
        },
        false,
        customResolve,
      ),
    ).toBe("translated-status");
  });
});
