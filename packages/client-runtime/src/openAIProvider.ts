import {
  OPENAI_MAX_CONCURRENT_REQUESTS,
  OPENAI_MAX_MAX_OUTPUT_TOKENS,
  OPENAI_MAX_MONTHLY_SPEND_LIMIT_MICRO_USD,
  OPENAI_MICRO_USD_PER_USD,
  OPENAI_MIN_CONCURRENT_REQUESTS,
  OPENAI_MIN_MAX_OUTPUT_TOKENS,
  type OpenAIApiBudgetSettings,
  type OpenAIApiBudgetSettingsPatch,
  type ProviderAuthState,
  type ServerProvider,
  type ServerProviderLocalBudgetSnapshot,
} from "@egresscode/contracts";
import { isLocalLoopbackHost } from "@egresscode/shared/hostClassification";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./connection/catalog.ts";
import type { ConnectionTarget, PreparedConnection } from "./connection/model.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  routeHttpBaseUrl,
} from "./connection/routes.ts";

export const OPENAI_API_KEY_MAX_LENGTH = 1024 as const;
export const OPENAI_GRANTS_URL =
  "https://platform.openai.com/settings/organization/billing/credit-grants";
export const OPENAI_SPEND_CONTROLS_URL =
  "https://developers.openai.com/api/docs/guides/spend-limits";
export const OPENAI_API_KEY_MIN_CONCURRENT_REQUESTS = OPENAI_MIN_CONCURRENT_REQUESTS;
export const OPENAI_API_KEY_MAX_CONCURRENT_REQUESTS = OPENAI_MAX_CONCURRENT_REQUESTS;
export const OPENAI_API_KEY_MIN_MAX_OUTPUT_TOKENS = OPENAI_MIN_MAX_OUTPUT_TOKENS;
export const OPENAI_API_KEY_MAX_MAX_OUTPUT_TOKENS = OPENAI_MAX_MAX_OUTPUT_TOKENS;

export type OpenAIApiKeyValidationError = "empty" | "invalid_format";

export type OpenAIApiKeyValidationResult =
  | { readonly ok: true; readonly apiKey: string }
  | { readonly ok: false; readonly error: OpenAIApiKeyValidationError };

export interface OpenAIConnectionTargetInfo {
  readonly organizationId?: string;
  readonly projectId?: string;
}

export type OpenAIKeyTransportKind =
  | "local"
  | "tls"
  | "relay"
  | "ssh"
  | "unprotected_remote"
  | "unknown";

export interface OpenAIKeyTransportAssessment {
  readonly allowed: boolean;
  readonly kind: OpenAIKeyTransportKind;
}

export type OpenAIActiveConnection = PreparedConnection | ConnectionTarget;

export interface AssessOpenAIKeyTransportOptions {
  readonly connected?: boolean;
}

export type OpenAIAuthErrorCode =
  | "permission_denied"
  | "unprotected_transport"
  | "stale_session"
  | "invalid_key_format"
  | "key_rejected"
  | "access_restricted"
  | "rate_limited"
  | "unreachable"
  | "expired"
  | "other_client"
  | "no_priced_models"
  | "interrupted"
  | "unknown";

export type OpenAIProviderStatusKind =
  | "disabled"
  | "verifying"
  | "missing"
  | "rejected"
  | "restricted"
  | "unreachable"
  | "expired"
  | "other_client"
  | "no_priced_models"
  | "ready";

export interface OpenAIBudgetSummary {
  readonly monthlySpendLimitMicroUsd: number;
  readonly settledSpendMicroUsd: number;
  readonly activeReservedMicroUsd: number;
  readonly unresolvedHoldMicroUsd: number;
  readonly totalCommittedMicroUsd: number;
  readonly remainingMicroUsd: number;
  readonly overCapMicroUsd: number;
  readonly blockedByZeroCap: boolean;
  readonly isOverCap: boolean;
  readonly usedPercent: number;
  readonly activeConcurrentRequests: number;
  readonly maxConcurrentRequests: number;
  readonly maxOutputTokens: number;
  readonly unresolvedRequestCount: number;
  readonly anchorDay: number;
  readonly periodStartAt: string;
  readonly periodEndAt: string;
}

const CONTROL_CHAR_CODE_ZERO = 0;

