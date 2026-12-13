import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@egresscode/contracts";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@egresscode/provider-core/server/usageLimits";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const DEVIN_PLAN_USAGE_ORIGIN = "https://server.codeium.com";
export const DEVIN_PLAN_USAGE_URL =
  "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus";
export const DEVIN_DAILY_QUOTA_WINDOW_ID = "devin-daily";
export const DEVIN_WEEKLY_QUOTA_WINDOW_ID = "devin-weekly";
export const DEVIN_DAILY_WINDOW_DURATION_MINS = 24 * 60;
export const DEVIN_WEEKLY_WINDOW_DURATION_MINS = 7 * 24 * 60;

const DEVIN_PLAN_USAGE_TIMEOUT: Duration.Input = "10 seconds";
const MAX_CREDENTIALS_FILE_BYTES = 64 * 1024;
const MAX_RESPONSE_BODY_BYTES = 256 * 1024;
const DEVIN_DEFAULT_CLIENT_VERSION = "0.1.0";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const UNSIGNED_INT_RE = /^\d+$/;
const HEX_RE = /^[0-9A-Fa-f]+$/;
// Accept timestamps between 2000-01-01 and 9999-12-31 (rejects sentinels and ms values).
const MIN_RESET_UNIX_SECONDS = 946_684_800;
const MAX_RESET_UNIX_SECONDS = 253_402_300_799;
const INVALID_API_KEY_CHAR_RE = /[\s\u0000-\u001f\u007f]/;
const BARE_TOML_KEY_CHAR_RE = /[A-Za-z0-9_-]/;
const TEXT_ENCODER = new TextEncoder();

// Never forward the Devin API key across an HTTP redirect.
const NO_REDIRECT: RequestInit = { redirect: "error" };

// Keep Devin API overrides (e.g. DEVIN_API_URL=https://api.devin.ai) separate from the quota host.
const QUOTA_ORIGIN_ENV_VARS = [
  "CODEIUM_API_SERVER_URL",
  "CODEIUM_SERVER_URL",
  "WINDSURF_API_SERVER_URL",
  "WINDSURF_SERVER_URL",
] as const;

const TOML_QUOTA_ORIGIN_KEYS = new Set([
  "api_server_url",
  "server_url",
  "windsurf_api_server_url",
  "codeium_api_server_url",
]);

const DEVIN_PROBE_FAILED_MESSAGE = "Devin could not read plan quota.";
const DEVIN_AUTH_FAILED_MESSAGE = "Devin CLI login was rejected. Sign in again to read plan quota.";

type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

type DevinPlanUsageUnavailableReason =
  | "no_credentials"
  | "invalid_credentials"
  | "unsupported_origin"
  | "no_plan_quota";

type DevinPlanUsageFailureReason =
  | "credential_read_error"
  | "network_error"
  | "timeout"
  | "redirect_rejected"
  | "http_error"
  | "invalid_response";

export type DevinPlanUsageResult =
  | {
      readonly status: "ok";
      readonly credentialFingerprint: string;
      readonly usageLimits: ServerProviderUsageLimits;
    }
  | {
      readonly status: "unavailable";
      readonly reason: DevinPlanUsageUnavailableReason;
      readonly credentialFingerprint: string | undefined;
      readonly usageLimits: ServerProviderUsageLimits;
    }
  | {
      readonly status: "unauthorized";
      readonly credentialFingerprint: string;
      readonly usageLimits: ServerProviderUsageLimits;
    }
  | {
      readonly status: "failed";
      readonly reason: DevinPlanUsageFailureReason;
      readonly credentialFingerprint: string | undefined;
      readonly usageLimits: ServerProviderUsageLimits;
    };

export interface ReadDevinPlanUsageInput {
  readonly environment: NodeJS.ProcessEnv;
  readonly apiOrigin?: string | undefined;
  readonly clientVersion?: string | undefined;
  readonly timeout?: Duration.Input | undefined;
}

export function isAllowedDevinPlanOrigin(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "server.codeium.com" &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      (parsed.pathname === "" || parsed.pathname === "/") &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

function isValidDevinApiKey(value: string): boolean {
  return value.length > 0 && !INVALID_API_KEY_CHAR_RE.test(value);
}

function normalizeClientVersion(version: string | undefined): string {
  const trimmed = version?.trim();
  return trimmed && SEMVER_RE.test(trimmed) ? trimmed : DEVIN_DEFAULT_CLIENT_VERSION;
}

function envValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = environment[name];
  if (direct !== undefined) return direct.trim() || undefined;
  if (platform !== "win32") return undefined;
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === target && value !== undefined) {
      return value.trim() || undefined;
    }
  }
  return undefined;
}

