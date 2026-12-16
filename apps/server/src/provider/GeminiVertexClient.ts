// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Host ADC reads local gcloud JSON files, signs RS256 JWTs, and bounds OAuth/metadata HTTP timeouts.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  GEMINI_GCP_PROJECT_ID_PATTERN,
  ProviderDriverKind,
  type GeminiAuthMode,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { getGeminiModelProfile, type GeminiRawUsageMetadata } from "../usage/GeminiAccounting.ts";

export const GEMINI_DRIVER_KIND = ProviderDriverKind.make("gemini");
const GEMINI_VERTEX_GLOBAL_ORIGIN = "https://aiplatform.googleapis.com" as const;
const GEMINI_VERTEX_GLOBAL_LOCATION = "global" as const;
const GEMINI_OAUTH_TOKEN_URI = "https://oauth2.googleapis.com/token" as const;
const GEMINI_CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform" as const;
const GCE_METADATA_TOKEN_URL =
  "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token";
const GCE_METADATA_TIMEOUT_MS = 1_500;
const ADC_TOKEN_EXPIRY_BUFFER_MS = 60_000;
const ADC_OAUTH_TIMEOUT_MS = 15_000;

export const GeminiClientErrorKind = Schema.Literals([
  "missing_project_id",
  "invalid_project_id",
  "invalid_api_key",
  "storage_error",
  "corrupt_credentials",
  "adc_unavailable",
  "unauthorized",
  "forbidden",
  "model_not_found",
  "quota_exceeded",
  "rate_limited",
  "invalid_request",
  "upstream_error",
  "unreachable",
  "aborted",
  "protocol_error",
]);
export type GeminiClientErrorKind = typeof GeminiClientErrorKind.Type;

export class GeminiClientError extends Schema.TaggedError<GeminiClientError>()(
  "GeminiClientError",
  {
    kind: GeminiClientErrorKind,
    detail: Schema.String,
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const isGeminiClientError = Schema.is(GeminiClientError);

export type GeminiVertexAuth =
  | { readonly mode: "adc"; readonly projectId: string }
  | { readonly mode: "api-key"; readonly apiKey: string };

export function redactGeminiSecretsFull(
  text: string,
  knownSecrets?: ReadonlyArray<string>,
): string {
  let sanitized = text;
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      const trimmed = secret.trim();
      if (trimmed.length === 0) continue;
      sanitized = sanitized.split(trimmed).join("[REDACTED_KEY]");
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed) {
        sanitized = sanitized.split(encoded).join("[REDACTED_KEY]");
      }
    }
  }
  return sanitized
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._~+/=-]{8,}/g, "[REDACTED_TOKEN]")
    .replace(/\b1\/\/[A-Za-z0-9._~+/=-]{8,}/g, "[REDACTED_REFRESH_TOKEN]")
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      "[REDACTED_KEY]",
    )
    .replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, "[REDACTED_KEY]")
    .replace(/\bAQ\.[0-9A-Za-z._-]{8,}\b/g, "[REDACTED_KEY]")
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s,;'"`]+/gi, "$1[REDACTED_KEY]")
    .replace(/([?&]key=)[^&\s'"`]+/gi, "$1[REDACTED_KEY]");
}

export function redactGeminiSecrets(text: string, knownSecrets?: ReadonlyArray<string>): string {
  return redactGeminiSecretsFull(text, knownSecrets).slice(0, 500);
}

export function validateGeminiApiKeyFormat(
  raw: string | null | undefined,
): Effect.Effect<string, GeminiClientError> {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) {
    return Effect.fail(
      new GeminiClientError({
        kind: "invalid_api_key",
        detail: "Enter a Google Cloud API key.",
      }),
    );
  }
  if (
    trimmed.length < 10 ||
    /[\s\r\n\0]/.test(trimmed) ||
    !/^[\x21-\x7e]+$/.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.startsWith("{") ||
    /^bearer\b/i.test(trimmed)
  ) {
    return Effect.fail(
      new GeminiClientError({
        kind: "invalid_api_key",
        detail:
          "Google Cloud API key format is invalid. Paste only the raw API key without spaces, headers, or URLs.",
      }),
    );
  }
  return Effect.succeed(trimmed);
}

export function validateGeminiProjectId(
  raw: string | null | undefined,
): Effect.Effect<string, GeminiClientError> {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) {
    return Effect.fail(
      new GeminiClientError({
        kind: "missing_project_id",
        detail:
          "Configure a Google Cloud project ID in Gemini API settings to verify Vertex AI access.",
      }),
    );
  }
  if (!GEMINI_GCP_PROJECT_ID_PATTERN.test(trimmed)) {
    return Effect.fail(
      new GeminiClientError({
        kind: "invalid_project_id",
        detail:
          "Google Cloud project ID must be 6-30 lowercase letters, digits, or hyphens, starting with a letter and not ending with a hyphen.",
      }),
    );
  }
  return Effect.succeed(trimmed);
}

