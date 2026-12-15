import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "openai";
import type { InputTokenCountParams } from "openai/resources/responses/input-tokens";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OPENAI_API_BASE_URL = "https://api.openai.com/v1" as const;
export const OPENAI_DEFAULT_TIMEOUT_MS = 15_000;

const MAX_TARGET_ID_LENGTH = 128;
const SAFE_HEADER_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export interface OpenAIConnectionTarget {
  readonly organizationId?: string | undefined;
  readonly projectId?: string | undefined;
}

export interface OpenAISdkTestTransport {
  readonly baseURL?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * Test-only transport hook so unit and integration tests exercise the real official OpenAI SDK
 * against a loopback HTTP/SSE fixture without adding production base-URL overrides.
 */
export const OpenAISdkTestTransport = Context.Reference<OpenAISdkTestTransport | undefined>(
  "@egresscode/provider-openai/server/sdk/OpenAISdkTestTransport",
  { defaultValue: () => undefined },
);

export const OpenAISdkFailureKind = Schema.Literals([
  "invalid_target",
  "invalid_api_key",
  "corrupt_credentials",
  "storage_error",
  "rejected",
  "restricted",
  "credit_exhausted",
  "spend_limit_reached",
  "rate_limited",
  "upstream_error",
  "unreachable",
  "aborted",
  "unknown",
]);
export type OpenAISdkFailureKind = typeof OpenAISdkFailureKind.Type;

export class OpenAISdkError extends Schema.TaggedError<
  OpenAISdkError,
  { readonly brand: unique symbol }
>()("OpenAISdkError", {
  kind: OpenAISdkFailureKind,
  status: Schema.optional(Schema.Int),
  code: Schema.optional(Schema.String),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface OpenAIDiscoveredRawModel {
  readonly id: string;
  readonly created: number;
  readonly ownedBy: string;
  readonly shutdownDate: string | null;
}

const SILENT_LOGGER: NonNullable<ConstructorParameters<typeof OpenAI>[0]>["logger"] = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
};

function isLoopbackOrOfficialBaseUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.href.replace(/\/+$/, "") === OPENAI_API_BASE_URL) {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/**
 * Neutralize unmanaged OPENAI_CUSTOM_HEADERS from process.env because the official SDK constructor
 * merges them into defaultHeaders even when explicit auth/baseURL options are supplied.
 */
function stripAmbientCustomHeaders(): Record<string, null> | undefined {
  const raw = process.env["OPENAI_CUSTOM_HEADERS"];
  if (!raw) return undefined;
  const removals: Record<string, null> = {};
  for (const line of raw.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    if (name.length > 0) {
      removals[name] = null;
    }
  }
  return Object.keys(removals).length > 0 ? removals : undefined;
}

export function normalizeOpenAIConnectionTarget(input: {
  readonly organizationId?: string | null | undefined;
  readonly projectId?: string | null | undefined;
}): Effect.Effect<OpenAIConnectionTarget, OpenAISdkError> {
  const organizationId = input.organizationId?.trim() || undefined;
  const projectId = input.projectId?.trim() || undefined;

  if (
    organizationId !== undefined &&
    (organizationId.length > MAX_TARGET_ID_LENGTH || !SAFE_HEADER_ID_PATTERN.test(organizationId))
  ) {
    return Effect.fail(
      new OpenAISdkError({
        kind: "invalid_target",
        detail: "The configured OpenAI organization ID contains invalid characters.",
      }),
    );
  }
  if (
    projectId !== undefined &&
    (projectId.length > MAX_TARGET_ID_LENGTH || !SAFE_HEADER_ID_PATTERN.test(projectId))
  ) {
    return Effect.fail(
      new OpenAISdkError({
        kind: "invalid_target",
        detail: "The configured OpenAI project ID contains invalid characters.",
      }),
    );
  }
  return Effect.succeed({
    ...(organizationId ? { organizationId } : {}),
    ...(projectId ? { projectId } : {}),
  });
}

export function openAIConnectionTargetsEqual(
  left: OpenAIConnectionTarget,
  right: OpenAIConnectionTarget,
): boolean {
  return (
    (left.organizationId ?? undefined) === (right.organizationId ?? undefined) &&
    (left.projectId ?? undefined) === (right.projectId ?? undefined)
  );
}

export function formatOpenAITargetLabel(target: OpenAIConnectionTarget): string {
  const parts: Array<string> = [];
  if (target.organizationId) parts.push(target.organizationId);
  if (target.projectId) parts.push(target.projectId);
  return parts.length > 0 ? `API key (${parts.join(" / ")})` : "API key";
}

export function validateOpenAIApiKeyFormat(
  rawApiKey: string,
): Effect.Effect<string, OpenAISdkError> {
  const trimmed = rawApiKey.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new OpenAISdkError({
        kind: "invalid_api_key",
        detail: "Enter an OpenAI API key.",
      }),
    );
  }
  if (trimmed.length > 1024 || /[\s\r\n\0]/.test(trimmed)) {
    return Effect.fail(
      new OpenAISdkError({
        kind: "invalid_api_key",
        detail: "The OpenAI API key format is invalid. Paste a single key without whitespace.",
      }),
    );
  }
  return Effect.succeed(trimmed);
}