function hasDisallowedApiKeyChars(value: string): boolean {
  if (/[\s\r\n]/.test(value)) return true;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === CONTROL_CHAR_CODE_ZERO) return true;
  }
  return false;
}

/** Matches server validation in packages/provider-openai/src/server/sdk.ts without echoing input. */
export function validateOpenAIApiKeyInput(raw: string): OpenAIApiKeyValidationResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "empty" };
  }
  if (trimmed.length > OPENAI_API_KEY_MAX_LENGTH || hasDisallowedApiKeyChars(trimmed)) {
    return { ok: false, error: "invalid_format" };
  }
  return { ok: true, apiKey: trimmed };
}

export function extractOpenAIConnectionTarget(config: unknown): OpenAIConnectionTargetInfo {
  if (config === null || typeof config !== "object") return {};
  const record = config as Record<string, unknown>;
  const organizationId =
    typeof record.organizationId === "string" ? record.organizationId.trim() : "";
  const projectId = typeof record.projectId === "string" ? record.projectId.trim() : "";
  return {
    ...(organizationId.length > 0 ? { organizationId } : {}),
    ...(projectId.length > 0 ? { projectId } : {}),
  };
}

export function formatOpenAITargetScope(target: OpenAIConnectionTargetInfo): string | null {
  const parts: Array<string> = [];
  if (target.organizationId) parts.push(target.organizationId);
  if (target.projectId) parts.push(target.projectId);
  return parts.length > 0 ? parts.join(" / ") : null;
}

function isPreparedConnection(value: OpenAIActiveConnection): value is PreparedConnection {
  return "target" in value && "httpBaseUrl" in value && "socketUrl" in value;
}

function parseHttpBaseUrl(raw: string | null | undefined): URL | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function parseWsBaseUrl(raw: string | null | undefined): URL | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "ws:" || parsed.protocol === "wss:" ? parsed : null;
  } catch {
    return null;
  }
}

function routeWsBaseUrl(route: ConnectionRoute): string | null {
  if (route.target._tag === "PrimaryConnectionTarget") return route.target.wsBaseUrl;
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" ? profile.wsBaseUrl : null;
}

function matchesCatalogTarget(
  routeTarget: ConnectionTarget,
  activeTarget: ConnectionTarget,
): boolean {
  if (routeTarget._tag !== activeTarget._tag) return false;
  if (routeTarget.environmentId !== activeTarget.environmentId) return false;
  if (connectionRouteId(routeTarget) !== connectionRouteId(activeTarget)) return false;
  if (
    routeTarget._tag === "PrimaryConnectionTarget" &&
    activeTarget._tag === "PrimaryConnectionTarget"
  ) {
    return (
      routeTarget.httpBaseUrl === activeTarget.httpBaseUrl &&
      routeTarget.wsBaseUrl === activeTarget.wsBaseUrl
    );
  }
  return true;
}

function resolveActiveRoute(
  entry: ConnectionCatalogEntry,
  activeTarget: ConnectionTarget,
): ConnectionRoute | null {
  const routes = connectionRoutes(entry);
  return routes.find((route) => matchesCatalogTarget(route.target, activeTarget)) ?? null;
}

export function openAIActiveConnectionKey(
  connected: boolean,
  activeConnection: OpenAIActiveConnection | null | undefined,
): string {
  if (!connected || !activeConnection) return "disconnected";
  if (isPreparedConnection(activeConnection)) {
    return `connected:${activeConnection.environmentId}:${activeConnection.target._tag}:${connectionRouteId(activeConnection.target)}:${activeConnection.httpBaseUrl}:${activeConnection.socketUrl}`;
  }
  return `connected:${activeConnection.environmentId}:${activeConnection._tag}:${connectionRouteId(activeConnection)}`;
}

/**
 * Remote API key submission requires an actively connected, catalog-mapped route over TLS, SSH,
 * relay, or loopback. Missing, disconnected, invalid, unmapped, or plaintext non-loopback active
 * routes are rejected even when the saved primary route is protected.
 */
