import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import { ServerProviderUsageLimits } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  DEVIN_DAILY_QUOTA_WINDOW_ID,
  DEVIN_DAILY_WINDOW_DURATION_MINS,
  DEVIN_PLAN_USAGE_ORIGIN,
  DEVIN_PLAN_USAGE_URL,
  DEVIN_WEEKLY_QUOTA_WINDOW_ID,
  DEVIN_WEEKLY_WINDOW_DURATION_MINS,
  decodeDevinPlanUsageResponse,
  isAllowedDevinPlanOrigin,
  parseDevinCredentialsToml,
  readDevinPlanUsage,
  resolveDevinPlanUsageLimits,
  type ReadDevinPlanUsageInput,
} from "./devinPlanUsage.ts";

const decodeUsageLimits = Schema.decodeUnknownSync(ServerProviderUsageLimits);

const FOUR_FIELD_CLI_TOML = [
  'windsurf_api_key = "sk-ws-synthetic-cli-key"',
  'api_server_url = "https://server.codeium.com/"',
  'devin_webapp_host = "https://app.devin.ai/"',
  'devin_api_url = "https://api.devin.ai/"',
  "",
].join("\n");

class FakeNetworkError extends Schema.TaggedError<
  FakeNetworkError,
  { readonly brand: unique symbol }
>()("FakeNetworkError", {
  message: Schema.String,
}) {}

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly bodyText: string;
  readonly redirect: RequestInit["redirect"];
  readonly tracerPropagationEnabled: boolean | undefined;
  readonly signal: AbortSignal;
}

type FakeFileEntry =
  | string
  | "NotFound"
  | "PermissionDenied"
  | { readonly sizeBytes: number; readonly content?: string }
  | { readonly effect: Effect.Effect<string, PlatformError.PlatformError> };

function makeFakeStat(sizeBytes: number): FileSystem.File.Info {
  return {
    type: "File",
    mtime: Option.none(),
    atime: Option.none(),
    birthtime: Option.none(),
    dev: 0n,
    ino: Option.none(),
    mode: 0o600,
    nlink: Option.none(),
    uid: Option.none(),
    gid: Option.none(),
    rdev: Option.none(),
    size: BigInt(sizeBytes) as FileSystem.File.Info["size"],
    blksize: Option.none(),
    blocks: Option.none(),
  };
}

function makeFakeFs(files: Readonly<Record<string, FakeFileEntry>>, reads: string[] = []) {
  const fsError = (tag: "NotFound" | "PermissionDenied", method: string, filePath: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: tag,
        module: "FileSystem",
        method,
        pathOrDescriptor: filePath,
      }),
    );
  return FileSystem.makeNoop({
    stat: (filePath) => {
      const entry = files[filePath];
      if (entry === undefined || entry === "NotFound") return fsError("NotFound", "stat", filePath);
      if (entry === "PermissionDenied") return fsError("PermissionDenied", "stat", filePath);
      if (typeof entry === "string") {
        return Effect.succeed(makeFakeStat(Buffer.byteLength(entry, "utf8")));
      }
      if ("sizeBytes" in entry) return Effect.succeed(makeFakeStat(entry.sizeBytes));
      return Effect.succeed(makeFakeStat(64));
    },
    readFileString: (filePath) => {
      reads.push(filePath);
      const entry = files[filePath];
      if (entry === undefined || entry === "NotFound") {
        return fsError("NotFound", "readFileString", filePath);
      }
      if (entry === "PermissionDenied")
        return fsError("PermissionDenied", "readFileString", filePath);
      if (typeof entry === "string") return Effect.succeed(entry);
      if ("effect" in entry) return entry.effect;
      return Effect.succeed(entry.content ?? "");
    },
  });
}