export const buildVertexCountTokensUrl = Effect.fn("GeminiVertexClient.buildVertexCountTokensUrl")(
  function* (projectId: string, modelId: string): Effect.fn.Return<string, GeminiClientError> {
    const validProject = yield* validateGeminiProjectId(projectId);
    const profile = getGeminiModelProfile(modelId, "adc");
    if (!profile) {
      return yield* new GeminiClientError({
        kind: "invalid_request",
        detail: `Gemini model '${modelId}' is not in the supported global Vertex AI catalog.`,
      });
    }
    return `${GEMINI_VERTEX_GLOBAL_ORIGIN}/v1/projects/${encodeURIComponent(validProject)}/locations/${GEMINI_VERTEX_GLOBAL_LOCATION}/publishers/google/models/${encodeURIComponent(profile.id)}:countTokens`;
  },
);

export const buildVertexStreamGenerateContentUrl = Effect.fn(
  "GeminiVertexClient.buildVertexStreamGenerateContentUrl",
)(function* (projectId: string, modelId: string): Effect.fn.Return<string, GeminiClientError> {
  const validProject = yield* validateGeminiProjectId(projectId);
  const profile = getGeminiModelProfile(modelId, "adc");
  if (!profile) {
    return yield* new GeminiClientError({
      kind: "invalid_request",
      detail: `Gemini model '${modelId}' is not in the supported global Vertex AI catalog.`,
    });
  }
  return `${GEMINI_VERTEX_GLOBAL_ORIGIN}/v1/projects/${encodeURIComponent(validProject)}/locations/${GEMINI_VERTEX_GLOBAL_LOCATION}/publishers/google/models/${encodeURIComponent(profile.id)}:streamGenerateContent?alt=sse`;
});

export const buildVertexExpressCountTokensUrl = Effect.fn(
  "GeminiVertexClient.buildVertexExpressCountTokensUrl",
)(function* (modelId: string): Effect.fn.Return<string, GeminiClientError> {
  const profile = getGeminiModelProfile(modelId, "api-key");
  if (!profile) {
    return yield* new GeminiClientError({
      kind: "invalid_request",
      detail: `Gemini model '${modelId}' is not in the supported Vertex AI express mode catalog.`,
    });
  }
  return `${GEMINI_VERTEX_GLOBAL_ORIGIN}/v1/publishers/google/models/${encodeURIComponent(profile.id)}:countTokens`;
});

export const buildVertexExpressStreamGenerateContentUrl = Effect.fn(
  "GeminiVertexClient.buildVertexExpressStreamGenerateContentUrl",
)(function* (modelId: string): Effect.fn.Return<string, GeminiClientError> {
  const profile = getGeminiModelProfile(modelId, "api-key");
  if (!profile) {
    return yield* new GeminiClientError({
      kind: "invalid_request",
      detail: `Gemini model '${modelId}' is not in the supported Vertex AI express mode catalog.`,
    });
  }
  return `${GEMINI_VERTEX_GLOBAL_ORIGIN}/v1/publishers/google/models/${encodeURIComponent(profile.id)}:streamGenerateContent?alt=sse`;
});

export interface GeminiFunctionCall {
  readonly id?: string | undefined;
  readonly name: string;
  readonly args?: Record<string, unknown> | undefined;
}

export interface GeminiFunctionResponse {
  readonly id?: string | undefined;
  readonly name: string;
  readonly response: Record<string, unknown>;
}

export interface GeminiPart {
  readonly text?: string | undefined;
  readonly thought?: boolean | undefined;
  readonly thoughtSignature?: string | undefined;
  readonly functionCall?: GeminiFunctionCall | undefined;
  readonly functionResponse?: GeminiFunctionResponse | undefined;
}

export interface GeminiContent {
  readonly role: "user" | "model";
  readonly parts: ReadonlyArray<GeminiPart>;
}

export interface GeminiFunctionDeclaration {
  readonly name: string;
  readonly description?: string | undefined;
  readonly parameters?: Record<string, unknown> | undefined;
}

export interface GeminiToolDeclaration {
  readonly functionDeclarations: ReadonlyArray<GeminiFunctionDeclaration>;
}

export interface GeminiCountTokensRequestBody {
  readonly contents: ReadonlyArray<GeminiContent>;
  readonly systemInstruction?:
    | { readonly parts: ReadonlyArray<{ readonly text: string }> }
    | undefined;
  readonly tools?: ReadonlyArray<GeminiToolDeclaration> | undefined;
}

export interface GeminiGenerateContentRequestBody extends GeminiCountTokensRequestBody {
  readonly generationConfig: {
    readonly maxOutputTokens: number;
  };
}

export interface GeminiStreamChunkCandidate {
  readonly content?:
    | {
        readonly role?: string | undefined;
        readonly parts?: ReadonlyArray<GeminiPart> | undefined;
      }
    | undefined;
  readonly finishReason?: string | undefined;
}

export interface GeminiStreamChunk {
  readonly responseId?: string | undefined;
  readonly candidates?: ReadonlyArray<GeminiStreamChunkCandidate> | undefined;
  readonly usageMetadata?: GeminiRawUsageMetadata | undefined;
  readonly error?:
    | {
        readonly code?: number | undefined;
        readonly message?: string | undefined;
        readonly status?: string | undefined;
      }
    | undefined;
}

