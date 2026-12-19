import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, type ServerSettings } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as ServerSettingsService from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as AgentSourceControlEnvironment from "./AgentSourceControlEnvironment.ts";

const makeSettingsLayer = (
  sourceControlHosts: ServerSettings["sourceControlHosts"],
  fail = false,
) =>
  Layer.mock(ServerSettingsService.ServerSettingsService)({
    getSettings: fail
      ? Effect.fail(new Error("settings unavailable") as never)
      : Effect.succeed({ sourceControlHosts } as ServerSettings),
  });

const makeDriversLayer = (
  entries: ReadonlyArray<{
    readonly kind: string;
    readonly agentEnvironment?: (
      cwd: string,
    ) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
  }>,
) =>
  Layer.succeed(
    SourceControlBuiltInDrivers.SourceControlDrivers,
    entries.map((entry) => ({
      driver: { kind: ProviderDriverKind.make(entry.kind) } as never,
      instance: {
        agentEnvironment: entry.agentEnvironment,
      } as never,
    })),
  );

describe("AgentSourceControlEnvironment", () => {
  it.effect("returns empty when source control drivers are absent", () =>
    Effect.gen(function* () {
      const service = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
      const env = yield* service.resolve("/repo");
      expect(env).toEqual({});
      expect(service.fingerprint(env)).toBeNull();
    }).pipe(Effect.provide(AgentSourceControlEnvironment.layer)),
  );

  it.effect.each([
    { label: "empty hosts", sourceControlHosts: {} },
    {
      label: "enabled host with no pin or rules",
      sourceControlHosts: { github: { hosts: { "github.com": { enabled: true } } } },
    },
    {
      label: "disabled host with account pin",
      sourceControlHosts: {
        github: { hosts: { "github.com": { enabled: false, account: "work" } } },
      },
    },
    {
      label: "saved token only with no account rule",
      sourceControlHosts: {
        github: { hosts: {}, tokens: { "github.com": "synthetic-saved-token" } },
      },
    },
  ])("takes the no-rule fast path without invoking drivers for $label", ({ sourceControlHosts }) =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const layer = AgentSourceControlEnvironment.layer.pipe(
        Layer.provide(makeSettingsLayer(sourceControlHosts)),
        Layer.provide(
          makeDriversLayer([
            {
              kind: "github",
              agentEnvironment: (cwd) =>
                Effect.sync(() => {
                  calls.push(cwd);
                  return { GH_TOKEN: Redacted.make("synthetic-token") };
                }),
            },
          ]),
        ),
      );
      const service = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment.pipe(
        Effect.provide(layer),
      );
      const env = yield* service.resolve("/repo");
      expect(env).toEqual({});
      expect(calls).toEqual([]);
      expect(service.fingerprint(env)).toBeNull();
    }),
  );

  it.effect.each([
    {
      label: "host pin",
      sourceControlHosts: { github: { hosts: { "github.com": { account: "work" } } } },
    },
    {
      label: "owner rule",
      sourceControlHosts: { github: { hosts: { "github.com": { owners: { acme: "work" } } } } },
    },
    {
      label: "repository rule",
      sourceControlHosts: {
        github: { hosts: { "github.com": { repositories: { "acme/app": "bot" } } } },
      },
    },
  ])("resolves Redacted values when a $label is configured", ({ sourceControlHosts }) =>
    Effect.gen(function* () {
      const secret = "synthetic-gh-cli-token";
      const calls: Array<string> = [];
      const layer = AgentSourceControlEnvironment.layer.pipe(
        Layer.provide(makeSettingsLayer(sourceControlHosts)),
        Layer.provide(
          makeDriversLayer([
            {
              kind: "github",
              agentEnvironment: (cwd) =>
                Effect.sync(() => {
                  calls.push(cwd);
                  return { GH_TOKEN: Redacted.make(secret) };
                }),
            },
          ]),
        ),
      );
      const service = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment.pipe(
        Effect.provide(layer),
      );
      const env = yield* service.resolve("/repo/a");
      expect(calls).toEqual(["/repo/a"]);
      expect(env.GH_TOKEN).toBeDefined();
      expect(Redacted.isRedacted(env.GH_TOKEN)).toBe(true);
      expect(String(env.GH_TOKEN)).not.toContain(secret);
      expect(JSON.stringify(env)).not.toContain(secret);
      expect(Redacted.value(env.GH_TOKEN!)).toBe(secret);

      const fp = service.fingerprint(env);
      expect(fp).not.toBeNull();
      expect(fp).not.toContain(secret);
      expect(service.fingerprint({ GH_TOKEN: Redacted.make(secret) })).toBe(fp);
      expect(service.fingerprint({ GH_TOKEN: Redacted.make("synthetic-other-token") })).not.toBe(
        fp,
      );
    }),
  );

  it.effect("fails closed when settings read fails or a driver dies", () =>
    Effect.gen(function* () {
      const unreadable = AgentSourceControlEnvironment.layer.pipe(
        Layer.provide(makeSettingsLayer({}, true)),
        Layer.provide(
          makeDriversLayer([
            {
              kind: "github",
              agentEnvironment: () => Effect.succeed({ GH_TOKEN: Redacted.make("never-used") }),
            },
          ]),
        ),
      );
      const unreadableEnv = yield* Effect.flatMap(
        AgentSourceControlEnvironment.AgentSourceControlEnvironment,
        (service) => service.resolve("/repo"),
      ).pipe(Effect.provide(unreadable));
      expect(unreadableEnv).toEqual({});

      const crashing = AgentSourceControlEnvironment.layer.pipe(
        Layer.provide(
          makeSettingsLayer({ github: { hosts: { "github.com": { account: "work" } } } }),
        ),
        Layer.provide(
          makeDriversLayer([
            {
              kind: "github",
              agentEnvironment: () => Effect.die(new Error("boom")),
            },
          ]),
        ),
      );
      const crashingEnv = yield* Effect.flatMap(
        AgentSourceControlEnvironment.AgentSourceControlEnvironment,
        (service) => service.resolve("/repo"),
      ).pipe(Effect.provide(crashing));
      expect(crashingEnv).toEqual({});
    }),
  );

  it("produces unlinkable HMAC fingerprints per key and keeps the first driver on collision", () => {
    const env = { GH_TOKEN: Redacted.make("synthetic-secret") };
    const first = AgentSourceControlEnvironment.fingerprintAgentSourceControlEnvironment(
      env,
      Buffer.alloc(32, 1),
    );
    const second = AgentSourceControlEnvironment.fingerprintAgentSourceControlEnvironment(
      env,
      Buffer.alloc(32, 2),
    );
    expect(first).not.toBeNull();
    expect(first).not.toBe(second);
    expect(first).not.toContain("synthetic-secret");
  });

  it.effect("keeps the first driver value on colliding variable names", () =>
    Effect.gen(function* () {
      const layer = AgentSourceControlEnvironment.layer.pipe(
        Layer.provide(
          makeSettingsLayer({
            github: { hosts: { "github.com": { account: "work" } } },
            other: { hosts: { "other.example": { account: "alt" } } },
          }),
        ),
        Layer.provide(
          makeDriversLayer([
            {
              kind: "github",
              agentEnvironment: () => Effect.succeed({ GH_TOKEN: Redacted.make("first-token") }),
            },
            {
              kind: "other",
              agentEnvironment: () => Effect.succeed({ GH_TOKEN: Redacted.make("second-token") }),
            },
          ]),
        ),
      );
      const env = yield* Effect.flatMap(
        AgentSourceControlEnvironment.AgentSourceControlEnvironment,
        (service) => service.resolve("/repo"),
      ).pipe(Effect.provide(layer));
      expect(Redacted.value(env.GH_TOKEN!)).toBe("first-token");
    }),
  );
});