function makeFakeHttp(
  handler: (captured: CapturedRequest) => Effect.Effect<Response, FakeNetworkError> | Response,
  requests: CapturedRequest[] = [],
) {
  return HttpClient.make((request, url, signal, fiber) => {
    const init = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit);
    const tracerPropagationEnabled = Context.getOrUndefined(
      fiber.context,
      HttpClient.TracerPropagationEnabled,
    );
    const bodyText =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
    const captured: CapturedRequest = {
      url: url.toString(),
      method: request.method,
      headers: new Headers(request.headers),
      bodyText,
      redirect: init?.redirect,
      tracerPropagationEnabled,
      signal,
    };
    requests.push(captured);
    const result = handler(captured);
    const effect = Effect.isEffect(result) ? result : Effect.succeed(result);
    return effect.pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      Effect.mapError(
        (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      ),
    );
  });
}

function runRead(
  input: ReadDevinPlanUsageInput,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly homeDirectory?: string;
    readonly files?: Readonly<Record<string, FakeFileEntry>>;
    readonly fileReads?: string[];
    readonly requests?: CapturedRequest[];
    readonly http?: (
      captured: CapturedRequest,
    ) => Effect.Effect<Response, FakeNetworkError> | Response;
  } = {},
) {
  const platform = options.platform ?? "linux";
  const pathLayer = platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix;
  const fs = makeFakeFs(options.files ?? {}, options.fileReads);
  const http = makeFakeHttp(
    options.http ?? (() => Response.json({ userStatus: { planStatus: {} } })),
    options.requests,
  );
  return readDevinPlanUsage(input).pipe(
    Effect.provide(Layer.mergeAll(NodeCrypto.layer, pathLayer)),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(
      HostProcess.HomeDirectory,
      options.homeDirectory ?? (platform === "win32" ? "C:\\Users\\host" : "/home/host"),
    ),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(HttpClient.HttpClient, http),
  );
}

describe("isAllowedDevinPlanOrigin", () => {
  it.each([
    [DEVIN_PLAN_USAGE_ORIGIN, true],
    ["https://server.codeium.com/", true],
    ["https://SERVER.CODEIUM.COM", true],
    ["http://server.codeium.com", false],
    ["https://server.codeium.com:8443", false],
    ["https://server.codeium.com/custom", false],
    ["https://server.codeium.com?foo=bar", false],
    ["https://server.codeium.com#hash", false],
    ["https://user:pass@server.codeium.com", false],
    ["https://evil.server.codeium.com", false],
    ["https://example.com", false],
    ["not-a-url", false],
  ] as const)("validates %s -> %s", (origin, expected) => {
    expect(isAllowedDevinPlanOrigin(origin)).toBe(expected);
  });
});

describe("parseDevinCredentialsToml", () => {
  it("parses the four-field CLI layout, quoted # values, comments, BOM, and escapes", () => {
    expect(parseDevinCredentialsToml(FOUR_FIELD_CLI_TOML)).toEqual({
      ok: true,
      windsurfApiKey: "sk-ws-synthetic-cli-key",
      customOrigin: undefined,
    });

    const escaped = parseDevinCredentialsToml(
      `\uFEFF# header\r\n"windsurf_api_key" = "sk-ws-a\\u002d\\"b\\"\\\\#notcomment" # trailing\r\napi_server_url = 'https://custom.internal#frag'\r\n`,
    );
    expect(escaped).toEqual({
      ok: true,
      windsurfApiKey: 'sk-ws-a-"b"\\#notcomment',
      customOrigin: "https://custom.internal#frag",
    });

    const literal = parseDevinCredentialsToml(`'windsurf_api_key' = 'sk-ws-literal#value'\n`);
    expect(literal).toEqual({
      ok: true,
      windsurfApiKey: "sk-ws-literal#value",
      customOrigin: undefined,
    });
  });

  it.each([
    ["table header", `[profile]\nwindsurf_api_key = "sk-ws-1"\n`],
    ["array of tables", `[[profile]]\nwindsurf_api_key = "sk-ws-1"\n`],
    ["dotted key", `nested.windsurf_api_key = "sk-ws-1"\n`],
    ["multiline basic string", `notes = """\nhello\n"""\n`],
    ["multiline literal string", `notes = '''\nhello\n'''\n`],
    ["array value", `items = ["a", "b"]\n`],
    ["inline table", `meta = { a = "b" }\n`],
    ["non-string value", `windsurf_api_key = 12345\n`],
    ["unclosed string", `windsurf_api_key = "unclosed`],
    ["invalid escape", `windsurf_api_key = "bad\\qescape"\n`],
    ["duplicate key", `windsurf_api_key = "a"\nwindsurf_api_key = "b"\n`],
    ["trailing tokens", `windsurf_api_key = "ok" trailing\n`],
  ] as const)("fails closed on unsupported or malformed TOML: %s", (_label, source) => {
    expect(parseDevinCredentialsToml(source)).toEqual({ ok: false });
  });
});