export function assessOpenAIKeyTransport(
  entry: ConnectionCatalogEntry | null | undefined,
  activeConnection: OpenAIActiveConnection | null | undefined,
  options?: AssessOpenAIKeyTransportOptions,
): OpenAIKeyTransportAssessment {
  if (options?.connected === false || !entry || !activeConnection) {
    return { allowed: false, kind: "unknown" };
  }

  const prepared: PreparedConnection | null = isPreparedConnection(activeConnection)
    ? activeConnection
    : null;
  const activeTarget: ConnectionTarget = isPreparedConnection(activeConnection)
    ? activeConnection.target
    : activeConnection;

  if (
    activeTarget.environmentId !== entry.target.environmentId ||
    (prepared !== null && prepared.environmentId !== entry.target.environmentId)
  ) {
    return { allowed: false, kind: "unknown" };
  }

  const route = resolveActiveRoute(entry, activeTarget);
  if (route === null) {
    return { allowed: false, kind: "unknown" };
  }

  const preparedHttpUrl = prepared ? parseHttpBaseUrl(prepared.httpBaseUrl) : null;
  const preparedSocketUrl = prepared ? parseWsBaseUrl(prepared.socketUrl) : null;
  if (prepared !== null && (preparedHttpUrl === null || preparedSocketUrl === null)) {
    return { allowed: false, kind: "unknown" };
  }

  const routeKind = connectionRouteKind(route);
  if (routeKind === "relay" || routeKind === "ssh") {
    if (preparedHttpUrl !== null && preparedSocketUrl !== null) {
      const protectedPrepared =
        (isLocalLoopbackHost(preparedHttpUrl.hostname) &&
          isLocalLoopbackHost(preparedSocketUrl.hostname)) ||
        (preparedHttpUrl.protocol === "https:" && preparedSocketUrl.protocol === "wss:");
      if (!protectedPrepared) {
        return { allowed: false, kind: "unprotected_remote" };
      }
    }
    return { allowed: true, kind: routeKind };
  }

  const routeHttpUrl = parseHttpBaseUrl(routeHttpBaseUrl(route));
  const routeWsUrl = parseWsBaseUrl(routeWsBaseUrl(route));
  if (routeHttpUrl === null || routeWsUrl === null) {
    return { allowed: false, kind: "unknown" };
  }

  if (
    preparedHttpUrl !== null &&
    preparedSocketUrl !== null &&
    (preparedHttpUrl.hostname !== routeHttpUrl.hostname ||
      preparedSocketUrl.hostname !== routeWsUrl.hostname)
  ) {
    return { allowed: false, kind: "unknown" };
  }

  const allLoopback =
    isLocalLoopbackHost(routeHttpUrl.hostname) &&
    isLocalLoopbackHost(routeWsUrl.hostname) &&
    (preparedHttpUrl === null || isLocalLoopbackHost(preparedHttpUrl.hostname)) &&
    (preparedSocketUrl === null || isLocalLoopbackHost(preparedSocketUrl.hostname));
  if (allLoopback) {
    return { allowed: true, kind: "local" };
  }

  const allTls =
    routeHttpUrl.protocol === "https:" &&
    routeWsUrl.protocol === "wss:" &&
    (preparedHttpUrl === null || preparedHttpUrl.protocol === "https:") &&
    (preparedSocketUrl === null || preparedSocketUrl.protocol === "wss:");
  if (allTls) {
    return { allowed: true, kind: "tls" };
  }

  return { allowed: false, kind: "unprotected_remote" };
}

function readErrorTag(value: unknown): string {
  if (value !== null && typeof value === "object" && "_tag" in value) {
    const tag = (value as { readonly _tag?: unknown })._tag;
    if (typeof tag === "string") return tag;
  }
  return "";
}

function readErrorDiagnosticText(value: unknown): string {
  if (typeof value === "string") return value.toLowerCase();
  if (value instanceof Error) return value.message.toLowerCase();
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const parts: Array<string> = [];
    for (const key of ["code", "kind", "reason", "detail", "message"]) {
      const field = record[key];
      if (typeof field === "string") parts.push(field.toLowerCase());
    }
    return parts.join(" ");
  }
  return "";
}

