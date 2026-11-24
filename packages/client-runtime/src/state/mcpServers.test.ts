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
import type { MFunctionType } from "gt-i18n/types";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createMcpServersEnvironmentAtoms, mcpServerSummary } from "./mcpServers.ts";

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
            id: "filesystem",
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
            id: "filesystem",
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

describe("mcpServerSummary", () => {
  const filesystem = MCP_MARKETPLACE_SERVERS.find((server) => server.id === "filesystem")!;
  const postgres = MCP_MARKETPLACE_SERVERS.find((server) => server.id === "postgres")!;

  it("falls back to the catalog description when discovery has not loaded", () => {
    expect(mcpServerSummary(filesystem, undefined, false)).toBe(
      "Read and write files in the thread folder.",
    );
    expect(mcpServerSummary(postgres, undefined, false)).toContain("@bytebase/dbhub");
  });

  it("describes unavailable and not_configured states truthfully", () => {
    const unavailable: McpServerDiscoveryItem = {
      id: "filesystem",
      runtimeAvailable: false,
      configStatus: "unavailable",
      credentialSource: "none",
    };
    expect(mcpServerSummary(filesystem, unavailable, true)).toBe(
      "npx is not available on the server host. Install Node.js to run this server.",
    );

    const unavailableWithDetail: McpServerDiscoveryItem = {
      ...unavailable,
      detail: "Node.js 20+ is required.",
    };
    expect(mcpServerSummary(filesystem, unavailableWithDetail, false)).toBe(
      "Node.js 20+ is required.",
    );

    const unconfiguredPostgres: McpServerDiscoveryItem = {
      id: "postgres",
      runtimeAvailable: true,
      configStatus: "not_configured",
      credentialSource: "none",
    };
    expect(mcpServerSummary(postgres, unconfiguredPostgres, true)).toBe(
      "Enabled, but not configured. Add a Postgres connection string to start this server.",
    );
    expect(mcpServerSummary(postgres, unconfiguredPostgres, false)).toBe(
      "Not configured. Add a Postgres connection string or set DATABASE_URL.",
    );

    expect(
      mcpServerSummary(
        filesystem,
        {
          id: "filesystem",
          runtimeAvailable: true,
          configStatus: "not_configured",
          credentialSource: "none",
          detail: "Custom config required.",
        },
        true,
      ),
    ).toBe("Custom config required.");
    expect(
      mcpServerSummary(
        filesystem,
        {
          id: "filesystem",
          runtimeAvailable: true,
          configStatus: "not_configured",
          credentialSource: "none",
        },
        false,
      ),
    ).toBe("Read and write files in the thread folder.");
  });

  it("describes ready states by enabled flag and credential source, threading a custom resolver", () => {
    expect(
      mcpServerSummary(
        filesystem,
        {
          id: "filesystem",
          runtimeAvailable: true,
          configStatus: "ready",
          credentialSource: "none",
        },
        true,
      ),
    ).toBe("Enabled · starts with agent sessions");

    expect(
      mcpServerSummary(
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
      mcpServerSummary(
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
      mcpServerSummary(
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

    const customResolve = (() => "translated-summary") as unknown as MFunctionType;
    expect(
      mcpServerSummary(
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
    ).toBe("translated-summary");
  });
});