export interface GeminiTestTransportService {
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly getAccessToken?: (input: {
    readonly projectId: string;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<string> | string;
}

export class GeminiTestTransport extends Context.Service<
  GeminiTestTransport,
  GeminiTestTransportService
>()("ec/provider/GeminiVertexClient/GeminiTestTransport") {}

interface CachedAdcToken {
  readonly cacheKey: string;
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

let cachedAdcToken: CachedAdcToken | undefined;

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function resolveWellKnownAdcPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const explicit = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const cloudSdkConfig = env.CLOUDSDK_CONFIG?.trim();
  if (cloudSdkConfig && cloudSdkConfig.length > 0) {
    return NodePath.join(cloudSdkConfig, "application_default_credentials.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData && appData.length > 0) {
      return NodePath.join(appData, "gcloud", "application_default_credentials.json");
    }
  }
  const home = NodeOS.homedir();
  if (home && home.length > 0) {
    return NodePath.join(home, ".config", "gcloud", "application_default_credentials.json");
  }
  return null;
}

function createLinkedAbortController(outerSignal: AbortSignal | undefined): {
  readonly signal: AbortSignal;
  readonly abort: () => void;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort();
    } else {
      outerSignal.addEventListener("abort", abort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    abort,
    cleanup: () => {
      outerSignal?.removeEventListener("abort", abort);
    },
  };
}

function createCombinedAbortSignal(
  outerSignal: AbortSignal | undefined,
  fiberSignal: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  if (!outerSignal) {
    return { signal: fiberSignal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  if (outerSignal.aborted || fiberSignal.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  outerSignal.addEventListener("abort", abort, { once: true });
  fiberSignal.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      outerSignal.removeEventListener("abort", abort);
      fiberSignal.removeEventListener("abort", abort);
    },
  };
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      void promise.catch(() => {});
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

async function fetchJsonWithTimeout(
  fetchFn: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<{ readonly status: number; readonly text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException("Aborted", "AbortError");
    }
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  try {
    const response = await fetchFn(url, { ...init, signal: controller.signal });
    const text = await response.text();
    return { status: response.status, text };
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

function stringifyJsonPayload(value: unknown): string {
  return JSON.stringify(value);
}

function parseJsonObjectSafe(
  rawText: string,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly cause: unknown } {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, cause: new Error("JSON payload is not an object") };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (cause) {
    return { ok: false, cause };
  }
}

function createSignedServiceAccountJwt(
  clientEmail: string,
  privateKey: string,
  nowMs: number,
): string {
  const iat = Math.floor(nowMs / 1_000);
  const header = base64UrlEncode(stringifyJsonPayload({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    stringifyJsonPayload({
      iss: clientEmail,
      scope: GEMINI_CLOUD_PLATFORM_SCOPE,
      aud: GEMINI_OAUTH_TOKEN_URI,
      iat,
      exp: iat + 3_600,
    }),
  );
  const unsigned = `${header}.${payload}`;
  const signer = NodeCrypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = base64UrlEncode(signer.sign(privateKey));
  return `${unsigned}.${signature}`;
}

function parseTokenResponse(
  rawText: string,
): { readonly accessToken: string; readonly expiresInSec: number } | null {
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (typeof parsed.access_token !== "string" || parsed.access_token.trim().length === 0) {
      return null;
    }
    const expiresIn =
      typeof parsed.expires_in === "number" &&
      Number.isFinite(parsed.expires_in) &&
      parsed.expires_in > 0
        ? parsed.expires_in
        : 3_600;
    return {
      accessToken: parsed.access_token.trim(),
      expiresInSec: expiresIn,
    };
  } catch {
    return null;
  }
}

async function readAdcFile(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await NodeFSP.readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

const acquireAdcAccessToken = Effect.fn("GeminiVertexClient.acquireAdcAccessToken")(
  function* (input: {
    readonly projectId: string;
    readonly signal?: AbortSignal | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  }): Effect.fn.Return<string, GeminiClientError> {
    if (input.signal?.aborted) {
      return yield* new GeminiClientError({
        kind: "aborted",
        detail: "Google ADC credential acquisition was cancelled.",
      });
    }
    const transport = Option.getOrUndefined(yield* Effect.serviceOption(GeminiTestTransport));
    if (transport?.getAccessToken) {
      return yield* Effect.tryPromise({
        try: async (fiberSignal) => {
          const { signal, cleanup } = createCombinedAbortSignal(input.signal, fiberSignal);
          try {
            if (signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            const token = await awaitWithAbort(
              Promise.resolve(
                transport.getAccessToken!({
                  projectId: input.projectId,
                  signal,
                }),
              ),
              signal,
            );
            if (signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            const trimmed = token.trim();
            if (trimmed.length === 0) {
              throw new GeminiClientError({
                kind: "adc_unavailable",
                detail: "Google Application Default Credentials returned an empty access token.",
              });
            }
            return trimmed;
          } finally {
            cleanup();
          }
        },
        catch: (cause) =>
          isGeminiClientError(cause)
            ? cause
            : new GeminiClientError({
                kind: isAbortCause(cause) ? "aborted" : "adc_unavailable",
                detail: isAbortCause(cause)
                  ? "Google ADC credential acquisition was cancelled."
                  : redactGeminiSecrets(
                      cause instanceof Error
                        ? cause.message
                        : "Failed to acquire Google Application Default Credentials.",
                    ),
                cause,
              }),
      });
    }

    const fetchFn = transport?.fetch ?? globalThis.fetch;
    const env = input.env ?? (yield* HostProcess.Environment);
    const platform = yield* HostProcess.Platform;
    const nowMs = yield* Clock.currentTimeMillis;
    const adcPath = resolveWellKnownAdcPath(env, platform);
    const cacheKey = adcPath ? `file:${adcPath}` : "metadata";

    if (
      cachedAdcToken !== undefined &&
      cachedAdcToken.cacheKey === cacheKey &&
      cachedAdcToken.expiresAtMs - ADC_TOKEN_EXPIRY_BUFFER_MS > nowMs
    ) {
      return cachedAdcToken.accessToken;
    }

    const explicitPath = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
    const adcDoc = adcPath
      ? yield* Effect.tryPromise({
          try: (fiberSignal) => {
            const { signal, cleanup } = createCombinedAbortSignal(input.signal, fiberSignal);
            return awaitWithAbort(readAdcFile(adcPath), signal).finally(cleanup);
          },
          catch: (cause) =>
            new GeminiClientError({
              kind: isAbortCause(cause) ? "aborted" : "adc_unavailable",
              detail: isAbortCause(cause)
                ? "Google ADC credential acquisition was cancelled."
                : "Failed to read Google Application Default Credentials file.",
              cause,
            }),
        })
      : null;

    if (explicitPath && !adcDoc) {
      return yield* new GeminiClientError({
        kind: "adc_unavailable",
        detail:
          "GOOGLE_APPLICATION_CREDENTIALS could not be read as valid Google Application Default Credentials JSON.",
      });
    }

    if (adcDoc) {
      const credType = typeof adcDoc.type === "string" ? adcDoc.type.trim() : "";
      if (credType === "authorized_user") {
        const clientId = typeof adcDoc.client_id === "string" ? adcDoc.client_id.trim() : "";
        const clientSecret =
          typeof adcDoc.client_secret === "string" ? adcDoc.client_secret.trim() : "";
        const refreshToken =
          typeof adcDoc.refresh_token === "string" ? adcDoc.refresh_token.trim() : "";
        if (!clientId || !clientSecret || !refreshToken) {
          return yield* new GeminiClientError({
            kind: "adc_unavailable",
            detail:
              "Google Application Default Credentials authorized_user file is missing required fields. Run `gcloud auth application-default login` on the host.",
          });
        }
        const body = new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
        });
        const response = yield* Effect.tryPromise({
          try: (fiberSignal) => {
            const { signal, cleanup } = createCombinedAbortSignal(input.signal, fiberSignal);
            return fetchJsonWithTimeout(
              fetchFn,
              GEMINI_OAUTH_TOKEN_URI,
              {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: body.toString(),
              },
              ADC_OAUTH_TIMEOUT_MS,
              signal,
            ).finally(cleanup);
          },
          catch: (cause) =>
            new GeminiClientError({
              kind: isAbortCause(cause) ? "aborted" : "unreachable",
              detail: isAbortCause(cause)
                ? "Google ADC token exchange was cancelled."
                : "Could not reach Google OAuth token service for Application Default Credentials.",
              cause,
            }),
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* new GeminiClientError({
            kind:
              response.status === 401 || response.status === 403
                ? "unauthorized"
                : "adc_unavailable",
            status: response.status,
            detail:
              "Google Application Default Credentials token refresh was rejected. Re-authenticate host ADC with `gcloud auth application-default login`.",
          });
        }
        const parsed = parseTokenResponse(response.text);
        if (!parsed) {
          return yield* new GeminiClientError({
            kind: "adc_unavailable",
            detail: "Google OAuth token response did not contain a valid access token.",
          });
        }
        cachedAdcToken = {
          cacheKey,
          accessToken: parsed.accessToken,
          expiresAtMs: nowMs + parsed.expiresInSec * 1_000,
        };
        return parsed.accessToken;
      }

      if (credType === "service_account") {
        const clientEmail =
          typeof adcDoc.client_email === "string" ? adcDoc.client_email.trim() : "";
        const privateKey = typeof adcDoc.private_key === "string" ? adcDoc.private_key : "";
        if (!clientEmail || !privateKey) {
          return yield* new GeminiClientError({
            kind: "adc_unavailable",
            detail:
              "Google Application Default Credentials service_account file is missing client_email or private_key.",
          });
        }
        const assertion = yield* Effect.try({
          try: () => createSignedServiceAccountJwt(clientEmail, privateKey, nowMs),
          catch: (cause) =>
            new GeminiClientError({
              kind: "adc_unavailable",
              detail: "Could not sign Google service account assertion from host ADC credentials.",
              cause,
            }),
        });
        const body = new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        });
        const response = yield* Effect.tryPromise({
          try: (fiberSignal) => {
            const { signal, cleanup } = createCombinedAbortSignal(input.signal, fiberSignal);
            return fetchJsonWithTimeout(
              fetchFn,
              GEMINI_OAUTH_TOKEN_URI,
              {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: body.toString(),
              },
              ADC_OAUTH_TIMEOUT_MS,
              signal,
            ).finally(cleanup);
          },
          catch: (cause) =>
            new GeminiClientError({
              kind: isAbortCause(cause) ? "aborted" : "unreachable",
              detail: isAbortCause(cause)
                ? "Google service account token exchange was cancelled."
                : "Could not reach Google OAuth token service for Application Default Credentials.",
              cause,
            }),
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* new GeminiClientError({
            kind:
              response.status === 401 || response.status === 403
                ? "unauthorized"
                : "adc_unavailable",
            status: response.status,
            detail:
              "Google service account Application Default Credentials token exchange was rejected.",
          });
        }
        const parsed = parseTokenResponse(response.text);
        if (!parsed) {
          return yield* new GeminiClientError({
            kind: "adc_unavailable",
            detail: "Google OAuth token response did not contain a valid access token.",
          });
        }
        cachedAdcToken = {
          cacheKey,
          accessToken: parsed.accessToken,
          expiresAtMs: nowMs + parsed.expiresInSec * 1_000,
        };
        return parsed.accessToken;
      }

      return yield* new GeminiClientError({
        kind: "adc_unavailable",
        detail: `Unsupported Google Application Default Credentials type '${credType || "unknown"}'. Supported host ADC types are authorized_user and service_account.`,
      });
    }

    // Fallback to GCE/GKE metadata server only when no local ADC file exists.
    const metadataResponse = yield* Effect.tryPromise({
      try: (fiberSignal) => {
        const { signal, cleanup } = createCombinedAbortSignal(input.signal, fiberSignal);
        return fetchJsonWithTimeout(
          fetchFn,
          GCE_METADATA_TOKEN_URL,
          {
            method: "GET",
            headers: { "Metadata-Flavor": "Google" },
          },
          GCE_METADATA_TIMEOUT_MS,
          signal,
        ).finally(cleanup);
      },
      catch: (cause) =>
        isAbortCause(cause)
          ? new GeminiClientError({
              kind: "aborted",
              detail: "Google ADC metadata lookup was cancelled.",
              cause,
            })
          : null,
    }).pipe(
      Effect.catchIf(
        (err): err is null => err === null,
        () => Effect.succeed(null),
      ),
    );

    if (metadataResponse && metadataResponse.status >= 200 && metadataResponse.status < 300) {
      const parsed = parseTokenResponse(metadataResponse.text);
      if (parsed) {
        cachedAdcToken = {
          cacheKey: "metadata",
          accessToken: parsed.accessToken,
          expiresAtMs: nowMs + parsed.expiresInSec * 1_000,
        };
        return parsed.accessToken;
      }
    }

    return yield* new GeminiClientError({
      kind: "adc_unavailable",
      detail:
        "Google Application Default Credentials were not found on the server. Configure GOOGLE_APPLICATION_CREDENTIALS or run `gcloud auth application-default login` on the host.",
    });
  },
);

function isAbortCause(cause: unknown): boolean {
  if (cause instanceof DOMException && cause.name === "AbortError") return true;
  if (cause instanceof Error && cause.name === "AbortError") return true;
  return false;
}

function classifyVertexHttpError(
  status: number,
  bodyText: string,
  authMode: GeminiAuthMode = "adc",
  knownSecrets?: ReadonlyArray<string>,
): GeminiClientError {
  let parsedMessage = "";
  try {
    const parsed = JSON.parse(bodyText) as {
      readonly error?: { readonly message?: unknown; readonly status?: unknown };
    };
    if (typeof parsed.error?.message === "string") {
      parsedMessage = parsed.error.message.trim();
    }
  } catch {
    parsedMessage = bodyText.trim();
  }
  const safeMessage = redactGeminiSecrets(parsedMessage, knownSecrets);

  if (status >= 300 && status < 400) {
    return new GeminiClientError({
      kind: "protocol_error",
      status,
      detail: "Vertex AI returned an unexpected redirect; refusing to follow redirects.",
    });
  }
  if (
    status === 400 &&
    authMode === "api-key" &&
    /(api[_\s-]?key.*(invalid|not valid|expired|missing)|invalid[_\s-]?api[_\s-]?key)/i.test(
      safeMessage,
    )
  ) {
    return new GeminiClientError({
      kind: "unauthorized",
      status,
      detail:
        safeMessage.length > 0
          ? `Vertex AI rejected the Google Cloud API key (400): ${safeMessage}`
          : "Vertex AI rejected the Google Cloud API key (400).",
    });
  }
  if (status === 401) {
    const prefix =
      authMode === "api-key"
        ? "Vertex AI rejected the Google Cloud API key (401)"
        : "Vertex AI rejected Google ADC credentials (401)";
    return new GeminiClientError({
      kind: "unauthorized",
      status,
      detail: safeMessage.length > 0 ? `${prefix}: ${safeMessage}` : `${prefix}.`,
    });
  }
  if (status === 403) {
    const prefix =
      authMode === "api-key"
        ? "Vertex AI API key access is forbidden (403)"
        : "Vertex AI access forbidden for this Google Cloud project (403)";
    const fallback =
      authMode === "api-key"
        ? "Vertex AI API key access is forbidden (403). Check API key restrictions and Vertex AI express mode access."
        : "Vertex AI access is forbidden for this Google Cloud project (403). Check IAM permissions and Vertex AI API enablement.";
    return new GeminiClientError({
      kind: "forbidden",
      status,
      detail: safeMessage.length > 0 ? `${prefix}: ${safeMessage}` : fallback,
    });
  }
  if (status === 404) {
    return new GeminiClientError({
      kind: "model_not_found",
      status,
      detail:
        safeMessage.length > 0
          ? `Vertex AI model or project not found (404): ${safeMessage}`
          : "Vertex AI model or Google Cloud project was not found (404).",
    });
  }
  if (status === 429) {
    const lower = safeMessage.toLowerCase();
    const isQuota = lower.includes("quota") || lower.includes("billing");
    return new GeminiClientError({
      kind: isQuota ? "quota_exceeded" : "rate_limited",
      status,
      detail:
        safeMessage.length > 0
          ? `Vertex AI rate/quota limit (429): ${safeMessage}`
          : "Vertex AI rate or quota limit exceeded (429).",
    });
  }
  if (status >= 400 && status < 500) {
    return new GeminiClientError({
      kind: "invalid_request",
      status,
      detail:
        safeMessage.length > 0
          ? `Vertex AI rejected request (${status}): ${safeMessage}`
          : `Vertex AI rejected request (${status}).`,
    });
  }
  return new GeminiClientError({
    kind: "upstream_error",
    status,
    detail:
      safeMessage.length > 0
        ? `Vertex AI upstream error (${status}): ${safeMessage}`
        : `Vertex AI upstream error (${status}).`,
  });
}

const resolveVertexRequestTransport = Effect.fn("GeminiVertexClient.resolveVertexRequestTransport")(
  function* (input: {
    readonly auth: GeminiVertexAuth;
    readonly modelId: string;
    readonly operation: "countTokens" | "streamGenerateContent";
    readonly signal?: AbortSignal | undefined;
  }): Effect.fn.Return<
    {
      readonly url: string;
      readonly headers: Record<string, string>;
      readonly knownSecrets: ReadonlyArray<string>;
      readonly authMode: GeminiAuthMode;
    },
    GeminiClientError
  > {
    if (input.auth.mode === "api-key") {
      const apiKey = yield* validateGeminiApiKeyFormat(input.auth.apiKey);
      const url =
        input.operation === "countTokens"
          ? yield* buildVertexExpressCountTokensUrl(input.modelId)
          : yield* buildVertexExpressStreamGenerateContentUrl(input.modelId);
      return {
        url,
        headers: {
          "Content-Type": "application/json",
          ...(input.operation === "streamGenerateContent" ? { Accept: "text/event-stream" } : {}),
          "x-goog-api-key": apiKey,
        },
        knownSecrets: [apiKey],
        authMode: "api-key",
      };
    }

    const validProject = yield* validateGeminiProjectId(input.auth.projectId);
    const url =
      input.operation === "countTokens"
        ? yield* buildVertexCountTokensUrl(validProject, input.modelId)
        : yield* buildVertexStreamGenerateContentUrl(validProject, input.modelId);
    const accessToken = yield* acquireAdcAccessToken({
      projectId: validProject,
      signal: input.signal,
    });
    return {
      url,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        ...(input.operation === "streamGenerateContent" ? { Accept: "text/event-stream" } : {}),
        "x-goog-user-project": validProject,
      },
      knownSecrets: [accessToken],
      authMode: "adc",
    };
  },
);

export const countVertexTokens = Effect.fn("GeminiVertexClient.countTokens")(function* (input: {
  readonly auth: GeminiVertexAuth;
  readonly modelId: string;
  readonly body: GeminiCountTokensRequestBody;
  readonly signal?: AbortSignal | undefined;
}): Effect.fn.Return<{ readonly totalTokens: number }, GeminiClientError> {
  const resolved = yield* resolveVertexRequestTransport({
    auth: input.auth,
    modelId: input.modelId,
    operation: "countTokens",
    signal: input.signal,
  });
  const transport = Option.getOrUndefined(yield* Effect.serviceOption(GeminiTestTransport));
  const fetchFn = transport?.fetch ?? globalThis.fetch;

  const response = yield* Effect.tryPromise({
    try: () =>
      fetchFn(resolved.url, {
        method: "POST",
        redirect: "error",
        headers: resolved.headers,
        body: stringifyJsonPayload(input.body),
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    catch: (cause) =>
      new GeminiClientError({
        kind: isAbortCause(cause) ? "aborted" : "unreachable",
        detail: isAbortCause(cause)
          ? "Vertex AI countTokens request was cancelled."
          : redactGeminiSecrets(
              cause instanceof Error
                ? `Could not reach Vertex AI countTokens: ${cause.message}`
                : "Could not reach Vertex AI countTokens.",
              resolved.knownSecrets,
            ),
        cause,
      }),
  });

  if (response.status >= 300 && response.status < 400) {
    return yield* classifyVertexHttpError(
      response.status,
      "",
      resolved.authMode,
      resolved.knownSecrets,
    );
  }

  const text = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: (cause) =>
      new GeminiClientError({
        kind: isAbortCause(cause) ? "aborted" : "unreachable",
        detail: "Failed to read Vertex AI countTokens response.",
        cause,
      }),
  });

  if (!response.ok) {
    return yield* classifyVertexHttpError(
      response.status,
      text,
      resolved.authMode,
      resolved.knownSecrets,
    );
  }

  const parsedResult = parseJsonObjectSafe(text);
  if (!parsedResult.ok) {
    return yield* new GeminiClientError({
      kind: "protocol_error",
      detail: "Vertex AI countTokens returned invalid JSON.",
      cause: parsedResult.cause,
    });
  }
  const totalTokens = parsedResult.value.totalTokens;
  if (typeof totalTokens !== "number" || !Number.isSafeInteger(totalTokens) || totalTokens < 0) {
    return yield* new GeminiClientError({
      kind: "protocol_error",
      detail:
        "Vertex AI countTokens response did not include a valid non-negative totalTokens count.",
    });
  }

  return { totalTokens };
});

export interface StreamVertexGenerateResult {
  readonly responseId: string | null;
  readonly finishReason: string | null;
  readonly usageMetadata: GeminiRawUsageMetadata | null;
  readonly rawParts: ReadonlyArray<GeminiPart>;
}

function parseSseDataEvent(eventBlock: string): string | null {
  const dataLines: Array<string> = [];
  for (const rawLine of eventBlock.split(/\r?\n/)) {
    if (rawLine.startsWith("data:")) {
      const value = rawLine.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) return null;
  return dataLines.join("\n").trim();
}

export const streamVertexGenerateContent = Effect.fn("GeminiVertexClient.streamGenerateContent")(
  function* (input: {
    readonly auth: GeminiVertexAuth;
    readonly modelId: string;
    readonly body: GeminiGenerateContentRequestBody;
    readonly signal?: AbortSignal | undefined;
    readonly onChunk?: (chunk: GeminiStreamChunk) => void;
    readonly onDispatch?: (() => void) | undefined;
    readonly isCancelled?: (() => boolean) | undefined;
  }): Effect.fn.Return<StreamVertexGenerateResult, GeminiClientError> {
    const linkedAbort = createLinkedAbortController(input.signal);
    const requestSignal = linkedAbort.signal;
    const abortRequest = linkedAbort.abort;

    const runStream = Effect.gen(function* () {
      if (requestSignal.aborted || input.isCancelled?.()) {
        return yield* new GeminiClientError({
          kind: "aborted",
          detail: "Vertex AI generation request was cancelled before dispatch.",
        });
      }

      const serializedBody = yield* Effect.try({
        try: () => stringifyJsonPayload(input.body),
        catch: (cause) =>
          new GeminiClientError({
            kind: "invalid_request",
            detail: "Failed to serialize Vertex AI generation request payload.",
            cause,
          }),
      });
      const resolved = yield* resolveVertexRequestTransport({
        auth: input.auth,
        modelId: input.modelId,
        operation: "streamGenerateContent",
        signal: requestSignal,
      });
      const transport = Option.getOrUndefined(yield* Effect.serviceOption(GeminiTestTransport));
      const fetchFn = transport?.fetch ?? globalThis.fetch;

      // Synchronous dispatch boundary: mark dispatched immediately before invoking fetch,
      // after all preflight validation, payload serialization, credentials, and abort checks.
      const response = yield* Effect.tryPromise({
        try: (fiberSignal) => {
          if (fiberSignal.aborted) {
            abortRequest();
          } else {
            fiberSignal.addEventListener("abort", abortRequest, { once: true });
          }
          if (requestSignal.aborted || fiberSignal.aborted || input.isCancelled?.()) {
            fiberSignal.removeEventListener("abort", abortRequest);
            throw new GeminiClientError({
              kind: "aborted",
              detail: "Vertex AI generation request was cancelled before dispatch.",
            });
          }
          const requestInit: RequestInit = {
            method: "POST",
            redirect: "error",
            headers: resolved.headers,
            body: serializedBody,
            signal: requestSignal,
          };
          input.onDispatch?.();
          let fetchPromise: Promise<Response>;
          try {
            fetchPromise = Promise.resolve(fetchFn(resolved.url, requestInit));
          } catch (err) {
            fiberSignal.removeEventListener("abort", abortRequest);
            throw err;
          }
          return fetchPromise.finally(() => {
            fiberSignal.removeEventListener("abort", abortRequest);
          });
        },
        catch: (cause) =>
          isGeminiClientError(cause)
            ? cause
            : new GeminiClientError({
                kind: isAbortCause(cause) ? "aborted" : "unreachable",
                detail: isAbortCause(cause)
                  ? "Vertex AI generation request was cancelled."
                  : redactGeminiSecrets(
                      cause instanceof Error
                        ? `Could not reach Vertex AI generation endpoint: ${cause.message}`
                        : "Could not reach Vertex AI generation endpoint.",
                      resolved.knownSecrets,
                    ),
                cause,
              }),
      });

      if (response.status >= 300 && response.status < 400) {
        return yield* classifyVertexHttpError(
          response.status,
          "",
          resolved.authMode,
          resolved.knownSecrets,
        );
      }

      if (!response.ok) {
        const errorText = yield* Effect.promise(() => response.text().catch(() => ""));
        return yield* classifyVertexHttpError(
          response.status,
          errorText,
          resolved.authMode,
          resolved.knownSecrets,
        );
      }

      if (!response.body) {
        return yield* new GeminiClientError({
          kind: "protocol_error",
          detail: "Vertex AI streamGenerateContent response had no readable stream body.",
        });
      }

      return yield* Effect.tryPromise({
        try: async (fiberSignal): Promise<StreamVertexGenerateResult> => {
          if (fiberSignal.aborted) {
            abortRequest();
          } else {
            fiberSignal.addEventListener("abort", abortRequest, { once: true });
          }
          const reader = response.body!.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let responseId: string | null = null;
          let finishReason: string | null = null;
          let usageMetadata: GeminiRawUsageMetadata | null = null;
          const rawParts: Array<GeminiPart> = [];

          const handleEventBlock = (block: string) => {
            const data = parseSseDataEvent(block);
            if (!data || data === "[DONE]") return;
            let parsed: GeminiStreamChunk;
            try {
              parsed = JSON.parse(data) as GeminiStreamChunk;
            } catch (cause) {
              throw new GeminiClientError({
                kind: "protocol_error",
                detail: "Vertex AI SSE stream emitted malformed JSON.",
                cause,
              });
            }
            if (parsed.error) {
              const code = typeof parsed.error.code === "number" ? parsed.error.code : 500;
              throw classifyVertexHttpError(
                code,
                JSON.stringify({ error: parsed.error }),
                resolved.authMode,
                resolved.knownSecrets,
              );
            }
            if (typeof parsed.responseId === "string" && parsed.responseId.trim().length > 0) {
              responseId = parsed.responseId.trim();
            }
            if (parsed.usageMetadata) {
              usageMetadata = parsed.usageMetadata;
            }
            const candidate = parsed.candidates?.[0];
            if (candidate?.content?.parts) {
              for (const part of candidate.content.parts) {
                rawParts.push(part);
              }
            }
            if (
              typeof candidate?.finishReason === "string" &&
              candidate.finishReason.trim().length > 0
            ) {
              finishReason = candidate.finishReason.trim();
            }
            input.onChunk?.(parsed);
          };

          try {
            while (true) {
              if (requestSignal.aborted) {
                throw new DOMException("Aborted", "AbortError");
              }
              const { done, value } = await awaitWithAbort(reader.read(), requestSignal);
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const normalized = buffer.replace(/\r\n/g, "\n");
              const blocks = normalized.split("\n\n");
              buffer = blocks.pop() ?? "";
              for (const block of blocks) {
                if (block.trim().length > 0) {
                  handleEventBlock(block);
                }
              }
            }
            buffer += decoder.decode();
            if (buffer.trim().length > 0) {
              for (const block of buffer.replace(/\r\n/g, "\n").split("\n\n")) {
                if (block.trim().length > 0) {
                  handleEventBlock(block);
                }
              }
            }
          } finally {
            fiberSignal.removeEventListener("abort", abortRequest);
            if (requestSignal.aborted) {
              await reader.cancel().catch(() => {});
            }
            try {
              reader.releaseLock();
            } catch {
              // Lock may already be released after cancellation.
            }
          }

          return {
            responseId,
            finishReason,
            usageMetadata,
            rawParts,
          };
        },
        catch: (cause) =>
          isGeminiClientError(cause)
            ? cause
            : new GeminiClientError({
                kind: isAbortCause(cause) ? "aborted" : "unreachable",
                detail: isAbortCause(cause)
                  ? "Vertex AI stream was cancelled."
                  : redactGeminiSecrets(
                      cause instanceof Error
                        ? `Vertex AI stream failed: ${cause.message}`
                        : "Vertex AI stream failed.",
                      resolved.knownSecrets,
                    ),
                cause,
              }),
      });
    });

    return yield* runStream.pipe(
      Effect.onInterrupt(() => Effect.sync(abortRequest)),
      Effect.ensuring(Effect.sync(linkedAbort.cleanup)),
    );
  },
);