/** Maps arbitrary auth failures to a closed enum so raw secrets can never reach UI copy. */
export function classifyOpenAIAuthError(failure: unknown): OpenAIAuthErrorCode {
  const tag = readErrorTag(failure);
  if (tag === "EnvironmentAuthorizationError") return "permission_denied";
  if (tag === "Interrupt" || tag === "InterruptedException") return "interrupted";

  const text = readErrorDiagnosticText(failure);
  if (
    text.includes("providers:manage") ||
    text.includes("not authorized") ||
    text.includes("permission denied") ||
    text.includes("forbidden")
  ) {
    return "permission_denied";
  }
  if (text.includes("another client") || text.includes("other client")) {
    return "other_client";
  }
  if (text.includes("expired") || text.includes("timed out") || text.includes("timeout")) {
    return "expired";
  }
  if (
    text.includes("stale") ||
    text.includes("flow not found") ||
    text.includes("interaction not found") ||
    text.includes("no active")
  ) {
    return "stale_session";
  }
  if (text.includes("no priced") || text.includes("no supported") || text.includes("zero priced")) {
    return "no_priced_models";
  }
  if (
    text.includes("invalid_api_key") ||
    text.includes("rejected") ||
    text.includes("incorrect api key") ||
    text.includes("401") ||
    text.includes("unauthorized") ||
    text.includes("corrupt") ||
    text.includes("unreadable")
  ) {
    return "key_rejected";
  }
  if (
    text.includes("access_denied") ||
    text.includes("permission_error") ||
    text.includes("restricted") ||
    text.includes("403")
  ) {
    return "access_restricted";
  }
  if (text.includes("rate_limit") || text.includes("429") || text.includes("too many requests")) {
    return "rate_limited";
  }
  if (
    text.includes("unreachable") ||
    text.includes("network") ||
    text.includes("econnrefused") ||
    text.includes("enotfound") ||
    text.includes("offline") ||
    text.includes("disconnected")
  ) {
    return "unreachable";
  }
  if (text.includes("format") || text.includes("whitespace") || text.includes("1024")) {
    return "invalid_key_format";
  }
  return "unknown";
}

export function openAIAuthErrorMessage(
  code: OpenAIAuthErrorCode,
  resolve: MFunctionType = mFallback,
): string {
  switch (code) {
    case "permission_denied":
      return resolve(
        msg("This session does not have permission to manage providers on this environment."),
      );
    case "unprotected_transport":
      return resolve(
        msg(
          "Connect over HTTPS, SSH, relay, or localhost before sending an OpenAI API key to this environment.",
        ),
      );
    case "stale_session":
      return resolve(
        msg("This key entry session is no longer active. Start again to try once more."),
      );
    case "invalid_key_format":
      return resolve(
        msg("Enter a single OpenAI API key up to 1,024 characters with no spaces or line breaks."),
      );
    case "key_rejected":
      return resolve(
        msg(
          "OpenAI rejected the API key or organization/project scope. Check the key and try again.",
        ),
      );
    case "access_restricted":
      return resolve(
        msg("This OpenAI API key does not have access to the configured organization or project."),
      );
    case "rate_limited":
      return resolve(msg("OpenAI rate-limited verification. Wait a moment and try again."));
    case "unreachable":
      return resolve(
        msg("Could not reach the destination environment or OpenAI API. Check the connection."),
      );
    case "expired":
      return resolve(msg("This sign-in session expired before a key was submitted. Start again."));
    case "other_client":
      return resolve(msg("Another client is currently updating this OpenAI API key."));
    case "no_priced_models":
      return resolve(
        msg("The API key verified, but this project has no supported priced OpenAI models."),
      );
    case "interrupted":
      return resolve(msg("The OpenAI API key request was cancelled."));
    case "unknown":
      return resolve(msg("Could not update the OpenAI API key. Try again."));
  }
}