function expandLeadingTilde(value: string, home: string, path: Path.Path): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2));
  }
  return value;
}

const resolveDevinCredentialsPath = Effect.fn("resolveDevinCredentialsPath")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostHome = yield* HostProcess.HomeDirectory;
  if (platform === "win32") {
    const home =
      envValue(environment, "USERPROFILE", platform) ||
      envValue(environment, "HOME", platform) ||
      hostHome;
    const appData = envValue(environment, "APPDATA", platform);
    const dataHome = appData
      ? expandLeadingTilde(appData, home, path)
      : path.join(home, "AppData", "Roaming");
    return path.join(dataHome, "devin", "credentials.toml");
  }
  const home =
    envValue(environment, "HOME", platform) ||
    envValue(environment, "USERPROFILE", platform) ||
    hostHome;
  const xdgDataHome = envValue(environment, "XDG_DATA_HOME", platform);
  const dataHome = xdgDataHome
    ? expandLeadingTilde(xdgDataHome, home, path)
    : path.join(home, ".local", "share");
  return path.join(dataHome, "devin", "credentials.toml");
});

type StringToken = { readonly value: string; readonly next: number };

function skipInlineWs(line: string, start: number): number {
  let pos = start;
  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) pos += 1;
  return pos;
}

function readTomlBasicString(line: string, start: number): StringToken | null {
  if (line.startsWith('"""', start)) return null;
  let pos = start + 1;
  let out = "";
  while (pos < line.length) {
    const ch = line[pos]!;
    if (ch === '"') return { value: out, next: pos + 1 };
    if (ch === "\\") {
      pos += 1;
      if (pos >= line.length) return null;
      const esc = line[pos]!;
      pos += 1;
      switch (esc) {
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "u":
        case "U": {
          const digits = esc === "u" ? 4 : 8;
          const hex = line.slice(pos, pos + digits);
          if (hex.length !== digits || !HEX_RE.test(hex)) return null;
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
          out += String.fromCodePoint(codePoint);
          pos += digits;
          break;
        }
        default:
          return null;
      }
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code === 0x7f || (code < 0x20 && code !== 0x09)) return null;
    out += ch;
    pos += 1;
  }
  return null;
}

function readTomlLiteralString(line: string, start: number): StringToken | null {
  if (line.startsWith("'''", start)) return null;
  let pos = start + 1;
  while (pos < line.length) {
    const ch = line[pos]!;
    if (ch === "'") return { value: line.slice(start + 1, pos), next: pos + 1 };
    const code = ch.charCodeAt(0);
    if (code === 0x7f || (code < 0x20 && code !== 0x09)) return null;
    pos += 1;
  }
  return null;
}

function readTomlString(line: string, start: number): StringToken | null {
  if (line[start] === '"') return readTomlBasicString(line, start);
  if (line[start] === "'") return readTomlLiteralString(line, start);
  return null;
}

function readTomlKey(line: string, start: number): StringToken | null {
  const quoted = readTomlString(line, start);
  if (quoted !== null) return quoted;
  let pos = start;
  while (pos < line.length && BARE_TOML_KEY_CHAR_RE.test(line[pos]!)) pos += 1;
  return pos > start ? { value: line.slice(start, pos), next: pos } : null;
}

// Devin CLI credentials.toml is a flat string map; reject complex TOML syntax safely.
export function parseDevinCredentialsToml(contents: string):
  | {
      readonly ok: true;
      readonly windsurfApiKey: string | undefined;
      readonly customOrigin: string | undefined;
    }
  | { readonly ok: false } {
  const src = contents.startsWith("\uFEFF") ? contents.slice(1) : contents;
  const seenKeys = new Set<string>();
  let windsurfApiKey: string | undefined;
  let customOrigin: string | undefined;

  for (const rawLine of src.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let pos = skipInlineWs(line, 0);
    if (pos >= line.length || line[pos] === "#") continue;

    const key = readTomlKey(line, pos);
    if (key === null) return { ok: false };
    pos = skipInlineWs(line, key.next);
    if (line[pos] !== "=") return { ok: false };
    pos = skipInlineWs(line, pos + 1);

    const value = readTomlString(line, pos);
    if (value === null) return { ok: false };
    pos = skipInlineWs(line, value.next);
    if (pos < line.length && line[pos] !== "#") return { ok: false };

    if (seenKeys.has(key.value)) return { ok: false };
    seenKeys.add(key.value);

    if (key.value === "windsurf_api_key") {
      windsurfApiKey = value.value;
    } else if (TOML_QUOTA_ORIGIN_KEYS.has(key.value)) {
      const trimmedOrigin = value.value.trim();
      if (trimmedOrigin.length > 0 && !isAllowedDevinPlanOrigin(trimmedOrigin)) {
        customOrigin = trimmedOrigin;
      }
    }
  }

  return { ok: true, windsurfApiKey, customOrigin };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalObject(value: unknown): Parsed<Record<string, unknown> | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  return isPlainObject(value) ? { ok: true, value } : { ok: false };
}