describe("decodeDevinPlanUsageResponse", () => {
  const dailyResetUnix = 1_797_206_400; // 2026-12-14T00:00:00.000Z
  const weeklyResetUnix = 1_797_638_400; // 2026-12-19T00:00:00.000Z

  it("converts partial and zero remaining percentages and decimal-string timestamps", () => {
    const decoded = decodeDevinPlanUsageResponse({
      userStatus: {
        email: "private@example.com",
        name: "Private User",
        planStatus: {
          dailyQuotaRemainingPercent: 67.2,
          dailyQuotaResetAtUnix: String(dailyResetUnix),
          weeklyQuotaRemainingPercent: 100,
          weeklyQuotaResetAtUnix: weeklyResetUnix,
          availablePromptCredits: 999,
        },
      },
    });
    expect(decoded).toEqual({
      ok: true,
      windows: [
        {
          id: DEVIN_DAILY_QUOTA_WINDOW_ID,
          kind: "session",
          label: "Daily",
          usedPercent: 32.8,
          resetsAt: "2026-12-14T00:00:00.000Z",
          windowDurationMins: DEVIN_DAILY_WINDOW_DURATION_MINS,
        },
        {
          id: DEVIN_WEEKLY_QUOTA_WINDOW_ID,
          kind: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetsAt: "2026-12-19T00:00:00.000Z",
          windowDurationMins: DEVIN_WEEKLY_WINDOW_DURATION_MINS,
        },
      ],
    });
  });

  it("infers 100% used when protobuf omits zero remaining percent on a valid reset", () => {
    const decoded = decodeDevinPlanUsageResponse({
      userStatus: {
        planStatus: {
          dailyQuotaResetAtUnix: String(dailyResetUnix),
          weeklyQuotaRemainingPercent: 0,
          weeklyQuotaResetAtUnix: "0",
        },
      },
    });
    expect(decoded).toEqual({
      ok: true,
      windows: [
        {
          id: DEVIN_DAILY_QUOTA_WINDOW_ID,
          kind: "session",
          label: "Daily",
          usedPercent: 100,
          resetsAt: "2026-12-14T00:00:00.000Z",
          windowDurationMins: DEVIN_DAILY_WINDOW_DURATION_MINS,
        },
        {
          id: DEVIN_WEEKLY_QUOTA_WINDOW_ID,
          kind: "weekly",
          label: "Weekly",
          usedPercent: 100,
          windowDurationMins: DEVIN_WEEKLY_WINDOW_DURATION_MINS,
        },
      ],
    });
  });

  it("does not invent windows when percent is absent and reset is missing or zero", () => {
    const decoded = decodeDevinPlanUsageResponse({
      userStatus: {
        planStatus: {
          dailyQuotaResetAtUnix: "0",
          weeklyQuotaResetAtUnix: 0,
        },
      },
    });
    expect(decoded).toEqual({ ok: true, windows: [] });
  });

  it.each([
    {
      name: "root planInfo.hideDailyQuota",
      payload: {
        planInfo: { hideDailyQuota: true },
        userStatus: {
          planStatus: {
            dailyQuotaRemainingPercent: 50,
            dailyQuotaResetAtUnix: String(dailyResetUnix),
            weeklyQuotaRemainingPercent: 25,
            weeklyQuotaResetAtUnix: String(weeklyResetUnix),
          },
        },
      },
    },
    {
      name: "planStatus.planInfo.hideDailyQuota",
      payload: {
        userStatus: {
          planStatus: {
            planInfo: { hideDailyQuota: true },
            dailyQuotaResetAtUnix: String(dailyResetUnix),
            weeklyQuotaRemainingPercent: 25,
            weeklyQuotaResetAtUnix: String(weeklyResetUnix),
          },
        },
      },
    },
  ])("hides daily window when $name is true", ({ payload }) => {
    const decoded = decodeDevinPlanUsageResponse(payload);
    expect(decoded).toEqual({
      ok: true,
      windows: [
        {
          id: DEVIN_WEEKLY_QUOTA_WINDOW_ID,
          kind: "weekly",
          label: "Weekly",
          usedPercent: 75,
          resetsAt: "2026-12-19T00:00:00.000Z",
          windowDurationMins: DEVIN_WEEKLY_WINDOW_DURATION_MINS,
        },
      ],
    });
  });

  it.each([
    ["null root", null],
    ["array root", []],
    ["negative percent", { userStatus: { planStatus: { dailyQuotaRemainingPercent: -1 } } }],
    ["percent over 100", { userStatus: { planStatus: { weeklyQuotaRemainingPercent: 100.5 } } }],
    ["string percent", { userStatus: { planStatus: { dailyQuotaRemainingPercent: "50" } } }],
    ["NaN percent", { userStatus: { planStatus: { dailyQuotaRemainingPercent: Number.NaN } } }],
    ["negative timestamp", { userStatus: { planStatus: { dailyQuotaResetAtUnix: -5 } } }],
    ["non-numeric timestamp", { userStatus: { planStatus: { dailyQuotaResetAtUnix: "soon" } } }],
    [
      "millisecond timestamp",
      { userStatus: { planStatus: { weeklyQuotaResetAtUnix: "1797638400000" } } },
    ],
    [
      "fractional timestamp",
      { userStatus: { planStatus: { weeklyQuotaResetAtUnix: 1797638400.5 } } },
    ],
    ["too-old timestamp", { userStatus: { planStatus: { dailyQuotaResetAtUnix: 123 } } }],
    ["non-boolean hideDailyQuota", { planInfo: { hideDailyQuota: "yes" } }],
  ] as const)("rejects invalid payload: %s", (_label, payload) => {
    expect(decodeDevinPlanUsageResponse(payload)).toEqual({ ok: false });
  });
});

