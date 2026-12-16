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
  type ManagedPolicySummary,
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

export function extractGeminiProjectId(config: unknown): string {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return "";
  }
  const value = (config as Record<string, unknown>).gcpProjectId;
  return typeof value === "string" ? value.trim() : "";
}

export type GeminiProviderStatusKind =
  | "disabled"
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
  readonly configuredProjectId?: string | undefined;
  readonly configuredEnabled?: boolean | undefined;
  /** Unsaved form draft; may suppress verified status/models but never establish verification. */
  readonly pendingDraft?:
    | {
        readonly gcpProjectId?: string | undefined;
        readonly enabled?: boolean | undefined;
      }
    | null
    | undefined;
}

export interface ResolvedGeminiProviderStatus {
  readonly kind: GeminiProviderStatusKind;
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

  const draftProjectId =
    pendingDraft.gcpProjectId !== undefined ? pendingDraft.gcpProjectId.trim() : undefined;

  if (pendingDraft.enabled === false) {
    return {
      kind: "disabled",
      projectId: draftProjectId === "" ? "" : savedStatus.projectId,
      enabled: false,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  if (draftProjectId !== undefined && draftProjectId.length === 0) {
    return {
      kind: "missing_project",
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
  const { provider, expectedInstanceId, configuredInstance, pendingDraft } = input;

  if (
    configuredInstance !== undefined &&
    configuredInstance !== null &&
    configuredInstance.driver !== GEMINI_DRIVER_KIND
  ) {
    return {
      kind: "error",
      projectId: "",
      enabled: false,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  const hasConfiguredInstance = configuredInstance !== undefined;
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
      projectId: savedProjectId ?? "",
      enabled: false,
      isSnapshotCurrent: false,
      isVerified: false,
      verifiedModels: [],
    };
  }

  const snapshotWorkspaceId = provider.auth.workspaceId?.trim() ?? "";
  const projectId = savedProjectId !== undefined ? savedProjectId : snapshotWorkspaceId;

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
      projectId,
      enabled: false,
      isSnapshotCurrent: !provider.enabled && savedEnabled === provider.enabled,
      isVerified: false,
      verifiedModels: [],
    };
  }

  if (savedProjectId !== undefined && savedProjectId.length === 0) {
    return applyGeminiPendingDraft(
      {
        kind: "missing_project",
        projectId: "",
        enabled: true,
        isSnapshotCurrent:
          provider.auth.status !== "authenticated" &&
          snapshotWorkspaceId.length === 0 &&
          provider.models.length === 0,
        isVerified: false,
        verifiedModels: [],
      },
      pendingDraft,
    );
  }

  if (provider.auth.status === "authenticated") {
    if (snapshotWorkspaceId.length === 0) {
      return applyGeminiPendingDraft(
        {
          kind: "error",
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
        projectId,
        enabled: true,
        isSnapshotCurrent: true,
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
): GeminiProviderStatusKind {
  return resolveGeminiProviderStatus({
    provider,
    ...(configuredProjectId !== undefined ? { configuredProjectId } : {}),
  }).kind;
}

export function geminiProviderStatusMessage(
  kind: GeminiProviderStatusKind,
  input: {
    readonly environmentLabel: string;
    readonly projectId?: string;
    readonly modelCount?: number;
  },
  resolve: MFunctionType = mFallback,
): string {
  const projectId = input.projectId?.trim();
  switch (kind) {
    case "disabled":
      return resolve(
        msg("Disabled. Enable this instance and set a Google Cloud project ID to verify access."),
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
      return resolve(
        msg(
          "Google Application Default Credentials are missing or expired on {environment}. Run gcloud auth application-default login on that server.",
          { environment: input.environmentLabel },
        ),
      );
    case "api_disabled":
      return resolve(
        msg(
          "Enable aiplatform.googleapis.com (Vertex AI API) and billing on the configured Google Cloud project, then test access again.",
        ),
      );
    case "access_denied":
      return resolve(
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
      return resolve(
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
  const validatedProject = validateGeminiProjectIdInput(input.draft.gcpProjectId);
  if (!validatedProject.ok) {
    return {
      error: resolve(
        msg(
          "Enter a valid Google Cloud project ID (6-30 lowercase letters, digits, or hyphens, starting with a letter and not ending with a hyphen), or leave it blank to clear.",
        ),
      ),
    };
  }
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
    enabled: _configEnabled,
    ...otherConfig
  } = configRecord(current);
  const nextConfig: Record<string, unknown> = {
    ...otherConfig,
    enabled: input.draft.enabled,
    ...(validatedProject.gcpProjectId ? { gcpProjectId: validatedProject.gcpProjectId } : {}),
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