function readOptionalHideDailyQuota(
  planInfo: Record<string, unknown> | undefined,
): Parsed<boolean> {
  const raw = planInfo?.["hideDailyQuota"];
  if (raw === undefined || raw === null) return { ok: true, value: false };
  return typeof raw === "boolean" ? { ok: true, value: raw } : { ok: false };
}

function decodeRemainingPercent(raw: unknown): Parsed<number | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 100) {
    return { ok: false };
  }
  return { ok: true, value: raw };
}

function decodeResetUnixSeconds(raw: unknown): Parsed<string | undefined> {
  if (raw === undefined || raw === null || raw === 0 || raw === "0") {
    return { ok: true, value: undefined };
  }
  let seconds: number;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) return { ok: false };
    seconds = raw;
  } else if (typeof raw === "string") {
    if (!UNSIGNED_INT_RE.test(raw)) return { ok: false };
    seconds = Number(raw);
    if (!Number.isSafeInteger(seconds)) return { ok: false };
  } else {
    return { ok: false };
  }
  if (seconds < MIN_RESET_UNIX_SECONDS || seconds > MAX_RESET_UNIX_SECONDS) {
    return { ok: false };
  }
  const dt = DateTime.make(seconds * 1_000);
  return Option.isSome(dt) ? { ok: true, value: DateTime.formatIso(dt.value) } : { ok: false };
}

function remainingToUsedPercent(remainingPercent: number): number {
  const used = Math.round((100 - remainingPercent) * 1_000) / 1_000;
  return used === 0 ? 0 : used;
}

function decodeQuotaWindow(input: {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly windowDurationMins: number;
  readonly rawRemainingPercent: unknown;
  readonly rawResetAtUnix: unknown;
}): Parsed<ServerProviderUsageWindow | undefined> {
  const remaining = decodeRemainingPercent(input.rawRemainingPercent);
  const reset = decodeResetUnixSeconds(input.rawResetAtUnix);
  if (!remaining.ok || !reset.ok) return { ok: false };
  if (remaining.value === undefined) {
    // Proto3 omits default zero when exhausted; only infer 100% used with a valid reset.
    if (reset.value === undefined) return { ok: true, value: undefined };
    return {
      ok: true,
      value: {
        id: input.id,
        kind: input.kind,
        label: input.label,
        usedPercent: 100,
        resetsAt: reset.value,
        windowDurationMins: input.windowDurationMins,
      },
    };
  }
  return {
    ok: true,
    value: {
      id: input.id,
      kind: input.kind,
      label: input.label,
      usedPercent: remainingToUsedPercent(remaining.value),
      ...(reset.value === undefined ? {} : { resetsAt: reset.value }),
      windowDurationMins: input.windowDurationMins,
    },
  };
}

export function decodeDevinPlanUsageResponse(
  payload: unknown,
):
  | { readonly ok: true; readonly windows: ReadonlyArray<ServerProviderUsageWindow> }
  | { readonly ok: false } {
  if (!isPlainObject(payload)) return { ok: false };
  const rootPlanInfo = readOptionalObject(payload["planInfo"]);
  const userStatus = readOptionalObject(payload["userStatus"]);
  if (!rootPlanInfo.ok || !userStatus.ok) return { ok: false };

  const userPlanInfo = readOptionalObject(userStatus.value?.["planInfo"]);
  const planStatus = readOptionalObject(userStatus.value?.["planStatus"]);
  if (!userPlanInfo.ok || !planStatus.ok) return { ok: false };

  const statusPlanInfo = readOptionalObject(planStatus.value?.["planInfo"]);
  if (!statusPlanInfo.ok) return { ok: false };

  const hideRoot = readOptionalHideDailyQuota(rootPlanInfo.value);
  const hideUser = readOptionalHideDailyQuota(userPlanInfo.value);
  const hideStatus = readOptionalHideDailyQuota(statusPlanInfo.value);
  if (!hideRoot.ok || !hideUser.ok || !hideStatus.ok) return { ok: false };
  const hideDailyQuota = hideRoot.value || hideUser.value || hideStatus.value;

  if (planStatus.value === undefined) {
    return { ok: true, windows: [] };
  }

  const windows: ServerProviderUsageWindow[] = [];
  if (!hideDailyQuota) {
    const daily = decodeQuotaWindow({
      id: DEVIN_DAILY_QUOTA_WINDOW_ID,
      kind: "session",
      label: "Daily",
      windowDurationMins: DEVIN_DAILY_WINDOW_DURATION_MINS,
      rawRemainingPercent: planStatus.value["dailyQuotaRemainingPercent"],
      rawResetAtUnix: planStatus.value["dailyQuotaResetAtUnix"],
    });
    if (!daily.ok) return { ok: false };
    if (daily.value !== undefined) windows.push(daily.value);
  }

  const weekly = decodeQuotaWindow({
    id: DEVIN_WEEKLY_QUOTA_WINDOW_ID,
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: DEVIN_WEEKLY_WINDOW_DURATION_MINS,
    rawRemainingPercent: planStatus.value["weeklyQuotaRemainingPercent"],
    rawResetAtUnix: planStatus.value["weeklyQuotaResetAtUnix"],
  });
  if (!weekly.ok) return { ok: false };
  if (weekly.value !== undefined) windows.push(weekly.value);

  return { ok: true, windows };
}

