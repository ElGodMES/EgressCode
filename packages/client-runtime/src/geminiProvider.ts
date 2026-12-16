import {
  defaultInstanceIdForDriver,
  GEMINI_GCP_PROJECT_ID_PATTERN,
  GEMINI_MAX_CONCURRENT_REQUESTS,
  GEMINI_MAX_MAX_OUTPUT_TOKENS,
  GEMINI_MAX_MONTHLY_SPEND_LIMIT_MICRO_USD,
  GEMINI_MICRO_USD_PER_USD,
  GEMINI_MIN_CONCURRENT_REQUESTS,
  GEMINI_MIN_MAX_OUTPUT_TOKENS,
  isManagedSettingPath,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type GeminiAuthMode,
  type ManagedPolicySummary,
  type ProviderAuthState,
  type ProviderInstallState,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerProviderLocalBudgetSnapshot,
  type ServerSettings,
} from "@egresscode/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { openAIBudgetAlert } from "./openAIProvider.ts";
import { deriveAvailableInstanceId, deriveInstanceId } from "./providerInstanceIds.ts";

export const GEMINI_DRIVER_KIND = ProviderDriverKind.make("gemini");
export const DEFAULT_GEMINI_INSTANCE_ID = defaultInstanceIdForDriver(GEMINI_DRIVER_KIND);
export const GEMINI_API_KEY_METHOD_ID = "gemini-api-key" as const;
export const GEMINI_API_KEY_MAX_LENGTH = 1024 as const;
export const GEMINI_API_KEYS_DOCS_URL =
  "https://docs.cloud.google.com/gemini/platform/models/start/api-keys";
export const GEMINI_DEVELOPER_BENEFITS_URL = "https://developers.google.com/profile/help/benefits";
export const GEMINI_FREE_CLOUD_FEATURES_URL =
  "https://docs.cloud.google.com/free/docs/free-cloud-features";

export const GEMINI_BUDGET_LIMITS = {
  microUsdPerUsd: GEMINI_MICRO_USD_PER_USD,
  maxMonthlySpendLimitMicroUsd: GEMINI_MAX_MONTHLY_SPEND_LIMIT_MICRO_USD,
  minConcurrentRequests: GEMINI_MIN_CONCURRENT_REQUESTS,
  maxConcurrentRequests: GEMINI_MAX_CONCURRENT_REQUESTS,
  minMaxOutputTokens: GEMINI_MIN_MAX_OUTPUT_TOKENS,
  maxMaxOutputTokens: GEMINI_MAX_MAX_OUTPUT_TOKENS,
} as const;

export type GeminiApiKeyValidationError = "empty" | "invalid_format";

export type GeminiApiKeyValidationResult =
  | { readonly ok: true; readonly apiKey: string }
  | { readonly ok: false; readonly error: GeminiApiKeyValidationError };

export function validateGeminiApiKeyInput(raw: string): GeminiApiKeyValidationResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "empty" };
  }
  if (
    trimmed.length < 10 ||
    trimmed.length > GEMINI_API_KEY_MAX_LENGTH ||
    /[\s\r\n\0]/.test(trimmed) ||
    !/^[\x21-\x7e]+$/.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.startsWith("{") ||
    /^bearer\b/i.test(trimmed)
  ) {
    return { ok: false, error: "invalid_format" };
  }
  return { ok: true, apiKey: trimmed };
}

export type GeminiAuthErrorCode =
  | "permission_denied"
  | "unprotected_transport"
  | "stale_session"
  | "invalid_key_format"
  | "key_rejected"
  | "access_restricted"
  | "api_disabled"
  | "rate_limited"
  | "unreachable"
  | "expired"
  | "other_client"
  | "no_verified_models"
  | "corrupt_credentials"
  | "interrupted"
  | "unknown";

function extractErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === "object") {
    const candidate = error as { readonly detail?: unknown; readonly message?: unknown };
    if (typeof candidate.detail === "string") return candidate.detail;
    if (typeof candidate.message === "string") return candidate.message;
  }
  return "";
}