const isOpenAISdkError = Schema.is(OpenAISdkError);

const SAFE_ERROR_CODE_PATTERN = /^[a-z0-9_.-]{1,64}$/;

/**
 * Exact documented spend and usage limit codes that outrank generic type=insufficient_quota.
 */
export const OPENAI_DOCUMENTED_SPEND_LIMIT_CODES = [
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
] as const;

const CREDIT_EXHAUSTED_CODES = new Set(["credit_balance_exhausted", "insufficient_quota"]);

const SPEND_LIMIT_CODES = new Set<string>([
  ...OPENAI_DOCUMENTED_SPEND_LIMIT_CODES,
  "billing_hard_limit_reached",
  "billing_not_active",
  "spend_limit_reached",
  "project_spend_limit_reached",
  "org_spend_limit_reached",
  "monthly_budget_exceeded",
  "budget_exceeded",
]);

function safeStructuredCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return SAFE_ERROR_CODE_PATTERN.test(normalized) ? normalized : undefined;
}

const RATE_LIMIT_CODES = new Set(["rate_limit_exceeded", "rate_limited"]);

const AUTH_REJECTED_CODES = new Set([
  "invalid_api_key",
  "authentication_error",
  "invalid_organization",
  "invalid_project",
]);

const ACCESS_RESTRICTED_CODES = new Set([
  "permission_error",
  "access_denied",
  "model_not_found",
  "not_found_error",
]);

/**
 * Classify structured stream failure codes (from `response.failed` or `error` SSE events) using
 * the exact same spend/credit/rate/auth taxonomy as HTTP SDK errors, without ever surfacing raw
 * upstream messages or unvalidated error strings.
 */
export function classifyOpenAIStreamFailureCode(
  rawCode: unknown,
  rawType?: unknown,
): OpenAISdkError {
  const code = safeStructuredCode(rawCode) ?? "";
  const errorType = safeStructuredCode(rawType) ?? "";
  const safeCode = code.length > 0 ? code : errorType.length > 0 ? errorType : undefined;

  if (SPEND_LIMIT_CODES.has(code) || SPEND_LIMIT_CODES.has(errorType)) {
    return new OpenAISdkError({
      kind: "spend_limit_reached",
      ...(safeCode ? { code: safeCode } : {}),
      detail:
        "OpenAI reported that this organization, project, or API key has reached its API spend limit or usage limit. Direct API usage draws from API grants or purchased credits and does not use a Codex subscription.",
    });
  }
  if (CREDIT_EXHAUSTED_CODES.has(code) || CREDIT_EXHAUSTED_CODES.has(errorType)) {
    return new OpenAISdkError({
      kind: "credit_exhausted",
      ...(safeCode ? { code: safeCode } : {}),
      detail:
        "OpenAI reported that this organization or project has no available API credit balance. Direct API usage draws from API grants or purchased credits and does not use a Codex subscription.",
    });
  }
  if (RATE_LIMIT_CODES.has(code) || RATE_LIMIT_CODES.has(errorType)) {
    return new OpenAISdkError({
      kind: "rate_limited",
      ...(safeCode ? { code: safeCode } : {}),
      detail: "OpenAI rate-limited the API request. Wait a moment and try again.",
    });
  }
  if (AUTH_REJECTED_CODES.has(code) || AUTH_REJECTED_CODES.has(errorType)) {
    return new OpenAISdkError({
      kind: "rejected",
      ...(safeCode ? { code: safeCode } : {}),
      detail:
        "OpenAI rejected the API key or organization/project scope. Check the key and target settings, then try again.",
    });
  }
  if (ACCESS_RESTRICTED_CODES.has(code) || ACCESS_RESTRICTED_CODES.has(errorType)) {
    return new OpenAISdkError({
      kind: "restricted",
      ...(safeCode ? { code: safeCode } : {}),
      detail: "OpenAI denied access for this API key, organization, or project.",
    });
  }
  return new OpenAISdkError({
    kind: "upstream_error",
    ...(safeCode ? { code: safeCode } : {}),
    detail: "OpenAI API failed while generating the response.",
  });
}