function isConnectAuthErrorPayload(payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  const code = payload["code"];
  return code === "unauthenticated" || code === "permission_denied";
}

function withFingerprint(
  limits: ServerProviderUsageLimits,
  credentialFingerprint: string | undefined,
): ServerProviderUsageLimits {
  return credentialFingerprint === undefined ? limits : { ...limits, credentialFingerprint };
}

export function resolveDevinPlanUsageLimits(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly result: DevinPlanUsageResult;
}): { readonly usageLimits: ServerProviderUsageLimits; readonly authChanged: boolean } {
  const { previous, result } = input;
  const previousFingerprint = previous?.credentialFingerprint;
  const authChanged =
    result.status === "unauthorized" ||
    (previousFingerprint !== undefined && previousFingerprint !== result.credentialFingerprint);
  if (
    result.status === "failed" &&
    !authChanged &&
    previous !== undefined &&
    !previous.unavailable &&
    previousFingerprint !== undefined &&
    result.credentialFingerprint === previousFingerprint
  ) {
    return { usageLimits: previous, authChanged: false };
  }
  return { usageLimits: result.usageLimits, authChanged };
}

const readCredentialsFile = Effect.fn("readDevinCredentialsFile")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const credentialsPath = yield* resolveDevinCredentialsPath(environment);
  const statResult = yield* Effect.result(fs.stat(credentialsPath));
  if (Result.isFailure(statResult)) {
    const error = statResult.failure;
    return error._tag === "PlatformError" && error.reason._tag === "NotFound"
      ? ({ status: "not_found" } as const)
      : ({ status: "error" } as const);
  }
  if (
    statResult.success.type !== "File" ||
    Number(statResult.success.size) > MAX_CREDENTIALS_FILE_BYTES
  ) {
    return { status: "error" } as const;
  }
  const readResult = yield* Effect.result(fs.readFileString(credentialsPath));
  if (Result.isFailure(readResult)) {
    const error = readResult.failure;
    return error._tag === "PlatformError" && error.reason._tag === "NotFound"
      ? ({ status: "not_found" } as const)
      : ({ status: "error" } as const);
  }
  if (TEXT_ENCODER.encode(readResult.success).byteLength > MAX_CREDENTIALS_FILE_BYTES) {
    return { status: "error" } as const;
  }
  return { status: "ok", contents: readResult.success } as const;
});

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const readBoundedJson = Effect.fn("readDevinBoundedJson")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const headerLength = response.headers["content-length"];
  if (headerLength !== undefined) {
    const parsedLength = Number(headerLength);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_RESPONSE_BODY_BYTES) {
      return Option.none<unknown>();
    }
  }
  const textResult = yield* Effect.result(response.text);
  if (Result.isFailure(textResult)) return Option.none<unknown>();
  if (TEXT_ENCODER.encode(textResult.success).byteLength > MAX_RESPONSE_BODY_BYTES) {
    return Option.none<unknown>();
  }
  return decodeUnknownJson(textResult.success);
});