export function classifyGeminiAuthError(error: unknown): GeminiAuthErrorCode {
  const lower = extractErrorText(error).toLowerCase();
  if (!lower) return "unknown";
  if (lower.includes("unprotected") || lower.includes("https")) return "unprotected_transport";
  if (
    lower.includes("permission") ||
    lower.includes("unauthorized scope") ||
    lower.includes("missing scope") ||
    lower.includes("providers:manage") ||
    lower.includes("forbidden scope")
  ) {
    return "permission_denied";
  }
  if (
    lower.includes("stale") ||
    lower.includes("no active") ||
    lower.includes("flow mismatch") ||
    lower.includes("interaction mismatch") ||
    lower.includes("credentials changed")
  ) {
    return "stale_session";
  }
  if (lower.includes("another client") || lower.includes("already in progress")) {
    return "other_client";
  }
  if (lower.includes("expired") || lower.includes("timed out")) {
    return "expired";
  }
  if (
    lower.includes("enter a google cloud api key") ||
    lower.includes("format is invalid") ||
    lower.includes("invalid api key format")
  ) {
    return "invalid_key_format";
  }
  if (lower.includes("unreadable") || lower.includes("corrupt")) {
    return "corrupt_credentials";
  }
  if (
    lower.includes("aiplatform.googleapis.com") ||
    lower.includes("service_disabled") ||
    lower.includes("api has not been used")
  ) {
    return "api_disabled";
  }
  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("quota") ||
    lower.includes("resource_exhausted")
  ) {
    return "rate_limited";
  }
  if (
    lower.includes("401") ||
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("invalid api key") ||
    lower.includes("rejected") ||
    lower.includes("unauthorized")
  ) {
    return "key_rejected";
  }
  if (lower.includes("403") || lower.includes("forbidden") || lower.includes("access denied")) {
    return "access_restricted";
  }
  if (
    lower.includes("404") ||
    lower.includes("no supported gemini models") ||
    lower.includes("all supported model probes returned 404")
  ) {
    return "no_verified_models";
  }
  if (
    lower.includes("unreachable") ||
    lower.includes("network") ||
    lower.includes("could not reach") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound")
  ) {
    return "unreachable";
  }
  if (lower.includes("interrupt") || lower.includes("cancel")) {
    return "interrupted";
  }
  return "unknown";
}

export function geminiAuthErrorMessage(
  code: GeminiAuthErrorCode,
  resolve: MFunctionType = mFallback,
): string {
  switch (code) {
    case "permission_denied":
      return resolve(
        msg("You do not have permission to manage Gemini API credentials on this environment."),
      );
    case "unprotected_transport":
      return resolve(
        msg(
          "Cannot send an API key over an unencrypted remote connection. Use HTTPS, SSH, or relay.",
        ),
      );
    case "stale_session":
      return resolve(msg("The sign-in session changed. Start API key entry again."));
    case "invalid_key_format":
      return resolve(
        msg("Enter a valid Google Cloud API key without spaces, headers, JSON, or URLs."),
      );
    case "key_rejected":
      return resolve(
        msg(
          "Google Cloud Vertex AI rejected this API key. Check that it is an eligible Google Cloud API key for Vertex AI express mode.",
        ),
      );
    case "access_restricted":
      return resolve(
        msg(
          "This Google Cloud API key lacks Vertex AI express access. Check key restrictions and billing.",
        ),
      );
    case "api_disabled":
      return resolve(
        msg(
          "Vertex AI API (aiplatform.googleapis.com) is not enabled for this Google Cloud API key.",
        ),
      );
    case "rate_limited":
      return resolve(msg("Vertex AI rate limited the verification probe. Try again shortly."));
    case "unreachable":
      return resolve(
        msg("Could not reach Vertex AI from this environment. Check network access and try again."),
      );
    case "expired":
      return resolve(msg("API key entry timed out. Start again and paste the key."));
    case "other_client":
      return resolve(
        msg("Another client is already updating credentials for this Gemini instance."),
      );
    case "no_verified_models":
      return resolve(
        msg("No supported Vertex AI express Gemini models could be verified with this API key."),
      );
    case "corrupt_credentials":
      return resolve(
        msg(
          "Stored Gemini API credentials could not be read. Remove the stored key and add it again.",
        ),
      );
    case "interrupted":
      return resolve(msg("API key entry was cancelled."));
    case "unknown":
      return resolve(msg("Could not verify the Google Cloud API key. Try again."));
  }
}

export type GeminiProjectIdValidationResult =
  | { readonly ok: true; readonly gcpProjectId: string }
  | { readonly ok: false; readonly code: "invalid_format" };

export function validateGeminiProjectIdInput(raw: string): GeminiProjectIdValidationResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, gcpProjectId: "" };
  }
  if (!GEMINI_GCP_PROJECT_ID_PATTERN.test(trimmed)) {
    return { ok: false, code: "invalid_format" };
  }
  return { ok: true, gcpProjectId: trimmed };
}

export function extractGeminiAuthMode(config: unknown): GeminiAuthMode {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return "adc";
  }
  const value = (config as Record<string, unknown>).authMode;
  return value === "api-key" ? "api-key" : "adc";
}

export function extractGeminiProjectId(config: unknown): string {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return "";
  }
  const value = (config as Record<string, unknown>).gcpProjectId;
  return typeof value === "string" ? value.trim() : "";
}

function quoteHostExecutableForDisplay(executablePath: string): string {
  const isWindows = executablePath.includes("\\") || /\.cmd$/i.test(executablePath);
  const safeWord = isWindows ? /^[\w./:\\@=-]+$/ : /^[\w./:@=-]+$/;
  if (safeWord.test(executablePath)) return executablePath;
  if (isWindows) {
    return `& '${executablePath.replace(/['\u2018\u2019]/g, "$&$&")}'`;
  }
  return `'${executablePath.replaceAll("'", "'\\''")}'`;
}

