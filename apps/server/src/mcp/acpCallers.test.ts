import { describe, expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
  type ServerProvider,
} from "@egresscode/contracts";

import {
  ACP_INLINE_CAP_BYTES,
  ACP_REGISTRY_INLINE_CAP_BYTES,
  acpCallerInlineCapBytes,
} from "./acpCallers.ts";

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
});