describe("readDevinPlanUsage", () => {
  const dailyResetUnix = "1797206400";
  const weeklyResetUnix = "1797638400";

  it.effect(
    "reads four-field CLI credentials.toml with DEVIN_API_URL separate, disables redirects and tracing, and decodes live-shaped quota",
    () =>
      Effect.gen(function* () {
        const requests: CapturedRequest[] = [];
        const fileReads: string[] = [];
        const credPath = "C:\\Isolated\\Roaming\\devin\\credentials.toml";
        const result = yield* runRead(
          {
            environment: {
              APPDATA: "C:\\Isolated\\Roaming",
              DEVIN_API_URL: "https://api.devin.ai/",
              CODEIUM_API_SERVER_URL: "https://server.codeium.com/",
            },
            apiOrigin: DEVIN_PLAN_USAGE_ORIGIN,
            clientVersion: "2.3.4",
          },
          {
            platform: "win32",
            fileReads,
            requests,
            files: { [credPath]: FOUR_FIELD_CLI_TOML },
            http: () =>
              Response.json({
                userStatus: {
                  email: "secret-user@example.com",
                  planStatus: {
                    dailyQuotaRemainingPercent: 80,
                    dailyQuotaResetAtUnix: dailyResetUnix,
                    weeklyQuotaResetAtUnix: weeklyResetUnix,
                  },
                },
              }),
          },
        );

        expect(fileReads).toEqual([credPath]);
        expect(requests).toHaveLength(1);
        const [req] = requests;
        expect(req?.method).toBe("POST");
        expect(req?.url).toBe(DEVIN_PLAN_USAGE_URL);
        expect(req?.redirect).toBe("error");
        expect(req?.tracerPropagationEnabled).toBe(false);
        expect(req?.headers.get("connect-protocol-version")).toBe("1");
        expect(req?.headers.get("content-type")).toContain("application/json");
        expect(JSON.parse(req!.bodyText)).toEqual({
          metadata: {
            apiKey: "sk-ws-synthetic-cli-key",
            ideName: "devin",
            ideVersion: "2.3.4",
            extensionName: "devin",
            extensionVersion: "2.3.4",
          },
        });

        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(result.usageLimits.credentialFingerprint).toBe(result.credentialFingerprint);
        expect(result.usageLimits.resetCredits).toBeUndefined();
        expect(result.usageLimits.zeroSpendCap).toBeUndefined();
        expect(decodeUsageLimits(result.usageLimits).windows).toEqual([
          {
            id: DEVIN_DAILY_QUOTA_WINDOW_ID,
            kind: "session",
            label: "Daily",
            usedPercent: 20,
            resetsAt: "2026-12-14T00:00:00.000Z",
            windowDurationMins: DEVIN_DAILY_WINDOW_DURATION_MINS,
          },
          {
            id: DEVIN_WEEKLY_QUOTA_WINDOW_ID,
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: "2026-12-19T00:00:00.000Z",
            windowDurationMins: DEVIN_WEEKLY_WINDOW_DURATION_MINS,
          },
        ]);
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain("sk-ws-synthetic-cli-key");
        expect(serialized).not.toContain("secret-user@example.com");
      }),
  );

  it.effect(
    "prefers instance WINDSURF_API_KEY over disk and falls back to static semver metadata",
    () =>
      Effect.gen(function* () {
        const fileReads: string[] = [];
        const requests: CapturedRequest[] = [];
        const secretKey = "sk-ws-instance-secret-key";
        const result = yield* runRead(
          {
            environment: { Windsurf_Api_Key: `  ${secretKey}  ` },
            clientVersion: "dev-build",
          },
          {
            platform: "win32",
            fileReads,
            requests,
            http: () =>
              Response.json({
                userStatus: {
                  planStatus: {
                    planInfo: { hideDailyQuota: true },
                    dailyQuotaRemainingPercent: -1,
                    weeklyQuotaRemainingPercent: 30,
                  },
                },
              }),
          },
        );
        expect(fileReads).toEqual([]);
        expect(requests).toHaveLength(1);
        const body = JSON.parse(requests[0]!.bodyText) as {
          metadata: { apiKey: string; ideVersion: string; extensionVersion: string };
        };
        expect(body.metadata.apiKey).toBe(secretKey);
        expect(body.metadata.ideVersion).toMatch(/^\d+\.\d+\.\d+$/);
        expect(body.metadata.extensionVersion).toBe(body.metadata.ideVersion);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.usageLimits.windows).toEqual([
            {
              id: DEVIN_WEEKLY_QUOTA_WINDOW_ID,
              kind: "weekly",
              label: "Weekly",
              usedPercent: 70,
              windowDurationMins: DEVIN_WEEKLY_WINDOW_DURATION_MINS,
            },
          ]);
        }
        expect(JSON.stringify(result)).not.toContain(secretKey);
      }),
  );

  it.effect.each([
    {
      label: "Windows Roaming APPDATA",
      platform: "win32" as const,
      environment: { APPDATA: "C:\\Isolated\\Roaming" },
      expectedPath: "C:\\Isolated\\Roaming\\devin\\credentials.toml",
    },
    {
      label: "Windows USERPROFILE fallback",
      platform: "win32" as const,
      environment: { USERPROFILE: "C:\\Isolated\\User" },
      expectedPath: "C:\\Isolated\\User\\AppData\\Roaming\\devin\\credentials.toml",
    },
    {
      label: "Linux XDG_DATA_HOME",
      platform: "linux" as const,
      environment: { XDG_DATA_HOME: "/isolated/xdg", HOME: "/isolated/home" },
      expectedPath: "/isolated/xdg/devin/credentials.toml",
    },
    {
      label: "macOS HOME ~/.local/share fallback",
      platform: "darwin" as const,
      environment: { HOME: "/isolated/mac-home" },
      expectedPath: "/isolated/mac-home/.local/share/devin/credentials.toml",
    },
  ])("reads credentials.toml from $label", ({ platform, environment, expectedPath }) =>
    Effect.gen(function* () {
      const fileReads: string[] = [];
      const requests: CapturedRequest[] = [];
      const result = yield* runRead(
        { environment },
        {
          platform,
          fileReads,
          requests,
          files: { [expectedPath]: FOUR_FIELD_CLI_TOML },
          http: () =>
            Response.json({
              userStatus: { planStatus: { weeklyQuotaRemainingPercent: 50 } },
            }),
        },
      );
      expect(fileReads).toEqual([expectedPath]);
      expect(requests).toHaveLength(1);
      expect(result.status).toBe("ok");
    }),
  );

  it.effect(
    "returns unavailable without HTTP request when credentials are missing or invalid",
    () =>
      Effect.gen(function* () {
        const requests: CapturedRequest[] = [];
        const missing = yield* runRead({ environment: { HOME: "/isolated/empty" } }, { requests });
        expect(missing.status).toBe("unavailable");
        if (missing.status === "unavailable") {
          expect(missing.reason).toBe("no_credentials");
          expect(missing.credentialFingerprint).toBeUndefined();
          expect(missing.usageLimits.unavailable?.reason).toBe("unsupported");
        }

        const invalidEnv = yield* runRead(
          { environment: { WINDSURF_API_KEY: "bad key with spaces" } },
          { requests },
        );
        expect(invalidEnv.status).toBe("unavailable");
        if (invalidEnv.status === "unavailable") {
          expect(invalidEnv.reason).toBe("invalid_credentials");
          expect(invalidEnv.credentialFingerprint).toBeUndefined();
        }
        expect(requests).toEqual([]);
      }),
  );

  it.effect.each([
    {
      name: "explicit apiOrigin",
      input: {
        environment: { WINDSURF_API_KEY: "sk-ws-1" },
        apiOrigin: "https://enterprise.example.com",
      },
      files: {},
    },
    {
      name: "CODEIUM_API_SERVER_URL env var",
      input: {
        environment: {
          WINDSURF_API_KEY: "sk-ws-1",
          CODEIUM_API_SERVER_URL: "https://proxy.example.com",
        },
      },
      files: {},
    },
    {
      name: "WINDSURF_API_SERVER_URL env var with HTTP",
      input: {
        environment: {
          WINDSURF_API_KEY: "sk-ws-1",
          WINDSURF_API_SERVER_URL: "http://server.codeium.com",
        },
      },
      files: {},
    },
    {
      name: "credentials.toml api_server_url",
      input: { environment: { XDG_DATA_HOME: "/xdg" } },
      files: {
        "/xdg/devin/credentials.toml": `windsurf_api_key = "sk-ws-1"\napi_server_url = "https://custom.codeium.internal"\n`,
      },
    },
  ])("rejects custom quota origin ($name) with zero HTTP requests", ({ input, files }) =>
    Effect.gen(function* () {
      const requests: CapturedRequest[] = [];
      const result = yield* runRead(input, { files, requests });
      expect(requests).toEqual([]);
      expect(result.status).toBe("unavailable");
      if (result.status === "unavailable") {
        expect(result.reason).toBe("unsupported_origin");
        expect(result.credentialFingerprint).toBeUndefined();
        expect(result.usageLimits.unavailable?.reason).toBe("unsupported");
      }
    }),
  );

  it.effect.each([
    {
      name: "oversized credentials.toml",
      entry: { sizeBytes: 128 * 1024 } as FakeFileEntry,
      expectZeroReads: true,
    },
    {
      name: "malformed credentials.toml",
      entry: "windsurf_api_key = [broken" as FakeFileEntry,
      expectZeroReads: false,
    },
    {
      name: "unreadable credentials.toml",
      entry: "PermissionDenied" as FakeFileEntry,
      expectZeroReads: false,
    },
  ])("fails safely without fingerprint on $name", ({ entry, expectZeroReads }) =>
    Effect.gen(function* () {
      const fileReads: string[] = [];
      const requests: CapturedRequest[] = [];
      const result = yield* runRead(
        { environment: { XDG_DATA_HOME: "/xdg" } },
        { fileReads, requests, files: { "/xdg/devin/credentials.toml": entry } },
      );
      if (expectZeroReads) expect(fileReads).toEqual([]);
      expect(requests).toEqual([]);
      expect(result).toMatchObject({
        status: "failed",
        reason: "credential_read_error",
        credentialFingerprint: undefined,
      });
    }),
  );

  it.effect.each([
    {
      name: "302 redirect",
      response: () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://attacker.example/steal" },
        }),
      expectedStatus: "failed" as const,
      expectedReason: "redirect_rejected",
      forbidden: "attacker.example",
    },
    {
      name: "HTTP 401 unauthorized",
      response: (secret: string) =>
        Response.json({ code: "unauthenticated", message: `bad ${secret}` }, { status: 401 }),
      expectedStatus: "unauthorized" as const,
      expectedReason: undefined,
      forbidden: "bad ",
    },
    {
      name: "Connect permission_denied",
      response: () =>
        Response.json(
          { code: "permission_denied", message: "secret error detail" },
          { status: 400 },
        ),
      expectedStatus: "unauthorized" as const,
      expectedReason: undefined,
      forbidden: "secret error detail",
    },
    {
      name: "empty plan quota",
      response: () => Response.json({ userStatus: { planStatus: {} } }),
      expectedStatus: "unavailable" as const,
      expectedReason: "no_plan_quota",
      forbidden: undefined,
    },
    {
      name: "oversized response body",
      response: () =>
        new Response("{}", { status: 200, headers: { "content-length": String(512 * 1024) } }),
      expectedStatus: "failed" as const,
      expectedReason: "invalid_response",
      forbidden: undefined,
    },
    {
      name: "malformed JSON body",
      response: () => new Response("{not-json", { status: 200 }),
      expectedStatus: "failed" as const,
      expectedReason: "invalid_response",
      forbidden: undefined,
    },
    {
      name: "HTTP 503 error",
      response: (secret: string) => new Response(`internal leak ${secret}`, { status: 503 }),
      expectedStatus: "failed" as const,
      expectedReason: "http_error",
      forbidden: "internal leak",
    },
  ])(
    "classifies $name without leaking secrets",
    ({ response, expectedStatus, expectedReason, forbidden }) =>
      Effect.gen(function* () {
        const secretKey = "sk-ws-error-check";
        const result = yield* runRead(
          { environment: { WINDSURF_API_KEY: secretKey } },
          { http: () => response(secretKey) },
        );
        expect(result.status).toBe(expectedStatus);
        expect(result.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
        if (expectedReason !== undefined && "reason" in result) {
          expect(result.reason).toBe(expectedReason);
        }
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain(secretKey);
        if (forbidden !== undefined) expect(serialized).not.toContain(forbidden);
      }),
  );

  it.effect(
    "enforces bounded timeout across credential read and HTTP and supports external cancellation",
    () =>
      Effect.gen(function* () {
        const fsReadStarted = yield* Deferred.make<void>();
        const fsTimeoutFiber = yield* runRead(
          { environment: { XDG_DATA_HOME: "/xdg" }, timeout: "5 seconds" },
          {
            files: {
              "/xdg/devin/credentials.toml": {
                effect: Deferred.succeed(fsReadStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                ),
              },
            },
          },
        ).pipe(Effect.forkChild);

        yield* Deferred.await(fsReadStarted);
        yield* TestClock.adjust("5 seconds");
        const fsTimedOut = yield* Fiber.join(fsTimeoutFiber);
        expect(fsTimedOut.status).toBe("failed");
        if (fsTimedOut.status === "failed") {
          expect(fsTimedOut.reason).toBe("timeout");
          expect(fsTimedOut.credentialFingerprint).toBeUndefined();
        }

        const started = yield* Deferred.make<AbortSignal>();
        const timeoutFiber = yield* runRead(
          { environment: { WINDSURF_API_KEY: "sk-ws-slow" }, timeout: "5 seconds" },
          {
            http: ({ signal }) =>
              Deferred.succeed(started, signal).pipe(Effect.andThen(Effect.never)),
          },
        ).pipe(Effect.forkChild);

        const signal = yield* Deferred.await(started);
        expect(signal.aborted).toBe(false);
        yield* TestClock.adjust("5 seconds");
        const timedOut = yield* Fiber.join(timeoutFiber);
        expect(timedOut.status).toBe("failed");
        if (timedOut.status === "failed") {
          expect(timedOut.reason).toBe("timeout");
          expect(timedOut.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
        }
        expect(signal.aborted).toBe(true);

        const cancelStarted = yield* Deferred.make<AbortSignal>();
        const cancelFiber = yield* runRead(
          { environment: { WINDSURF_API_KEY: "sk-ws-cancel" }, timeout: "30 seconds" },
          {
            http: ({ signal: cancelSignal }) =>
              Deferred.succeed(cancelStarted, cancelSignal).pipe(Effect.andThen(Effect.never)),
          },
        ).pipe(Effect.forkChild);

        const cancelSignal = yield* Deferred.await(cancelStarted);
        yield* Fiber.interrupt(cancelFiber);
        const exit = yield* Fiber.await(cancelFiber);
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(cancelSignal.aborted).toBe(true);
      }),
  );

  it.effect(
    "retains prior limits on transient failure only when the same account is confirmed",
    () =>
      Effect.gen(function* () {
        const okA = yield* runRead(
          { environment: { WINDSURF_API_KEY: "sk-ws-account-a" } },
          {
            http: () =>
              Response.json({
                userStatus: { planStatus: { dailyQuotaRemainingPercent: 70 } },
              }),
          },
        );
        expect(okA.status).toBe("ok");

        const failSameA = yield* runRead(
          { environment: { WINDSURF_API_KEY: "sk-ws-account-a" } },
          { http: () => Effect.fail(new FakeNetworkError({ message: "offline" })) },
        );
        expect(
          resolveDevinPlanUsageLimits({ previous: okA.usageLimits, result: failSameA }),
        ).toEqual({ usageLimits: okA.usageLimits, authChanged: false });

        const failAccountB = yield* runRead(
          { environment: { WINDSURF_API_KEY: "sk-ws-account-b" } },
          { http: () => Effect.fail(new FakeNetworkError({ message: "offline" })) },
        );
        expect(failAccountB.credentialFingerprint).not.toBe(okA.credentialFingerprint);
        expect(
          resolveDevinPlanUsageLimits({ previous: okA.usageLimits, result: failAccountB }),
        ).toEqual({ usageLimits: failAccountB.usageLimits, authChanged: true });

        const unconfirmedReadErr = yield* runRead(
          { environment: { XDG_DATA_HOME: "/xdg" } },
          { files: { "/xdg/devin/credentials.toml": "PermissionDenied" } },
        );
        expect(
          resolveDevinPlanUsageLimits({ previous: okA.usageLimits, result: unconfirmedReadErr }),
        ).toEqual({ usageLimits: unconfirmedReadErr.usageLimits, authChanged: true });

        const unauthA = yield* runRead(
          { environment: { WINDSURF_API_KEY: "sk-ws-account-a" } },
          { http: () => new Response(null, { status: 401 }) },
        );
        expect(resolveDevinPlanUsageLimits({ previous: okA.usageLimits, result: unauthA })).toEqual(
          { usageLimits: unauthA.usageLimits, authChanged: true },
        );

        const loggedOut = yield* runRead({ environment: { HOME: "/empty" } });
        expect(
          resolveDevinPlanUsageLimits({ previous: okA.usageLimits, result: loggedOut }),
        ).toEqual({ usageLimits: loggedOut.usageLimits, authChanged: true });
      }),
  );
});