export function classifyOpenAIProviderStatus(
  provider: ServerProvider,
  auth?: ProviderAuthState | null,
): OpenAIProviderStatusKind {
  if (!provider.enabled) return "disabled";
  if (auth?.phase === "verifying") return "verifying";

  const authMessage = (auth?.message ?? "").toLowerCase();
  const providerMessage = (provider.message ?? "").toLowerCase();
  const combined = `${authMessage} ${providerMessage}`;

  if (combined.includes("another client") || combined.includes("other client")) {
    return "other_client";
  }
  if (combined.includes("expired") && auth?.phase === "failed") {
    return "expired";
  }
  if (
    provider.auth.status === "authenticated" &&
    provider.models.length === 0 &&
    (combined.includes("no supported") ||
      combined.includes("no priced") ||
      provider.status === "warning")
  ) {
    return "no_priced_models";
  }
  if (provider.auth.status === "authenticated") {
    if (provider.models.length === 0) return "no_priced_models";
    return "ready";
  }
  if (
    combined.includes("rejected") ||
    combined.includes("invalid api key") ||
    combined.includes("invalid_api_key") ||
    combined.includes("unreadable") ||
    combined.includes("corrupt") ||
    combined.includes("401")
  ) {
    return "rejected";
  }
  if (
    combined.includes("restricted") ||
    combined.includes("access_denied") ||
    combined.includes("permission") ||
    combined.includes("403")
  ) {
    return "restricted";
  }
  if (
    combined.includes("unreachable") ||
    combined.includes("network") ||
    combined.includes("could not reach")
  ) {
    return "unreachable";
  }
  return "missing";
}

export function openAIProviderStatusMessage(
  kind: OpenAIProviderStatusKind,
  input: { readonly environmentLabel: string; readonly modelCount?: number },
  resolve: MFunctionType = mFallback,
): string {
  switch (kind) {
    case "disabled":
      return resolve(msg("Disabled. Enable this instance to connect an OpenAI API key."));
    case "verifying":
      return resolve(msg("Verifying API key and discovering supported models..."));
    case "missing":
      return resolve(
        msg("No API key saved on {environment}. Add a key to load models.", {
          environment: input.environmentLabel,
        }),
      );
    case "rejected":
      return resolve(
        msg(
          "Saved API key was rejected or could not be read on {environment}. Replace or remove it.",
          { environment: input.environmentLabel },
        ),
      );
    case "restricted":
      return resolve(
        msg(
          "API key access is restricted for the configured organization or project on {environment}.",
          { environment: input.environmentLabel },
        ),
      );
    case "unreachable":
      return resolve(
        msg("Could not reach OpenAI from {environment} during verification.", {
          environment: input.environmentLabel,
        }),
      );
    case "expired":
      return resolve(msg("Key entry session expired. Start again to add a key."));
    case "other_client":
      return resolve(msg("Another client is updating this key."));
    case "no_priced_models":
      return resolve(
        msg("API key verified, but no supported priced models are available in this project."),
      );
    case "ready":
      return input.modelCount !== undefined && input.modelCount > 0
        ? resolve(
            msg("Connected on {environment} ({count, plural, one {# model} other {# models}}).", {
              environment: input.environmentLabel,
              count: input.modelCount,
            }),
          )
        : resolve(msg("Connected on {environment}.", { environment: input.environmentLabel }));
  }
}

/** Supports removing rejected or unreadable credentials whenever the server reports canLogout. */
export function canLogoutProviderAccount(
  provider: Pick<ServerProvider, "auth" | "setup">,
  signedIn: boolean,
): boolean {
  if (provider.auth.canLogout === true) return true;
  if (provider.auth.canLogout === false) return false;
  return signedIn && provider.setup?.canAuthenticate === true;
}

/** Selects one environment-wide localBudget reading across all enabled authenticated OpenAI instances. */
export function selectEnvironmentOpenAILocalBudget(
  providers: ReadonlyArray<ServerProvider>,
): ServerProviderLocalBudgetSnapshot | null {
  let best: {
    readonly checkedAtMs: number;
    readonly budget: ServerProviderLocalBudgetSnapshot;
  } | null = null;
  for (const provider of providers) {
    if (provider.driver !== "openai") continue;
    if (!provider.enabled || provider.auth.status !== "authenticated") continue;
    const budget = provider.usageLimits?.localBudget;
    if (!budget) continue;
    const checkedAtMs = Date.parse(provider.usageLimits?.checkedAt ?? provider.checkedAt);
    const normalizedMs = Number.isNaN(checkedAtMs) ? 0 : checkedAtMs;
    if (best === null || normalizedMs > best.checkedAtMs) {
      best = { checkedAtMs: normalizedMs, budget };
    }
  }
  return best?.budget ?? null;
}