/**
 * Returns the exact host login instruction from `ProviderInstallState` when available,
 * preserving host-quoted paths for managed Google Cloud CLI installs without emitting
 * conflicting PATH-only `gcloud` guidance.
 */
export function extractGeminiAdcLoginGuidance(
  installState: ProviderInstallState | null | undefined,
): string | null {
  if (!installState) return null;
  const trimmedMessage = installState.message?.trim() ?? "";
  if (
    trimmedMessage.length > 0 &&
    (installState.phase === "succeeded" ||
      trimmedMessage.includes("auth application-default login"))
  ) {
    return trimmedMessage;
  }
  if (installState.source === "managed" && installState.executablePath) {
    return `Run ${quoteHostExecutableForDisplay(installState.executablePath)} auth application-default login to sign in with Google Cloud.`;
  }
  if (installState.source === "local") {
    return "Run gcloud auth application-default login to sign in with Google Cloud.";
  }
  return null;
}

export function formatGeminiInstallStatus(
  installState: ProviderInstallState | null | undefined,
  environmentLabel: string,
  resolve: MFunctionType = mFallback,
): string {
  if (!installState) {
    return resolve(
      msg("Checking Google Cloud CLI on {environment}...", { environment: environmentLabel }),
    );
  }
  switch (installState.phase) {
    case "downloading":
      if (installState.totalBytes !== null && installState.totalBytes > 0) {
        return resolve(
          msg("Downloading Google Cloud CLI ({downloaded} MB of {total} MB)...", {
            downloaded: (installState.downloadedBytes / 1_000_000).toFixed(1),
            total: (installState.totalBytes / 1_000_000).toFixed(1),
          }),
        );
      }
      return resolve(
        msg("Downloading Google Cloud CLI ({downloaded} MB)...", {
          downloaded: (installState.downloadedBytes / 1_000_000).toFixed(1),
        }),
      );
    case "extracting":
      return resolve(
        msg("Extracting Google Cloud CLI on {environment}...", { environment: environmentLabel }),
      );
    case "verifying":
      return resolve(
        msg("Verifying Google Cloud CLI on {environment}...", { environment: environmentLabel }),
      );
    case "succeeded":
      if (installState.source === "managed") {
        return installState.installedVersion
          ? resolve(
              msg("Managed Google Cloud CLI v{version} installed on {environment}.", {
                version: installState.installedVersion,
                environment: environmentLabel,
              }),
            )
          : resolve(
              msg("Managed Google Cloud CLI installed on {environment}.", {
                environment: environmentLabel,
              }),
            );
      }
      return installState.installedVersion
        ? resolve(
            msg("Using existing Google Cloud CLI v{version} on {environment}.", {
              version: installState.installedVersion,
              environment: environmentLabel,
            }),
          )
        : resolve(
            msg("Using existing Google Cloud CLI on {environment}.", {
              environment: environmentLabel,
            }),
          );
    case "failed":
      return (
        installState.message?.trim() ||
        resolve(
          msg("Google Cloud CLI installation failed on {environment}. Retry when ready.", {
            environment: environmentLabel,
          }),
        )
      );
    case "cancelled":
      return resolve(
        msg("Google Cloud CLI installation was cancelled on {environment}.", {
          environment: environmentLabel,
        }),
      );
    case "idle":
      if (installState.installedVersion) {
        return installState.source === "managed"
          ? resolve(
              msg("Managed Google Cloud CLI v{version} ready on {environment}.", {
                version: installState.installedVersion,
                environment: environmentLabel,
              }),
            )
          : resolve(
              msg("Google Cloud CLI v{version} detected on {environment}.", {
                version: installState.installedVersion,
                environment: environmentLabel,
              }),
            );
      }
      return resolve(
        msg("Google Cloud CLI is not installed yet on {environment}.", {
          environment: environmentLabel,
        }),
      );
  }
}

export type GeminiProviderStatusKind =
  | "disabled"
  | "missing_api_key"
  | "invalid_api_key"
  | "corrupt_credentials"
  | "missing_project"
  | "verifying"
  | "ready"
  | "no_verified_models"
  | "adc_missing"
  | "access_denied"
  | "api_disabled"
  | "unreachable"
  | "error";

export interface ResolveGeminiProviderStatusInput {
  readonly provider: ServerProvider | null | undefined;
  readonly expectedInstanceId?: ProviderInstanceId | string | undefined;
  /** Pass `null` when settings are loaded and the instance is absent; omit when settings are unavailable. */
  readonly configuredInstance?:
    | Pick<ProviderInstanceConfig, "driver" | "enabled" | "config">
    | null
    | undefined;
  readonly configuredAuthMode?: GeminiAuthMode | undefined;
  readonly configuredProjectId?: string | undefined;
  readonly configuredEnabled?: boolean | undefined;
  readonly authState?: ProviderAuthState | null | undefined;
  /** Unsaved form draft; may suppress verified status/models but never establish verification. */
  readonly pendingDraft?:
    | {
        readonly authMode?: GeminiAuthMode | undefined;
        readonly gcpProjectId?: string | undefined;
        readonly enabled?: boolean | undefined;
      }
    | null
    | undefined;
}