/**
 * Classify SDK errors strictly from structured status/code fields so raw upstream text, headers,
 * or credential fragments never leak into errors, logs, or snapshots.
 */
export function classifyOpenAISdkError(cause: unknown): OpenAISdkError {
  if (isOpenAISdkError(cause)) return cause;
  if (cause instanceof APIUserAbortError) {
    return new OpenAISdkError({
      kind: "aborted",
      detail: "The OpenAI API request was cancelled.",
    });
  }
  if (cause instanceof APIConnectionTimeoutError || cause instanceof APIConnectionError) {
    return new OpenAISdkError({
      kind: "unreachable",
      detail: "Could not reach api.openai.com. Check network connectivity and try again.",
    });
  }
  if (cause instanceof APIError) {
    const status = typeof cause.status === "number" ? cause.status : undefined;
    const code = safeStructuredCode(cause.code) ?? "";
    const errorType = safeStructuredCode(cause.type) ?? "";
    const safeCode = code.length > 0 ? code : errorType.length > 0 ? errorType : undefined;
    if (status === 401) {
      return new OpenAISdkError({
        kind: "rejected",
        status,
        ...(safeCode ? { code: safeCode } : {}),
        detail:
          "OpenAI rejected the API key or organization/project scope. Check the key and target settings, then try again.",
      });
    }
    // Check specific spend/usage limit codes ahead of broad type=insufficient_quota.
    if (SPEND_LIMIT_CODES.has(code) || SPEND_LIMIT_CODES.has(errorType)) {
      return new OpenAISdkError({
        kind: "spend_limit_reached",
        ...(status !== undefined ? { status } : {}),
        ...(safeCode ? { code: safeCode } : {}),
        detail:
          "OpenAI reported that this organization, project, or API key has reached its API spend limit or usage limit. Direct API usage draws from API grants or purchased credits and does not use a Codex subscription.",
      });
    }
    if (
      CREDIT_EXHAUSTED_CODES.has(code) ||
      CREDIT_EXHAUSTED_CODES.has(errorType) ||
      status === 402
    ) {
      return new OpenAISdkError({
        kind: "credit_exhausted",
        ...(status !== undefined ? { status } : {}),
        ...(safeCode ? { code: safeCode } : {}),
        detail:
          "OpenAI reported that this organization or project has no available API credit balance. Direct API usage draws from API grants or purchased credits and does not use a Codex subscription.",
      });
    }
    if (status === 403 || status === 404) {
      return new OpenAISdkError({
        kind: "restricted",
        status,
        ...(safeCode ? { code: safeCode } : {}),
        detail: "OpenAI denied access for this API key, organization, or project.",
      });
    }
    if (status === 429) {
      return new OpenAISdkError({
        kind: "rate_limited",
        status,
        ...(safeCode ? { code: safeCode } : {}),
        detail: "OpenAI rate-limited the API request. Wait a moment and try again.",
      });
    }
    if (status !== undefined && status >= 500) {
      return new OpenAISdkError({
        kind: "upstream_error",
        status,
        ...(safeCode ? { code: safeCode } : {}),
        detail: "OpenAI API returned a temporary server error. Try again shortly.",
      });
    }
    return new OpenAISdkError({
      kind: "unknown",
      ...(status !== undefined ? { status } : {}),
      ...(safeCode ? { code: safeCode } : {}),
      detail: "OpenAI API rejected the request. Try again.",
    });
  }
  return new OpenAISdkError({
    kind: "unreachable",
    detail: "Could not reach api.openai.com. Check network connectivity and try again.",
  });
}