export function computeOpenAIBudgetSummary(
  budget: ServerProviderLocalBudgetSnapshot,
): OpenAIBudgetSummary {
  const overCapMicroUsd = Math.max(
    0,
    budget.totalCommittedMicroUsd - budget.monthlySpendLimitMicroUsd,
  );
  const usedPercent =
    budget.monthlySpendLimitMicroUsd > 0
      ? Math.min(
          100,
          Math.round((budget.totalCommittedMicroUsd / budget.monthlySpendLimitMicroUsd) * 100),
        )
      : 100;
  return {
    monthlySpendLimitMicroUsd: budget.monthlySpendLimitMicroUsd,
    settledSpendMicroUsd: budget.settledSpendMicroUsd,
    activeReservedMicroUsd: budget.activeReservedMicroUsd,
    unresolvedHoldMicroUsd: budget.unresolvedHoldMicroUsd,
    totalCommittedMicroUsd: budget.totalCommittedMicroUsd,
    remainingMicroUsd: budget.remainingMicroUsd,
    overCapMicroUsd,
    blockedByZeroCap: budget.blockedByZeroCap,
    isOverCap: overCapMicroUsd > 0,
    usedPercent,
    activeConcurrentRequests: budget.activeConcurrentRequests,
    maxConcurrentRequests: budget.maxConcurrentRequests,
    maxOutputTokens: budget.maxOutputTokens,
    unresolvedRequestCount: budget.unresolvedRequestCount,
    anchorDay: budget.anchorDay,
    periodStartAt: budget.periodStartAt,
    periodEndAt: budget.periodEndAt,
  };
}

export function openAIBudgetAlert(
  budget: Pick<
    ServerProviderLocalBudgetSnapshot,
    "totalCommittedMicroUsd" | "monthlySpendLimitMicroUsd"
  >,
) {
  if (budget.monthlySpendLimitMicroUsd === 0) return null;
  return (
    [90, 75, 50].find(
      (threshold) =>
        budget.totalCommittedMicroUsd * 100 >= budget.monthlySpendLimitMicroUsd * threshold,
    ) ?? null
  );
}

export function openAIBudgetNotices(
  budget: ServerProviderLocalBudgetSnapshot,
  locale: string,
  resolve: MFunctionType = mFallback,
) {
  const notices: string[] = [];
  const shared = budget.sharedBudget;
  const threshold = Math.max(
    openAIBudgetAlert(budget) ?? 0,
    shared ? (openAIBudgetAlert(shared) ?? 0) : 0,
  );
  if (threshold) notices.push(resolve(msg("Budget alert · {threshold}% committed", { threshold })));
  if (shared?.role === "coordinator")
    notices.push(resolve(msg("This server coordinates the shared budget.")));
  if (shared?.role === "member") {
    notices.push(
      shared.available
        ? resolve(
            msg("Shared budget · {remaining} of {limit} remaining", {
              remaining: formatMicroUsd(shared.remainingMicroUsd, locale),
              limit: formatMicroUsd(shared.monthlySpendLimitMicroUsd, locale),
            }),
          )
        : resolve(msg("Shared budget unavailable. Requests are blocked.")),
    );
  }
  for (const grant of [budget.grant, shared?.role === "member" ? shared.grant : undefined]) {
    if (!grant) continue;
    const active = grant.status === "active" && (!grant.promotionalOnly || grant.noPaidBilling);
    if (active || grant.status === "exhausted") {
      notices.push(
        resolve(
          msg("Grant estimate · {organization} · {amount} remaining · Expires {expiry}", {
            organization: grant.organizationId,
            amount: formatMicroUsd(grant.remainingMicroUsd, locale),
            expiry: formatOpenAIBudgetResetUtc(
              DateTime.formatIso(DateTime.makeUnsafe(grant.expiresAtMs)),
              locale,
            ),
          }),
        ),
      );
      notices.push(
        resolve(
          msg("Balance checked {time}", {
            time: formatOpenAIBudgetResetUtc(
              DateTime.formatIso(DateTime.makeUnsafe(grant.asOfMs)),
              locale,
            ),
          }),
        ),
      );
    }
    if (!active && grant.promotionalOnly) {
      notices.push(
        resolve(msg("Requests blocked. Check the grant balance, expiry and paid billing status.")),
      );
    } else if (!active && grant.status !== "exhausted") {
      notices.push(resolve(msg("Current grant balance unavailable.")));
    }
  }
  return [...new Set(notices)];
}