export interface ResolvedGeminiProviderStatus {
  readonly kind: GeminiProviderStatusKind;
  readonly authMode: GeminiAuthMode;
  readonly projectId: string;
  readonly enabled: boolean;
  readonly isSnapshotCurrent: boolean;
  readonly isVerified: boolean;
  readonly verifiedModels: ReadonlyArray<string>;
}

function applyGeminiPendingDraft(
  savedStatus: ResolvedGeminiProviderStatus,
  pendingDraft: ResolveGeminiProviderStatusInput["pendingDraft"],
): ResolvedGeminiProviderStatus {
  if (!pendingDraft || !savedStatus.enabled) {
    return savedStatus;
  }

  const draftAuthMode = pendingDraft.authMode ?? savedStatus.authMode;
  const draftProjectId =
    pendingDraft.gcpProjectId !== undefined ? pendingDraft.gcpProjectId.trim() : undefined;

  if (pendingDraft.enabled === false) {
    return {
      kind: "disabled",
      authMode: draftAuthMode,
      projectId:
        draftAuthMode === "api-key" ? "" : draftProjectId === "" ? "" : savedStatus.projectId,
      enabled: false,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  if (draftAuthMode !== savedStatus.authMode) {
    return {
      kind:
        draftAuthMode === "api-key"
          ? "missing_api_key"
          : draftProjectId === ""
            ? "missing_project"
            : "verifying",
      authMode: draftAuthMode,
      projectId: draftAuthMode === "api-key" ? "" : (draftProjectId ?? savedStatus.projectId),
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  if (draftAuthMode === "api-key") {
    return savedStatus;
  }

  if (draftProjectId !== undefined && draftProjectId.length === 0) {
    return {
      kind: "missing_project",
      authMode: "adc",
      projectId: "",
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  if (
    savedStatus.isVerified &&
    draftProjectId !== undefined &&
    draftProjectId !== savedStatus.projectId
  ) {
    return {
      kind: "verifying",
      authMode: "adc",
      projectId: draftProjectId,
      enabled: true,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  return savedStatus;
}

export function resolveGeminiProviderStatus(
  input: ResolveGeminiProviderStatusInput,
): ResolvedGeminiProviderStatus {
  const { provider, expectedInstanceId, configuredInstance, pendingDraft, authState } = input;

  if (
    configuredInstance !== undefined &&
    configuredInstance !== null &&
    configuredInstance.driver !== GEMINI_DRIVER_KIND
  ) {
    return {
      kind: "error",
      authMode: "adc",
      projectId: "",
      enabled: false,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  const hasConfiguredInstance = configuredInstance !== undefined;
  const savedAuthMode: GeminiAuthMode = hasConfiguredInstance
    ? configuredInstance !== null
      ? extractGeminiAuthMode(configuredInstance.config)
      : "adc"
    : input.configuredAuthMode !== undefined
      ? input.configuredAuthMode
      : provider?.auth.type === "api-key" || provider?.setup?.canAuthenticate === true
        ? "api-key"
        : "adc";

  const savedProjectId = hasConfiguredInstance
    ? configuredInstance !== null
      ? extractGeminiProjectId(configuredInstance.config)
      : ""
    : input.configuredProjectId !== undefined
      ? input.configuredProjectId.trim()
      : undefined;

  if (
    !provider ||
    provider.driver !== GEMINI_DRIVER_KIND ||
    (expectedInstanceId !== undefined && provider.instanceId !== expectedInstanceId)
  ) {
    return {
      kind: "error",
      authMode: savedAuthMode,
      projectId: savedAuthMode === "api-key" ? "" : (savedProjectId ?? ""),
      enabled: false,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  const snapshotWorkspaceId = provider.auth.workspaceId?.trim() ?? "";
  const projectId =
    savedAuthMode === "api-key"
      ? ""
      : savedProjectId !== undefined
        ? savedProjectId
        : snapshotWorkspaceId;

  const savedEnabled = hasConfiguredInstance
    ? configuredInstance !== null
      ? resolveProviderInstanceEnabled(configuredInstance)
      : false
    : input.configuredEnabled !== undefined
      ? input.configuredEnabled
      : provider.enabled;
  const effectiveEnabled = savedEnabled && provider.enabled;

  if (!effectiveEnabled) {
    return {
      kind: "disabled",
      authMode: savedAuthMode,
      projectId,
      enabled: false,
      isSnapshotCurrent: !provider.enabled && savedEnabled === provider.enabled,
      isVerified: false,
      verifiedModels: [],
    };
  }

  if (savedAuthMode === "api-key") {
    const isStaleAdcSnapshot =
      provider.auth.type === "adc" ||
      snapshotWorkspaceId.length > 0 ||
      provider.setup?.canAuthenticate === false;

    if (isStaleAdcSnapshot) {
      return applyGeminiPendingDraft(
        {
          kind: "verifying",
          authMode: "api-key",
          projectId: "",
          enabled: true,
          isSnapshotCurrent: false,
          isVerified: false,
          verifiedModels: [],
        },
        pendingDraft,
      );
    }

    if (authState?.phase === "verifying") {
      return applyGeminiPendingDraft(
        {
          kind: "verifying",
          authMode: "api-key",
          projectId: "",
          enabled: true,
          isSnapshotCurrent: true,
          isVerified: false,
          verifiedModels: [],
        },
        pendingDraft,
      );
    }

    if (provider.auth.status === "authenticated") {
      if (provider.auth.type !== "api-key") {
        return applyGeminiPendingDraft(
          {
            kind: "verifying",
            authMode: "api-key",
            projectId: "",
            enabled: true,
            isSnapshotCurrent: false,
            isVerified: false,
            verifiedModels: [],
          },
          pendingDraft,
        );
      }
      if (provider.models.length > 0) {
        return applyGeminiPendingDraft(
          {
            kind: "ready",
            authMode: "api-key",
            projectId: "",
            enabled: true,
            isSnapshotCurrent: true,
            isVerified: true,
            verifiedModels: provider.models.map((model) => model.slug),
          },
          pendingDraft,
        );
      }
      return applyGeminiPendingDraft(
        {
          kind: "no_verified_models",
          authMode: "api-key",
          projectId: "",
          enabled: true,
          isSnapshotCurrent: true,
          isVerified: false,
          verifiedModels: [],
        },
        pendingDraft,
      );
    }

    const message = (provider.message ?? "").toLowerCase();
    let kind: GeminiProviderStatusKind = "error";
    if (message.includes("verifying vertex ai")) {
      kind = "verifying";
    } else if (
      message.includes("unreadable") ||
      message.includes("corrupt") ||
      message.includes("could not read stored")
    ) {
      kind = "corrupt_credentials";
    } else if (
      message.includes("add a google cloud api key") ||
      message.includes("connect a google cloud api key") ||
      (provider.auth.status === "unauthenticated" &&
        !provider.auth.canLogout &&
        !message.includes("401") &&
        !message.includes("403") &&
        !message.includes("invalid") &&
        !message.includes("rejected"))
    ) {
      kind = "missing_api_key";
    } else if (
      message.includes("aiplatform.googleapis.com") ||
      message.includes("service_disabled") ||
      message.includes("api has not been used")
    ) {
      kind = "api_disabled";
    } else if (
      message.includes("401") ||
      message.includes("api_key_invalid") ||
      message.includes("api key not valid") ||
      message.includes("invalid api key") ||
      message.includes("rejected") ||
      message.includes("unauthorized")
    ) {
      kind = "invalid_api_key";
    } else if (
      message.includes("permission") ||
      message.includes("forbidden") ||
      message.includes("access denied") ||
      message.includes("403")
    ) {
      kind = "access_denied";
    } else if (
      message.includes("unreachable") ||
      message.includes("network") ||
      message.includes("timeout") ||
      message.includes("could not reach")
    ) {
      kind = "unreachable";
    } else if (message.includes("404") || message.includes("no supported gemini models")) {
      kind = "no_verified_models";
    }

    return applyGeminiPendingDraft(
      {
        kind,
        authMode: "api-key",
        projectId: "",
        enabled: true,
        isSnapshotCurrent: true,
        isVerified: false,
        verifiedModels: [],
      },
      pendingDraft,
    );
  }

  // ADC mode
  if (savedProjectId !== undefined && savedProjectId.length === 0) {
    return applyGeminiPendingDraft(
      {
        kind: "missing_project",
        authMode: "adc",
        projectId: "",
        enabled: true,
        isSnapshotCurrent:
          provider.auth.status !== "authenticated" &&
          provider.auth.type !== "api-key" &&
          snapshotWorkspaceId.length === 0 &&
          provider.models.length === 0,
        isVerified: false,
        verifiedModels: [],
      },
      pendingDraft,
    );
  }

  if (provider.auth.status === "authenticated") {
    if (provider.auth.type === "api-key") {
      return applyGeminiPendingDraft(
        {
          kind: "verifying",
          authMode: "adc",
          projectId,
          enabled: true,
          isSnapshotCurrent: false,
          isVerified: false,
          verifiedModels: [],
        },
        pendingDraft,
      );
    }
    if (snapshotWorkspaceId.length === 0) {
      return applyGeminiPendingDraft(
        {
          kind: "error",
          authMode: "adc",
          projectId,
          enabled: true,
          isSnapshotCurrent: false,
          isVerified: false,
          verifiedModels: [],
        },
        pendingDraft,
      );
    }
    if (savedProjectId !== undefined && snapshotWorkspaceId !== savedProjectId) {
      return applyGeminiPendingDraft(
        {
          kind: "verifying",
          authMode: "adc",
          projectId,
          enabled: true,
          isSnapshotCurrent: false,
          isVerified: false,
          verifiedModels: [],
        },
        pendingDraft,
      );
    }
    if (provider.models.length > 0) {
      return applyGeminiPendingDraft(
        {
          kind: "ready",
          authMode: "adc",
          projectId,
          enabled: true,
          isSnapshotCurrent: true,
          isVerified: true,
          verifiedModels: provider.models.map((model) => model.slug),
        },
        pendingDraft,
      );
    }
    return applyGeminiPendingDraft(
      {
        kind: "no_verified_models",
        authMode: "adc",
        projectId,
        enabled: true,
        isSnapshotCurrent: true,
        isVerified: false,
        verifiedModels: [],
      },
      pendingDraft,
    );
  }

  if (provider.setup?.canAuthenticate === true) {
    return applyGeminiPendingDraft(
      {
        kind: "verifying",
        authMode: "adc",
        projectId,
        enabled: true,
        isSnapshotCurrent: false,
        isVerified: false,
        verifiedModels: [],
      },
      pendingDraft,
    );
  }

  if (
    savedProjectId !== undefined &&
    snapshotWorkspaceId.length > 0 &&
    snapshotWorkspaceId !== savedProjectId
  ) {
    return applyGeminiPendingDraft(
      {
        kind: "verifying",
        authMode: "adc",
        projectId,
        enabled: true,
        isSnapshotCurrent: false,
        isVerified: false,
        verifiedModels: [],
      },
      pendingDraft,
    );
  }

  const message = (provider.message ?? "").toLowerCase();
  let kind: GeminiProviderStatusKind = "error";
  if (message.includes("verifying vertex ai")) {
    kind = "verifying";
  } else if (
    projectId.length === 0 &&
    (message.includes("configure a google cloud project") ||
      message.includes("project id") ||
      provider.auth.status === "unauthenticated")
  ) {
    kind = "missing_project";
  } else if (
    message.includes("application default credentials") ||
    message.includes("gcloud auth application-default login") ||
    message.includes("adc") ||
    message.includes("401") ||
    message.includes("unauthenticated")
  ) {
    kind = "adc_missing";
  } else if (
    message.includes("aiplatform.googleapis.com") ||
    message.includes("service_disabled") ||
    message.includes("api has not been used")
  ) {
    kind = "api_disabled";
  } else if (
    message.includes("permission") ||
    message.includes("forbidden") ||
    message.includes("access denied") ||
    message.includes("403")
  ) {
    kind = "access_denied";
  } else if (
    message.includes("unreachable") ||
    message.includes("network") ||
    message.includes("timeout") ||
    message.includes("could not reach")
  ) {
    kind = "unreachable";
  } else if (message.includes("404") || message.includes("no supported gemini models")) {
    kind = "no_verified_models";
  }

  return applyGeminiPendingDraft(
    {
      kind,
      authMode: "adc",
      projectId,
      enabled: true,
      isSnapshotCurrent: true,
      isVerified: false,
      verifiedModels: [],
    },
    pendingDraft,
  );
}

/** Rejects outdated mismatched snapshots returned as the completed result of an explicit refresh. */
export function resolveGeminiRefreshStatus(
  input: ResolveGeminiProviderStatusInput,
): ResolvedGeminiProviderStatus {
  const resolved = resolveGeminiProviderStatus(input);
  if (!resolved.isSnapshotCurrent && resolved.kind === "verifying") {
    return {
      ...resolved,
      kind: "error",
      isVerified: false,
      verifiedModels: [],
    };
  }
  return resolved;
}

export function classifyGeminiProviderStatus(
  provider: ServerProvider,
  configuredProjectId?: string,
  configuredAuthMode?: GeminiAuthMode,
): GeminiProviderStatusKind {
  return resolveGeminiProviderStatus({
    provider,
    ...(configuredProjectId !== undefined ? { configuredProjectId } : {}),
    ...(configuredAuthMode !== undefined ? { configuredAuthMode } : {}),
  }).kind;
}

export function geminiProviderStatusMessage(
  kind: GeminiProviderStatusKind,
  input: {
    readonly environmentLabel: string;
    readonly authMode?: GeminiAuthMode | undefined;
    readonly projectId?: string | undefined;
    readonly modelCount?: number | undefined;
    readonly loginGuidance?: string | null | undefined;
  },
  resolve: MFunctionType = mFallback,
): string {
  const authMode = input.authMode ?? "adc";
  const projectId = input.projectId?.trim();
  const loginGuidance = input.loginGuidance?.trim();
  switch (kind) {
    case "disabled":
      if (authMode === "api-key") {
        return resolve(
          msg(
            "Disabled. Enable this instance and add a Google Cloud API key to verify Vertex AI express access.",
          ),
        );
      }
      return resolve(
        msg("Disabled. Enable this instance and set a Google Cloud project ID to verify access."),
      );
    case "missing_api_key":
      return resolve(
        msg(
          "Add a Google Cloud API key to connect via Vertex AI express mode on {environment}. No project ID or CLI is required.",
          { environment: input.environmentLabel },
        ),
      );
    case "invalid_api_key":
      return resolve(
        msg(
          "The stored Google Cloud API key on {environment} was rejected. Replace or remove the key and try again.",
          { environment: input.environmentLabel },
        ),
      );
    case "corrupt_credentials":
      return resolve(
        msg(
          "Stored Google Cloud API credentials on {environment} could not be read. Remove the stored key and add it again.",
          { environment: input.environmentLabel },
        ),
      );
    case "missing_project":
      return resolve(
        msg(
          "Set a Google Cloud project ID to verify global Vertex AI access with server credentials on {environment}.",
          { environment: input.environmentLabel },
        ),
      );
    case "verifying":
      return resolve(
        msg("Verifying global Vertex AI access on {environment}...", {
          environment: input.environmentLabel,
        }),
      );
    case "ready":
      if (authMode === "api-key") {
        if (input.modelCount !== undefined && input.modelCount > 0) {
          return resolve(
            msg(
              "Verified on {environment} with a Google Cloud API key ({count, plural, one {# model} other {# models}}).",
              {
                environment: input.environmentLabel,
                count: input.modelCount,
              },
            ),
          );
        }
        return resolve(
          msg("Verified on {environment} with a Google Cloud API key.", {
            environment: input.environmentLabel,
          }),
        );
      }
      if (projectId && input.modelCount !== undefined && input.modelCount > 0) {
        return resolve(
          msg(
            "Verified on {environment} for project {project} ({count, plural, one {# model} other {# models}}).",
            {
              environment: input.environmentLabel,
              project: projectId,
              count: input.modelCount,
            },
          ),
        );
      }
      if (input.modelCount !== undefined && input.modelCount > 0) {
        return resolve(
          msg("Verified on {environment} ({count, plural, one {# model} other {# models}}).", {
            environment: input.environmentLabel,
            count: input.modelCount,
          }),
        );
      }
      return resolve(msg("Verified on {environment}.", { environment: input.environmentLabel }));
    case "no_verified_models":
      if (authMode === "api-key") {
        return resolve(
          msg(
            "No supported Vertex AI express Gemini models could be verified with this API key on {environment}.",
            { environment: input.environmentLabel },
          ),
        );
      }
      return projectId
        ? resolve(
            msg(
              "No supported global Vertex AI Gemini models could be verified for project {project} on {environment}.",
              { project: projectId, environment: input.environmentLabel },
            ),
          )
        : resolve(
            msg("No supported global Vertex AI Gemini models could be verified on {environment}.", {
              environment: input.environmentLabel,
            }),
          );
    case "adc_missing":
      if (loginGuidance) {
        return resolve(
          msg(
            "Google Application Default Credentials are missing or expired on {environment}. {guidance}",
            {
              environment: input.environmentLabel,
              guidance: loginGuidance,
            },
          ),
        );
      }
      return resolve(
        msg(
          "Google Application Default Credentials are missing or expired on {environment}. Run gcloud auth application-default login on that server.",
          { environment: input.environmentLabel },
        ),
      );
    case "api_disabled":
      return authMode === "api-key"
        ? resolve(
            msg(
              "Enable aiplatform.googleapis.com (Vertex AI API) and billing for this Google Cloud API key, then test access again.",
            ),
          )
        : resolve(
            msg(
              "Enable aiplatform.googleapis.com (Vertex AI API) and billing on the configured Google Cloud project, then test access again.",
            ),
          );
    case "access_denied":
      return authMode === "api-key"
        ? resolve(
            msg(
              "The Google Cloud API key on {environment} lacks Vertex AI express access. Check key restrictions and billing.",
              { environment: input.environmentLabel },
            ),
          )
        : resolve(
            msg(
              "Server credentials on {environment} lack Vertex AI access to this Google Cloud project. Check IAM permissions and billing.",
              { environment: input.environmentLabel },
            ),
          );
    case "unreachable":
      return resolve(
        msg("Could not reach Vertex AI from {environment}. Check network access and try again.", {
          environment: input.environmentLabel,
        }),
      );
    case "error":
      return authMode === "api-key"
        ? resolve(
            msg(
              "Could not verify Vertex AI express access on {environment}. Check your Google Cloud API key and try again.",
              { environment: input.environmentLabel },
            ),
          )
        : resolve(
            msg(
              "Could not verify Vertex AI access on {environment}. Check the project ID and server credentials.",
              { environment: input.environmentLabel },
            ),
          );
  }
}

/** Selects one environment-wide localBudget reading across enabled authenticated Gemini API instances only. */
export function selectEnvironmentGeminiLocalBudget(
  providers: ReadonlyArray<ServerProvider>,
): ServerProviderLocalBudgetSnapshot | null {
  let best: {
    readonly checkedAtMs: number;
    readonly budget: ServerProviderLocalBudgetSnapshot;
  } | null = null;
  for (const provider of providers) {
    if (provider.driver !== "gemini") continue;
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

export function geminiBudgetNotices(
  budget: ServerProviderLocalBudgetSnapshot,
  resolve: MFunctionType = mFallback,
): ReadonlyArray<string> {
  const threshold = openAIBudgetAlert(budget);
  if (!threshold) return [];
  return [resolve(msg("Budget alert · {threshold}% committed", { threshold }))];
}

export interface GeminiAccountDraft {
  readonly name: string;
  readonly authMode?: GeminiAuthMode | undefined;
  readonly gcpProjectId: string;
  readonly enabled: boolean;
}

function configRecord(instance: ProviderInstanceConfig | undefined): Record<string, unknown> {
  const config = instance?.config;
  return config !== null && typeof config === "object" && !Array.isArray(config)
    ? (config as Record<string, unknown>)
    : {};
}

export function planGeminiAccountSave(
  input: {
    readonly providerInstances: ServerSettings["providerInstances"];
    readonly policy: ManagedPolicySummary | undefined | null;
    readonly instanceId: ProviderInstanceId | null;
    readonly draft: GeminiAccountDraft;
  },
  resolve: MFunctionType = mFallback,
): { readonly mutation: ProviderInstanceMutation } | { readonly error: string } {
  const name = input.draft.name.trim();
  const adding = input.instanceId === null;
  const instanceId =
    input.instanceId ??
    ProviderInstanceId.make(
      deriveAvailableInstanceId(
        (label) => {
          if (!label.trim() || label.trim() === "Gemini API") {
            return GEMINI_DRIVER_KIND;
          }
          return deriveInstanceId(GEMINI_DRIVER_KIND, label) || GEMINI_DRIVER_KIND;
        },
        name || "Gemini API",
        new Set(Object.keys(input.providerInstances)),
      ),
    );
  const existing = Object.hasOwn(input.providerInstances, instanceId)
    ? input.providerInstances[instanceId]
    : undefined;
  if (existing !== undefined && existing.driver !== GEMINI_DRIVER_KIND) {
    return {
      error: resolve(msg("This provider instance is not a Gemini API account.")),
    };
  }
  if (input.policy && isManagedSettingPath(input.policy, `providerInstances.${instanceId}`)) {
    return {
      error: resolve(
        msg("Managed by {organization}.", { organization: input.policy.organization }),
      ),
    };
  }

  const resolvedAuthMode: GeminiAuthMode =
    input.draft.authMode ?? (adding ? "api-key" : extractGeminiAuthMode(existing?.config));

  const validatedProject =
    resolvedAuthMode === "api-key"
      ? ({ ok: true, gcpProjectId: "" } as const)
      : validateGeminiProjectIdInput(input.draft.gcpProjectId);
  if (!validatedProject.ok) {
    return {
      error: resolve(
        msg(
          "Enter a valid Google Cloud project ID (6-30 lowercase letters, digits, or hyphens, starting with a letter and not ending with a hyphen), or leave it blank to clear.",
        ),
      ),
    };
  }

  const current: ProviderInstanceConfig = existing ?? { driver: GEMINI_DRIVER_KIND };
  const {
    driver: _driver,
    displayName: _displayName,
    config: _config,
    enabled: _enabled,
    ...rest
  } = current;
  const {
    gcpProjectId: _previousProjectId,
    authMode: _previousAuthMode,
    apiKey: _stripSecret,
    enabled: _configEnabled,
    ...otherConfig
  } = configRecord(current);
  const preservedProjectId =
    resolvedAuthMode === "api-key"
      ? typeof _previousProjectId === "string" && _previousProjectId.trim().length > 0
        ? _previousProjectId.trim()
        : ""
      : validatedProject.gcpProjectId;
  const nextConfig: Record<string, unknown> = {
    ...otherConfig,
    enabled: input.draft.enabled,
    authMode: resolvedAuthMode,
    ...(preservedProjectId ? { gcpProjectId: preservedProjectId } : {}),
  };
  const instance: ProviderInstanceConfig = {
    ...rest,
    driver: GEMINI_DRIVER_KIND,
    enabled: input.draft.enabled,
    ...(name ? { displayName: name } : {}),
    config: nextConfig,
  };
  return {
    mutation: { operation: adding ? "create" : "upsert", instanceId, instance },
  };
}