export const readDevinPlanUsage = Effect.fn("readDevinPlanUsage")(function* (
  input: ReadDevinPlanUsageInput,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const platform = yield* HostProcess.Platform;

  const unavailable = (
    reason: DevinPlanUsageUnavailableReason,
    credentialFingerprint: string | undefined = undefined,
  ): DevinPlanUsageResult => ({
    status: "unavailable",
    reason,
    credentialFingerprint,
    usageLimits: withFingerprint(
      makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
      credentialFingerprint,
    ),
  });

  const failed = (
    reason: DevinPlanUsageFailureReason,
    credentialFingerprint: string | undefined,
  ): DevinPlanUsageResult => ({
    status: "failed",
    reason,
    credentialFingerprint,
    usageLimits: withFingerprint(
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: DEVIN_PROBE_FAILED_MESSAGE,
      }),
      credentialFingerprint,
    ),
  });

  const unauthorized = (credentialFingerprint: string): DevinPlanUsageResult => ({
    status: "unauthorized",
    credentialFingerprint,
    usageLimits: withFingerprint(
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: DEVIN_AUTH_FAILED_MESSAGE,
      }),
      credentialFingerprint,
    ),
  });

  if (input.apiOrigin !== undefined && input.apiOrigin.trim().length > 0) {
    if (!isAllowedDevinPlanOrigin(input.apiOrigin)) {
      return unavailable("unsupported_origin");
    }
  }
  for (const name of QUOTA_ORIGIN_ENV_VARS) {
    const configuredOrigin = envValue(input.environment, name, platform);
    if (configuredOrigin !== undefined && !isAllowedDevinPlanOrigin(configuredOrigin)) {
      return unavailable("unsupported_origin");
    }
  }

  // Track fingerprint once the active account is established so timeout before read clears stale bars.
  let credentialFingerprint: string | undefined;
  const timed = yield* Effect.gen(function* () {
    let apiKey = envValue(input.environment, "WINDSURF_API_KEY", platform);
    if (apiKey !== undefined) {
      if (!isValidDevinApiKey(apiKey)) {
        return unavailable("invalid_credentials");
      }
    } else {
      const fileResult = yield* readCredentialsFile(input.environment);
      if (fileResult.status === "not_found") return unavailable("no_credentials");
      if (fileResult.status === "error") return failed("credential_read_error", undefined);
      const parsed = parseDevinCredentialsToml(fileResult.contents);
      if (!parsed.ok) return failed("credential_read_error", undefined);
      if (parsed.customOrigin !== undefined) return unavailable("unsupported_origin");
      const tomlKey = parsed.windsurfApiKey?.trim();
      if (!tomlKey) return unavailable("no_credentials");
      if (!isValidDevinApiKey(tomlKey)) return unavailable("invalid_credentials");
      apiKey = tomlKey;
    }

    const digest = yield* Digest.Digest;
    const fingerprint = yield* digest
      .digest(Digest.sha256, TEXT_ENCODER.encode(`devin-plan\0${apiKey}`))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    credentialFingerprint = fingerprint;

    const client = yield* HttpClient.HttpClient;
    const clientVersion = normalizeClientVersion(input.clientVersion);
    const request = HttpClientRequest.post(DEVIN_PLAN_USAGE_URL).pipe(
      HttpClientRequest.setHeaders({ "connect-protocol-version": "1" }),
      HttpClientRequest.bodyJsonUnsafe({
        metadata: {
          apiKey,
          ideName: "devin",
          ideVersion: clientVersion,
          extensionName: "devin",
          extensionVersion: clientVersion,
        },
      }),
    );

    const responseResult = yield* Effect.result(
      client
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        ),
    );
    if (Result.isFailure(responseResult)) {
      return failed("network_error", fingerprint);
    }
    const response = responseResult.success;
    if (response.status >= 300 && response.status < 400) {
      return failed("redirect_rejected", fingerprint);
    }
    if (response.status === 401 || response.status === 403) {
      return unauthorized(fingerprint);
    }
    if (response.status < 200 || response.status >= 300) {
      const errorBody = Option.getOrUndefined(yield* readBoundedJson(response));
      return isConnectAuthErrorPayload(errorBody)
        ? unauthorized(fingerprint)
        : failed("http_error", fingerprint);
    }
    const body = yield* readBoundedJson(response);
    if (Option.isNone(body)) {
      return failed("invalid_response", fingerprint);
    }
    const decoded = decodeDevinPlanUsageResponse(body.value);
    if (!decoded.ok) {
      return failed("invalid_response", fingerprint);
    }
    if (decoded.windows.length === 0) {
      return unavailable("no_plan_quota", fingerprint);
    }
    return {
      status: "ok",
      credentialFingerprint: fingerprint,
      usageLimits: withFingerprint(
        makeUsageLimits({ checkedAt, windows: decoded.windows }),
        fingerprint,
      ),
    } satisfies DevinPlanUsageResult;
  }).pipe(Effect.timeoutOption(input.timeout ?? DEVIN_PLAN_USAGE_TIMEOUT));

  return Option.isSome(timed) ? timed.value : failed("timeout", credentialFingerprint);
});
