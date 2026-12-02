import { describe, expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
  type ServerProvider,
} from "@egresscode/contracts";

import {
  ACP_ANTIGRAVITY_WAIT_CAP_MS,
  ACP_INLINE_CAP_BYTES,
  ACP_REGISTRY_INLINE_CAP_BYTES,
  ACP_REGISTRY_WAIT_CAP_MS,
  ACP_WAIT_CAP_MS,
  acpCallerInlineCapBytes,
  acpCallerWaitCapMs,
  callerInlineCapBytes,
} from "./acpCallers.ts";

describe("callerInlineCapBytes", () => {
  it.each([
    ["antigravity", 10_240],
    ["acpRegistry", 7_680],
    ["codex", 16_384],
    ["claudeAgent", 16_384],
    ["unknown-provider", 16_384],
    [undefined, 16_384],
  ] as const)("returns the cap for %s", (caller, expected) => {
    expect(
      callerInlineCapBytes({
        providerInstanceId: caller === undefined ? undefined : ProviderInstanceId.make(caller),
      }),
    ).toBe(expected);
  });

  it("uses a custom fallback only for callers without an ACP cap", () => {
    expect(callerInlineCapBytes({ providerInstanceId: undefined }, 8000)).toBe(8000);
    expect(
      callerInlineCapBytes({ providerInstanceId: ProviderInstanceId.make("antigravity") }, 8000),
    ).toBe(10_240);
  });
});

describe("acpCallerInlineCapBytes", () => {
  const providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">> = [
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
    },
    {
      instanceId: ProviderInstanceId.make("devin-acp"),
      driver: ProviderDriverKind.make("acpRegistry"),
    },
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
    },
    {
      instanceId: ProviderInstanceId.make("claude-work"),
      driver: ProviderDriverKind.make("claudeAgent"),
    },
  ];

  const providerInstances: ProviderInstanceConfigMap = {
    [ProviderInstanceId.make("antigravity-alt")]: {
      driver: ProviderDriverKind.make("antigravity"),
    },
    [ProviderInstanceId.make("devin-settings")]: {
      driver: ProviderDriverKind.make("acpRegistry"),
    },
    [ProviderInstanceId.make("claude-settings")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
    },
  };

  it("exports 10_240 for antigravity and 7_680 for acpRegistry", () => {
    expect(ACP_INLINE_CAP_BYTES).toBe(10_240);
    expect(ACP_REGISTRY_INLINE_CAP_BYTES).toBe(7_680);
  });

  it("returns 10_240 for antigravity callers across registry, settings, and direct driver id", () => {
    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        providers,
      }),
    ).toBe(10_240);

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("antigravity-alt"),
        providers,
        providerInstances,
      }),
    ).toBe(10_240);

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("antigravity"),
      }),
    ).toBe(10_240);
  });

  it("returns 7_680 for acpRegistry callers across registry, settings, and direct driver id", () => {
    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("devin-acp"),
        providers,
      }),
    ).toBe(7_680);

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("devin-settings"),
        providers,
        providerInstances,
      }),
    ).toBe(7_680);

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("devin-settings"),
        providerInstances,
      }),
    ).toBe(7_680);

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("acpRegistry"),
      }),
    ).toBe(7_680);
  });

  it("returns undefined for non-ACP drivers and missing or unregistered callers", () => {
    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: undefined,
        providers,
        providerInstances,
      }),
    ).toBeUndefined();

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("codex"),
        providers,
      }),
    ).toBeUndefined();

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("claude-work"),
        providers,
      }),
    ).toBeUndefined();

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("claude-settings"),
        providerInstances,
      }),
    ).toBeUndefined();

    expect(
      acpCallerInlineCapBytes({
        providerInstanceId: ProviderInstanceId.make("unknown-provider"),
        providers,
        providerInstances,
      }),
    ).toBeUndefined();
  });

  describe("acpCallerWaitCapMs", () => {
    it("exports 150_000 for antigravity and 95_000 for acpRegistry", () => {
      expect(ACP_ANTIGRAVITY_WAIT_CAP_MS).toBe(150_000);
      expect(ACP_REGISTRY_WAIT_CAP_MS).toBe(95_000);
      expect(ACP_WAIT_CAP_MS).toBe(150_000);
    });

    it("returns 150_000 for antigravity callers across 2-arg, 3-arg, and object calls", () => {
      expect(acpCallerWaitCapMs(providers, ProviderInstanceId.make("antigravity"))).toBe(150_000);
      expect(
        acpCallerWaitCapMs(
          providers,
          ProviderInstanceId.make("antigravity-alt"),
          providerInstances,
        ),
      ).toBe(150_000);
      expect(
        acpCallerWaitCapMs({
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          providers,
        }),
      ).toBe(150_000);
      expect(
        acpCallerWaitCapMs({
          providerInstanceId: ProviderInstanceId.make("antigravity-alt"),
          providers,
          providerInstances,
        }),
      ).toBe(150_000);
      expect(
        acpCallerWaitCapMs({
          providerInstanceId: ProviderInstanceId.make("antigravity"),
        }),
      ).toBe(150_000);
    });

    it("returns 95_000 for acpRegistry callers across 2-arg, 3-arg, and object calls", () => {
      expect(acpCallerWaitCapMs(providers, ProviderInstanceId.make("devin-acp"))).toBe(95_000);
      expect(
        acpCallerWaitCapMs(providers, ProviderInstanceId.make("devin-settings"), providerInstances),
      ).toBe(95_000);
      expect(
        acpCallerWaitCapMs({
          providerInstanceId: ProviderInstanceId.make("devin-acp"),
          providers,
        }),
      ).toBe(95_000);
      expect(
        acpCallerWaitCapMs({
          providerInstanceId: ProviderInstanceId.make("devin-settings"),
          providerInstances,
        }),
      ).toBe(95_000);
      expect(
        acpCallerWaitCapMs({
          providerInstanceId: ProviderInstanceId.make("acpRegistry"),
        }),
      ).toBe(95_000);
    });

    it("returns undefined for non-ACP drivers and missing or unregistered callers", () => {
      expect(acpCallerWaitCapMs(providers, undefined)).toBeUndefined();
      expect(acpCallerWaitCapMs(providers, ProviderInstanceId.make("codex"))).toBeUndefined();
      expect(acpCallerWaitCapMs(providers, ProviderInstanceId.make("claude-work"))).toBeUndefined();
      expect(
        acpCallerWaitCapMs(
          providers,
          ProviderInstanceId.make("claude-settings"),
          providerInstances,
        ),
      ).toBeUndefined();
      expect(
        acpCallerWaitCapMs(
          providers,
          ProviderInstanceId.make("unknown-provider"),
          providerInstances,
        ),
      ).toBeUndefined();
      expect(
        acpCallerWaitCapMs({
          providerInstanceId: undefined,
          providers,
          providerInstances,
        }),
      ).toBeUndefined();
      expect(
        acpCallerWaitCapMs({
          providerInstanceId: ProviderInstanceId.make("claude-settings"),
          providerInstances,
        }),
      ).toBeUndefined();
    });
  });
});