/**
 * Returns true only when an SDK error proves OpenAI rejected the request before starting
 * billable generation (never true for aborts, timeouts, transport errors, or 5xx).
 */
export function isProvenUnsentOpenAISdkError(error: OpenAISdkError): boolean {
  if (
    error.kind === "invalid_target" ||
    error.kind === "invalid_api_key" ||
    error.kind === "corrupt_credentials" ||
    error.kind === "rejected" ||
    error.kind === "restricted" ||
    error.kind === "credit_exhausted" ||
    error.kind === "spend_limit_reached" ||
    error.kind === "rate_limited"
  ) {
    return true;
  }
  return error.kind === "unknown" && (error.status === 400 || error.status === 422);
}

export const createOpenAIClient = Effect.fn("OpenAISdk.createClient")(function* (input: {
  readonly apiKey: string;
  readonly target: OpenAIConnectionTarget;
}) {
  const apiKey = yield* validateOpenAIApiKeyFormat(input.apiKey);
  const target = yield* normalizeOpenAIConnectionTarget(input.target);
  const transport = yield* OpenAISdkTestTransport;

  const baseURL = transport?.baseURL ?? OPENAI_API_BASE_URL;
  if (transport?.baseURL !== undefined && !isLoopbackOrOfficialBaseUrl(baseURL)) {
    return yield* new OpenAISdkError({
      kind: "invalid_target",
      detail: "OpenAI API connections must target the official api.openai.com endpoint.",
    });
  }

  const defaultHeaders = stripAmbientCustomHeaders();
  return new OpenAI({
    apiKey,
    adminAPIKey: null,
    organization: target.organizationId ?? null,
    project: target.projectId ?? null,
    webhookSecret: null,
    baseURL,
    maxRetries: 0,
    logLevel: "off",
    logger: SILENT_LOGGER,
    dangerouslyAllowBrowser: false,
    timeout: transport?.timeoutMs ?? OPENAI_DEFAULT_TIMEOUT_MS,
    ...(transport?.fetch ? { fetch: transport.fetch } : {}),
    ...(defaultHeaders ? { defaultHeaders } : {}),
  });
});

export const listOpenAIProjectModels = Effect.fn("OpenAISdk.listProjectModels")(function* (input: {
  readonly apiKey: string;
  readonly target: OpenAIConnectionTarget;
}) {
  const client = yield* createOpenAIClient(input);
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const models: Array<OpenAIDiscoveredRawModel> = [];
      for await (const model of client.models.list({ signal })) {
        if (typeof model.id !== "string" || model.id.trim().length === 0) continue;
        models.push({
          id: model.id,
          created: typeof model.created === "number" ? model.created : 0,
          ownedBy: typeof model.owned_by === "string" ? model.owned_by : "",
          shutdownDate: typeof model.shutdown_date === "string" ? model.shutdown_date : null,
        });
      }
      return models;
    },
    catch: classifyOpenAISdkError,
  });
});

export const countOpenAIInputTokens = Effect.fn("OpenAISdk.countInputTokens")(function* (
  client: OpenAI,
  params: InputTokenCountParams,
) {
  const response = yield* Effect.tryPromise({
    try: (signal) => client.responses.inputTokens.count(params, { signal }),
    catch: classifyOpenAISdkError,
  });
  const count = response?.input_tokens;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
    return yield* new OpenAISdkError({
      kind: "upstream_error",
      detail: "OpenAI API returned an invalid input token count.",
    });
  }
  return count;
});
