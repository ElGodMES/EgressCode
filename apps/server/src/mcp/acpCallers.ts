import {
  isProviderDriverKind,
  ProviderDriverKind,
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
  type ServerProvider,
} from "@egresscode/contracts";

/**
 * Drivers whose calling agent runs inside an ACP harness with its own response
 * budget. Devin rides `acpRegistry`, so both drivers share these caps.
 */
const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");

export const ACP_CALLER_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  ProviderDriverKind.make("antigravity"),
  ACP_REGISTRY_DRIVER,
]);

/**
 * Effective `mode: "wait"` cap for Antigravity ACP callers. Timing out only unblocks
 * the caller early: the wake upgrade still delivers the result asynchronously.
 */
export const ACP_ANTIGRAVITY_WAIT_CAP_MS = 150_000;

/**
 * Effective `mode: "wait"` cap for `acpRegistry` callers (e.g. Devin), keeping wait
 * calls below harness timeouts while wake upgrades still deliver asynchronously.
 */
export const ACP_REGISTRY_WAIT_CAP_MS = 95_000;

/** Default Antigravity wait cap alias preserved for existing callers and tests. */
export const ACP_WAIT_CAP_MS = 150_000;

/** Inline response byte budget for Antigravity ACP callers (consumed by ws-inline-caps). */
export const ACP_INLINE_CAP_BYTES = 10_240;
export const UNIVERSAL_INLINE_CAP_BYTES = 16_384;

/**
 * Inline response byte budget for `acpRegistry` callers (e.g. Devin, whose ~8 KiB tool
 * wrapper otherwise strips the head of tool responses before structured pagination triggers).
 */
export const ACP_REGISTRY_INLINE_CAP_BYTES = 7_680;

export const resolveCallerDriver = (
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
  providerInstanceId: ProviderInstanceId,
): ProviderDriverKind | undefined =>
  providers.find((provider) => provider.instanceId === providerInstanceId)?.driver;

const resolveConfiguredCallerDriver = (
  providerInstances: ProviderInstanceConfigMap,
  providerInstanceId: ProviderInstanceId,
): ProviderDriverKind | undefined => {
  if (Object.hasOwn(providerInstances, providerInstanceId)) {
    return providerInstances[providerInstanceId]?.driver;
  }
  return isProviderDriverKind(providerInstanceId)
    ? ProviderDriverKind.make(providerInstanceId)
    : undefined;
};

interface AcpCallerLookupInput {
  readonly providerInstanceId: ProviderInstanceId | undefined;
  readonly providers?: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">> | undefined;
  readonly providerInstances?: ProviderInstanceConfigMap | undefined;
}

const resolveAcpCallerDriver = (input: AcpCallerLookupInput): ProviderDriverKind | undefined => {
  const { providerInstanceId } = input;
  if (providerInstanceId === undefined) return undefined;
  const driver =
    input.providers !== undefined
      ? (resolveCallerDriver(input.providers, providerInstanceId) ??
        (input.providerInstances !== undefined &&
        Object.hasOwn(input.providerInstances, providerInstanceId)
          ? input.providerInstances[providerInstanceId]?.driver
          : undefined))
      : input.providerInstances !== undefined
        ? resolveConfiguredCallerDriver(input.providerInstances, providerInstanceId)
        : isProviderDriverKind(providerInstanceId)
          ? ProviderDriverKind.make(providerInstanceId)
          : undefined;
  return driver !== undefined && ACP_CALLER_DRIVERS.has(driver) ? driver : undefined;
};

export function acpCallerWaitCapMs(input: AcpCallerLookupInput): number | undefined;
export function acpCallerWaitCapMs(
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
  providerInstanceId: ProviderInstanceId | undefined,
  providerInstances?: ProviderInstanceConfigMap | undefined,
): number | undefined;
export function acpCallerWaitCapMs(
  inputOrProviders:
    | AcpCallerLookupInput
    | ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
  providerInstanceId?: ProviderInstanceId | undefined,
  providerInstances?: ProviderInstanceConfigMap | undefined,
): number | undefined {
  const input: AcpCallerLookupInput =
    "providerInstanceId" in inputOrProviders
      ? inputOrProviders
      : {
          providerInstanceId,
          providers: inputOrProviders,
          providerInstances,
        };
  const driver = resolveAcpCallerDriver(input);
  if (driver === undefined) return undefined;
  return driver === ACP_REGISTRY_DRIVER ? ACP_REGISTRY_WAIT_CAP_MS : ACP_ANTIGRAVITY_WAIT_CAP_MS;
}

export const acpCallerInlineCapBytes = (input: AcpCallerLookupInput): number | undefined => {
  const driver = resolveAcpCallerDriver(input);
  if (driver === undefined) return undefined;
  return driver === ACP_REGISTRY_DRIVER ? ACP_REGISTRY_INLINE_CAP_BYTES : ACP_INLINE_CAP_BYTES;
};

export const callerInlineCapBytes = (
  input: AcpCallerLookupInput,
  fallbackCapBytes = UNIVERSAL_INLINE_CAP_BYTES,
): number => acpCallerInlineCapBytes(input) ?? fallbackCapBytes;