export function openAIGrantDraft(budget: OpenAIApiBudgetSettings) {
  const grant = budget.promotionalGrant;
  return {
    promotionalOnly: budget.promotionalOnly ?? budget.monthlySpendLimitMicroUsd === 0,
    organizationId: grant?.organizationId ?? "",
    balance: grant ? formatMicroUsdInput(grant.balanceMicroUsd) : "",
    expiry: grant
      ? DateTime.formatIso(DateTime.makeUnsafe(grant.expiresAtMs)).slice(0, 16).replace("T", " ")
      : "",
    confirm: false,
  };
}

export function openAIGrantPatch(
  budget: OpenAIApiBudgetSettings,
  draft: ReturnType<typeof openAIGrantDraft>,
  feed: boolean,
  nowMs: number,
  monthlySpendLimitMicroUsd = budget.monthlySpendLimitMicroUsd,
): OpenAIApiBudgetSettingsPatch | null {
  if (!draft.promotionalOnly) {
    return openAIGrantDraft(budget).promotionalOnly || budget.promotionalGrant
      ? { promotionalOnly: false, promotionalGrant: null }
      : {};
  }
  if (feed) return { promotionalOnly: true, promotionalGrant: null };
  const original = openAIGrantDraft(budget);
  if (
    !draft.confirm &&
    !budget.promotionalGrant &&
    monthlySpendLimitMicroUsd === 0 &&
    !draft.organizationId &&
    !draft.balance &&
    !draft.expiry
  )
    return budget.promotionalOnly === undefined ? {} : { promotionalOnly: true };
  if (
    !draft.confirm &&
    budget.promotionalGrant &&
    budget.promotionalOnly &&
    original.organizationId === draft.organizationId &&
    original.balance === draft.balance &&
    original.expiry === draft.expiry
  )
    return {};
  const organizationId = draft.organizationId.trim();
  const balanceMicroUsd = parseUsdInputToMicroUsd(draft.balance);
  const expiry = draft.expiry.trim().replace(" ", "T");
  const expiresAtMs = Date.parse(expiry + ":00Z");
  if (
    !draft.confirm ||
    !/^org-[A-Za-z0-9_-]{1,128}$/.test(organizationId) ||
    balanceMicroUsd === null ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= nowMs ||
    DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)).slice(0, 16) !== expiry
  )
    return null;
  return {
    promotionalOnly: true,
    promotionalGrant: {
      organizationId,
      balanceMicroUsd,
      expiresAtMs,
      asOfMs: nowMs,
      noPaidBilling: true,
    },
  };
}

export function formatMicroUsd(microUsd: number, locale = "en-US"): string {
  const usd = microUsd / OPENAI_MICRO_USD_PER_USD;
  const absUsd = Math.abs(usd);
  const maximumFractionDigits = absUsd > 0 && absUsd < 0.01 ? 4 : 2;
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits,
  }).format(usd);
}

export function formatMicroUsdInput(microUsd: number): string {
  const usd = microUsd / OPENAI_MICRO_USD_PER_USD;
  if (microUsd === 0) return "0";
  return usd.toFixed(6).replace(/\.?0+$/, "");
}

export function parseUsdInputToMicroUsd(raw: string): number | null {
  const trimmed = raw.trim().replace(/^\$/, "");
  if (!/^\d+(?:\.\d{0,6})?$/.test(trimmed)) return null;
  const [wholePart = "0", fracPart = ""] = trimmed.split(".");
  const whole = Number(wholePart);
  if (!Number.isSafeInteger(whole)) return null;
  const paddedFrac = fracPart.padEnd(6, "0");
  const frac = Number(paddedFrac);
  const microUsd = whole * OPENAI_MICRO_USD_PER_USD + frac;
  if (
    !Number.isSafeInteger(microUsd) ||
    microUsd < 0 ||
    microUsd > OPENAI_MAX_MONTHLY_SPEND_LIMIT_MICRO_USD
  ) {
    return null;
  }
  return microUsd;
}

export function parseBoundedIntInput(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export function formatOpenAIBudgetResetUtc(iso: string, locale = "en-US"): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return `${new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(ms)} UTC`;
}

export * from "./geminiProvider.ts";
