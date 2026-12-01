import {
  EnvironmentId,
  normalizeSimMemoryText,
  SIM_MEMORY_MAX_DOMAIN_LENGTH,
  SIM_MEMORY_MAX_GROUP_LENGTH,
  SIM_MEMORY_MAX_ID_LENGTH,
  SIM_MEMORY_MAX_IDENTIFIER_LENGTH,
  SIM_MEMORY_SCOPES,
  SIM_MEMORY_STATUSES,
  simLegacyRecordKey,
  type ProjectId,
  type ProviderInstanceId,
  type SimMemoryCreateInput,
  type SimMemoryErrorReason,
  type SimMemoryRecordObservationInput,
  type SimMemoryReviseInput,
  type SimMemoryReviseMode,
  type SimMemoryScope,
  type SimMemorySetScopeInput,
  type SimMemorySetStatusInput,
  type SimMemorySetStatusValue,
  type SimMemoryStatus,
} from "@egresscode/contracts";
import {
  findSimMemoryRecord,
  isCanonicalSimMemoryDomain,
  selectLatestRevisionRecords,
  type SimMemoryEnvironmentRecord,
  type SimMemoryFilterFacets,
  type SimMemoryLedgerFilter,
  type SimMemoryLedgerKpiSummary,
  type SimMemoryProblemGroup,
  type SimMemoryRecordKey,
  type SimMemoryRecordLineage,
  type SimMemoryRecordStatsSummary,
  type SimModelStatSummary,
} from "@egresscode/client-runtime/sim-memory-presentation";
import { defaultParseSearch } from "@tanstack/react-router";

import { validateSettingsScopeSearch, type SettingsScopeSearch } from "../settingsScope";
import { getDerivedSettingsRouteMachine } from "../settingsScopeNavigation";

export type {
  SimMemoryEnvironmentRecord,
  SimMemoryFilterFacets,
  SimMemoryLedgerFilter,
  SimMemoryLedgerKpiSummary,
  SimMemoryProblemGroup,
  SimMemoryRecordKey,
  SimMemoryRecordLineage,
  SimMemoryRecordStatsSummary,
  SimModelStatSummary,
};

export type SimMemoryLedgerAction = "create";

export interface SimMemoryLedgerSearch extends SettingsScopeSearch {
  environmentId?: EnvironmentId | undefined;
  recordEnvironmentId?: EnvironmentId | undefined;
  recordId?: string | undefined;
  problemGroup?: string | undefined;
  model?: string | undefined;
  domain?: string | undefined;
  scope?: SimMemoryScope | undefined;
  status?: SimMemoryStatus | undefined;
  action?: SimMemoryLedgerAction | undefined;
}

export type SimMemoryViewMode = "grouped" | "list";

export interface SimMemoryEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface SimMemoryProjectOption {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly label: string;
  readonly workspaceRoot?: string | undefined;
}

export interface SimMemoryModelOption {
  readonly model: string;
  readonly label?: string | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly providerLabel?: string | undefined;
}

export interface SimMemoryActionPermissions {
  readonly canCreate: boolean;
  readonly canRevise: boolean;
  readonly canSetScope: boolean;
  readonly canSetStatus: boolean;
  readonly canRecordObservation: boolean;
}

export interface SimMemoryDialogError {
  readonly message: string;
  readonly reason?: SimMemoryErrorReason | undefined;
  readonly isStaleRevision?: boolean | undefined;
}

export type SimMemoryCreateDto =
  | (Omit<SimMemoryCreateInput, "requestId" | "scope" | "projectId"> & {
      readonly scope: "project";
      readonly projectId: ProjectId;
    })
  | (Omit<SimMemoryCreateInput, "requestId" | "scope" | "projectId"> & {
      readonly scope: "global";
      readonly projectId?: undefined;
    });

export type SimMemoryReviseDto = Omit<SimMemoryReviseInput, "requestId">;

export type SimMemoryRecordObservationDto = Omit<SimMemoryRecordObservationInput, "requestId">;

export type SimMemorySetScopeDto =
  | (Omit<SimMemorySetScopeInput, "requestId" | "scope" | "projectId"> & {
      readonly scope: "project";
      readonly projectId: ProjectId;
    })
  | (Omit<SimMemorySetScopeInput, "requestId" | "scope" | "projectId"> & {
      readonly scope: "global";
      readonly projectId?: undefined;
    });

export type SimMemorySetStatusDto = Omit<SimMemorySetStatusInput, "requestId">;

export type SimMemoryEditorMode =
  | {
      readonly kind: "create";
      readonly defaultEnvironmentId?: EnvironmentId | undefined;
      readonly defaultProjectId?: ProjectId | undefined;
      readonly defaultScope?: SimMemoryScope | undefined;
      readonly defaultDomain?: string | undefined;
      readonly defaultProblemGroup?: string | undefined;
    }
  | {
      readonly kind: "revise";
      readonly entry: SimMemoryEnvironmentRecord;
      readonly defaultMode?: SimMemoryReviseMode | undefined;
    };

export type SimMemoryEditorSubmission =
  | {
      readonly kind: "create";
      readonly environmentId: EnvironmentId;
      readonly dto: SimMemoryCreateDto;
    }
  | {
      readonly kind: "revise";
      readonly environmentId: EnvironmentId;
      readonly dto: SimMemoryReviseDto;
    };

export interface SimMemoryObservationSubmission {
  readonly kind: "recordObservation";
  readonly environmentId: EnvironmentId;
  readonly dto: SimMemoryRecordObservationDto;
}

export type SimMemoryConfirmAction =
  | {
      readonly kind: "promote";
      readonly entry: SimMemoryEnvironmentRecord;
    }
  | {
      readonly kind: "demote";
      readonly entry: SimMemoryEnvironmentRecord;
      readonly defaultProjectId?: ProjectId | undefined;
    }
  | {
      readonly kind: "retire";
      readonly entry: SimMemoryEnvironmentRecord;
    }
  | {
      readonly kind: "reactivate";
      readonly entry: SimMemoryEnvironmentRecord;
    };

export type SimMemoryConfirmActionSubmission =
  | {
      readonly kind: "setScope";
      readonly environmentId: EnvironmentId;
      readonly dto: SimMemorySetScopeDto;
    }
  | {
      readonly kind: "setStatus";
      readonly environmentId: EnvironmentId;
      readonly dto: SimMemorySetStatusDto;
    };

export interface SimMemoryKpiStripProps {
  readonly summary: SimMemoryLedgerKpiSummary;
  readonly hasActiveFilters?: boolean | undefined;
  readonly totalUnfilteredCount?: number | undefined;
  readonly isLoading?: boolean | undefined;
}

export interface SimMemoryFilterBarProps {
  readonly filter: SimMemoryLedgerFilter;
  readonly facets: SimMemoryFilterFacets;
  readonly viewMode: SimMemoryViewMode;
  readonly environments?: ReadonlyArray<SimMemoryEnvironmentOption> | undefined;
  readonly totalCount: number;
  readonly filteredCount: number;
  readonly onFilterChange: (next: SimMemoryLedgerFilter) => void;
  readonly onClearFilters: () => void;
  readonly onViewModeChange: (mode: SimMemoryViewMode) => void;
}

export interface SimMemoryRecordCardProps {
  readonly entry: SimMemoryEnvironmentRecord;
  readonly selected: boolean;
  readonly environmentLabel?: string | undefined;
  readonly projectLabel?: string | undefined;
  readonly showEnvironmentBadge?: boolean | undefined;
  readonly showProblemGroupBadge?: boolean | undefined;
  readonly onSelect: (key: SimMemoryRecordKey) => void;
}

export interface SimMemoryProblemGroupSectionProps {
  readonly group: SimMemoryProblemGroup;
  readonly selectedKey: SimMemoryRecordKey | null;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly projectLabels?: ReadonlyMap<string, string> | undefined;
  readonly showEnvironmentBadge?: boolean | undefined;
  readonly defaultCollapsed?: boolean | undefined;
  readonly onSelectRecord: (key: SimMemoryRecordKey) => void;
}

export interface SimMemoryDetailSheetProps {
  readonly entry: SimMemoryEnvironmentRecord | null;
  readonly open: boolean;
  readonly lineage: SimMemoryRecordLineage | null;
  readonly environmentLabel?: string | undefined;
  readonly projectLabel?: string | undefined;
  readonly permissions: SimMemoryActionPermissions;
  readonly isBusy?: boolean | undefined;
  readonly staleNotice?: string | undefined;
  readonly onClose: () => void;
  readonly onSelectRecord: (key: SimMemoryRecordKey) => void;
  readonly onRevise: (entry: SimMemoryEnvironmentRecord, mode: SimMemoryReviseMode) => void;
  readonly onRecordObservation: (entry: SimMemoryEnvironmentRecord) => void;
  readonly onRequestScopeChange: (
    entry: SimMemoryEnvironmentRecord,
    nextScope: SimMemoryScope,
  ) => void;
  readonly onRequestStatusChange: (
    entry: SimMemoryEnvironmentRecord,
    nextStatus: SimMemorySetStatusValue,
  ) => void;
}

export interface SimMemoryEditorDialogProps {
  readonly open: boolean;
  readonly mode: SimMemoryEditorMode | null;
  readonly environments: ReadonlyArray<SimMemoryEnvironmentOption>;
  readonly projects: ReadonlyArray<SimMemoryProjectOption>;
  readonly suggestedDomains: ReadonlyArray<string>;
  readonly suggestedProblemGroups?: ReadonlyArray<string> | undefined;
  readonly modelOptions?: ReadonlyArray<SimMemoryModelOption> | undefined;
  readonly canSubmit: boolean;
  readonly readOnlyReason?: string | undefined;
  readonly isSubmitting?: boolean | undefined;
  readonly error?: SimMemoryDialogError | null | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (submission: SimMemoryEditorSubmission) => Promise<void> | void;
  readonly onRefreshLatest?: (key: SimMemoryRecordKey) => void;
}

export interface SimMemoryObservationDialogProps {
  readonly open: boolean;
  readonly entry: SimMemoryEnvironmentRecord | null;
  readonly environmentLabel?: string | undefined;
  readonly modelOptions?: ReadonlyArray<SimMemoryModelOption> | undefined;
  readonly defaultModel?: string | undefined;
  readonly defaultProviderInstanceId?: ProviderInstanceId | undefined;
  readonly canSubmit: boolean;
  readonly readOnlyReason?: string | undefined;
  readonly isSubmitting?: boolean | undefined;
  readonly error?: SimMemoryDialogError | null | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (submission: SimMemoryObservationSubmission) => Promise<void> | void;
}

export interface SimMemoryConfirmActionDialogProps {
  readonly open: boolean;
  readonly action: SimMemoryConfirmAction | null;
  readonly environmentLabel?: string | undefined;
  readonly projects: ReadonlyArray<SimMemoryProjectOption>;
  readonly canSubmit: boolean;
  readonly readOnlyReason?: string | undefined;
  readonly isSubmitting?: boolean | undefined;
  readonly error?: SimMemoryDialogError | null | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (submission: SimMemoryConfirmActionSubmission) => Promise<void> | void;
  readonly onRefreshLatest?: (key: SimMemoryRecordKey) => void;
}

export interface SimMemoryLedgerPanelProps {
  readonly search: SimMemoryLedgerSearch;
  readonly onSearchChange: (
    updater: (previous: SimMemoryLedgerSearch) => SimMemoryLedgerSearch,
    options?: { readonly replace?: boolean | undefined },
  ) => void;
}

export type SimMemorySelectionResolution =
  | {
      readonly kind: "none";
    }
  | {
      readonly kind: "selected";
      readonly key: SimMemoryRecordKey;
      readonly entry: SimMemoryEnvironmentRecord;
    }
  | {
      readonly kind: "ambiguous";
      readonly recordId: string;
      readonly candidates: ReadonlyArray<SimMemoryEnvironmentRecord>;
    }
  | {
      readonly kind: "unresolved";
      readonly key: SimMemoryRecordKey | null;
      readonly recordId: string;
      readonly incompleteEnvironmentIds: ReadonlyArray<EnvironmentId>;
    }
  | {
      readonly kind: "stale";
      readonly key: SimMemoryRecordKey | null;
      readonly recordId: string;
      readonly reason: "not_found" | "environment_out_of_scope";
    };

export interface SimMemorySelectionOptions {
  readonly allowedEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
  readonly incompleteEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
}

export interface AuthorizedDistilledLessonInput {
  readonly distilledLessonId: string;
  readonly projectId?: ProjectId | undefined;
  readonly authorizedProjectIds: ReadonlyArray<ProjectId>;
}

export type AuthorizedDistilledLegacyKeyResolution =
  | {
      readonly kind: "resolved";
      readonly projectId: ProjectId;
      readonly lessonId: string;
      readonly legacyRecordId: string;
    }
  | {
      readonly kind: "invalid";
      readonly reason: "invalid_lesson_id";
    }
  | {
      readonly kind: "unauthorized";
      readonly reason: "missing_project_identity" | "project_not_authorized";
    };

export interface DistilledLessonLookupInput extends AuthorizedDistilledLessonInput {
  readonly environmentId: EnvironmentId;
}

export type DistilledLessonResolution =
  | {
      readonly kind: "resolved";
      readonly key: SimMemoryRecordKey;
      readonly entry: SimMemoryEnvironmentRecord;
      readonly projectId: ProjectId;
      readonly lessonId: string;
      readonly legacyRecordId: string;
    }
  | {
      readonly kind: "invalid";
      readonly reason: "invalid_lesson_id" | "invalid_environment_id";
    }
  | {
      readonly kind: "unauthorized";
      readonly reason: "missing_project_identity" | "project_not_authorized";
    }
  | {
      readonly kind: "ambiguous";
      readonly projectId: ProjectId;
      readonly lessonId: string;
      readonly legacyRecordId: string;
      readonly candidates: ReadonlyArray<SimMemoryEnvironmentRecord>;
    }
  | {
      readonly kind: "stale";
      readonly projectId: ProjectId;
      readonly lessonId: string;
      readonly legacyRecordId: string;
      readonly reason: "not_found";
    };

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const SIM_MEMORY_SCOPE_SET: ReadonlySet<string> = new Set(SIM_MEMORY_SCOPES);
const SIM_MEMORY_STATUS_SET: ReadonlySet<string> = new Set(SIM_MEMORY_STATUSES);
const KNOWN_MEMORY_LEDGER_SEARCH_KEYS: ReadonlySet<string> = new Set([
  "project",
  "machine",
  "checkout",
  "environmentId",
  "recordEnvironmentId",
  "recordId",
  "problemGroup",
  "model",
  "domain",
  "scope",
  "status",
  "action",
]);
function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isWellFormedString(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function validateTrimmedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value) || !isWellFormedString(value)) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return undefined;
  }
  return trimmed;
}

function validateNormalizedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value) || !isWellFormedString(value)) {
    return undefined;
  }
  const normalized = normalizeSimMemoryText(value).normalize("NFC");
  if (normalized.length === 0 || normalized.length > maxLength) {
    return undefined;
  }
  return normalized;
}

function validateDomainParam(value: unknown): string | undefined {
  const normalized = validateNormalizedText(value, SIM_MEMORY_MAX_DOMAIN_LENGTH);
  if (normalized === undefined) {
    return undefined;
  }
  const canonical = normalized.toLowerCase();
  return isCanonicalSimMemoryDomain(canonical) ? canonical : normalized;
}

function validateModelParam(value: unknown): string | undefined {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value) || !isWellFormedString(value)) {
    return undefined;
  }
  const normalized = value.trim().normalize("NFC");
  if (normalized.length === 0 || normalized.length > SIM_MEMORY_MAX_IDENTIFIER_LENGTH) {
    return undefined;
  }
  return normalized;
}

function validateScopeParam(value: unknown): SimMemoryScope | undefined {
  return typeof value === "string" && SIM_MEMORY_SCOPE_SET.has(value)
    ? (value as SimMemoryScope)
    : undefined;
}

function validateStatusParam(value: unknown): SimMemoryStatus | undefined {
  return typeof value === "string" && SIM_MEMORY_STATUS_SET.has(value)
    ? (value as SimMemoryStatus)
    : undefined;
}

function validateActionParam(value: unknown): SimMemoryLedgerAction | undefined {
  return value === "create" ? "create" : undefined;
}

function validatedField<K extends string, V>(
  source: Record<string, unknown>,
  key: K,
  value: V | undefined,
): Partial<Record<K, V | undefined>> {
  if (value !== undefined) {
    return { [key]: value } as Partial<Record<K, V | undefined>>;
  }
  // Override malformed values from unvalidated ancestor routes (e.g. __root) with undefined.
  return Object.hasOwn(source, key) && source[key] !== undefined
    ? ({ [key]: undefined } as Partial<Record<K, V | undefined>>)
    : {};
}

/** Validates SIM memory ledger route search while preserving parent settings scope keys. */
export function validateMemoryLedgerSearch(raw: Record<string, unknown>): SimMemoryLedgerSearch {
  const source = typeof raw === "object" && raw !== null ? raw : {};
  const hasExplicitEnvironmentId =
    Object.hasOwn(source, "environmentId") && source.environmentId !== undefined;
  const rawEnvironmentId = validateTrimmedString(source.environmentId, SIM_MEMORY_MAX_ID_LENGTH);
  const environmentId =
    rawEnvironmentId === undefined ? undefined : EnvironmentId.make(rawEnvironmentId);
  const hasInvalidExplicitEnvironmentId = hasExplicitEnvironmentId && environmentId === undefined;

  const hasExplicitRecordEnvironmentId =
    Object.hasOwn(source, "recordEnvironmentId") && source.recordEnvironmentId !== undefined;
  const rawRecordEnvironmentId = validateTrimmedString(
    source.recordEnvironmentId,
    SIM_MEMORY_MAX_ID_LENGTH,
  );
  const parsedRecordEnvironmentId =
    rawRecordEnvironmentId === undefined ? undefined : EnvironmentId.make(rawRecordEnvironmentId);
  const hasInvalidExplicitRecordEnvironmentId =
    hasExplicitRecordEnvironmentId && parsedRecordEnvironmentId === undefined;

  const derivedMachine = getDerivedSettingsRouteMachine(source);
  const parentScope = validateSettingsScopeSearch(
    derivedMachine !== undefined ? { ...source, machine: undefined } : source,
  );
  const project =
    parentScope.project !== undefined && isWellFormedString(parentScope.project)
      ? parentScope.project
      : undefined;
  const parentMachine =
    parentScope.machine !== undefined && isWellFormedString(parentScope.machine)
      ? parentScope.machine
      : undefined;
  const checkout =
    parentScope.checkout !== undefined && isWellFormedString(parentScope.checkout)
      ? parentScope.checkout
      : undefined;
  const hasInvalidExplicitParentScope =
    (Object.hasOwn(source, "project") && source.project !== undefined && project === undefined) ||
    (derivedMachine === undefined &&
      Object.hasOwn(source, "machine") &&
      source.machine !== undefined &&
      parentMachine === undefined) ||
    (Object.hasOwn(source, "checkout") && source.checkout !== undefined && checkout === undefined);
  const hasInvalidExplicitTarget =
    hasInvalidExplicitEnvironmentId ||
    hasInvalidExplicitRecordEnvironmentId ||
    hasInvalidExplicitParentScope;

  const recordId = hasInvalidExplicitTarget
    ? undefined
    : validateTrimmedString(source.recordId, SIM_MEMORY_MAX_ID_LENGTH);

  let finalRecordEnvironmentId: EnvironmentId | undefined;
  let finalEnvironmentId: EnvironmentId | undefined;
  let machine: string | undefined;
  if (recordId === undefined) {
    finalRecordEnvironmentId = undefined;
    finalEnvironmentId = environmentId;
    machine =
      derivedMachine !== undefined
        ? project === undefined && environmentId !== undefined
          ? environmentId
          : undefined
        : parentMachine;
  } else if (
    parsedRecordEnvironmentId === undefined &&
    environmentId !== undefined &&
    project === undefined &&
    parentMachine === undefined &&
    checkout === undefined
  ) {
    finalRecordEnvironmentId = environmentId;
    finalEnvironmentId = undefined;
    machine = undefined;
  } else {
    finalRecordEnvironmentId = parsedRecordEnvironmentId;
    finalEnvironmentId = environmentId;
    machine =
      derivedMachine !== undefined
        ? project === undefined && environmentId !== undefined
          ? environmentId
          : undefined
        : parentMachine;
  }

  const hasMalformedPreservedMachine =
    machine !== undefined &&
    (CONTROL_CHAR_RE.test(machine) ||
      machine !== machine.trim() ||
      machine.length > SIM_MEMORY_MAX_ID_LENGTH);
  const problemGroup = validateNormalizedText(source.problemGroup, SIM_MEMORY_MAX_GROUP_LENGTH);
  const model = validateModelParam(source.model);
  const domain = validateDomainParam(source.domain);
  const scope = validateScopeParam(source.scope);
  const status = validateStatusParam(source.status);
  const hasInvalidExplicitFilterOrRecord =
    (Object.hasOwn(source, "recordId") &&
      source.recordId !== undefined &&
      recordId === undefined) ||
    (Object.hasOwn(source, "problemGroup") &&
      source.problemGroup !== undefined &&
      problemGroup === undefined) ||
    (Object.hasOwn(source, "model") && source.model !== undefined && model === undefined) ||
    (Object.hasOwn(source, "domain") && source.domain !== undefined && domain === undefined) ||
    (Object.hasOwn(source, "scope") && source.scope !== undefined && scope === undefined) ||
    (Object.hasOwn(source, "status") && source.status !== undefined && status === undefined);
  const action =
    hasInvalidExplicitTarget || hasMalformedPreservedMachine || hasInvalidExplicitFilterOrRecord
      ? undefined
      : validateActionParam(source.action);

  const validated: Record<string, unknown> = {
    ...validatedField(source, "project", project),
    ...validatedField(source, "machine", machine),
    ...validatedField(source, "checkout", checkout),
    ...validatedField(source, "environmentId", finalEnvironmentId),
    ...validatedField(source, "recordEnvironmentId", finalRecordEnvironmentId),
    ...validatedField(source, "recordId", recordId),
    ...validatedField(source, "problemGroup", problemGroup),
    ...validatedField(source, "model", model),
    ...validatedField(source, "domain", domain),
    ...validatedField(source, "scope", scope),
    ...validatedField(source, "status", status),
    ...validatedField(source, "action", action),
  };

  // Override unknown keys (including __proto__/constructor/prototype) safely so router redirects strip them.
  for (const key of Object.keys(source)) {
    if (!KNOWN_MEMORY_LEDGER_SEARCH_KEYS.has(key) && source[key] !== undefined) {
      setOwnProperty(validated, key, undefined);
    }
  }

  return validated as SimMemoryLedgerSearch;
}

const LEDGER_SEARCH_KEYS = [
  "environmentId",
  "recordEnvironmentId",
  "recordId",
  "problemGroup",
  "model",
  "domain",
  "scope",
  "status",
  "action",
] as const;

function matchesSearchParamValue(
  rawValues: ReadonlyArray<string>,
  canonicalValue: string | undefined,
): boolean {
  if (canonicalValue === undefined) {
    return rawValues.length === 0;
  }
  if (rawValues.length !== 1) {
    return false;
  }
  const raw = rawValues[0]!;
  return raw === canonicalValue || raw === JSON.stringify(canonicalValue);
}

function encodeRouterSearchValue(value: string): string | undefined {
  if (!isWellFormedString(value)) {
    return undefined;
  }
  try {
    JSON.parse(value);
    return JSON.stringify(value);
  } catch {
    return value;
  }
}

function buildMemoryLedgerRedirectHref(
  canonical: SimMemoryLedgerSearch,
  clearInheritedScope: boolean,
): string {
  const entries: Array<[string, string]> = [];
  const orderedKeys = ["project", "machine", "checkout", ...LEDGER_SEARCH_KEYS] as const;
  for (const key of orderedKeys) {
    const value = canonical[key];
    if (value !== undefined) {
      const encoded = encodeRouterSearchValue(value);
      if (encoded !== undefined) {
        entries.push([key, encoded]);
      }
    }
  }
  const hasTargetInputKey =
    (canonical.project !== undefined && isWellFormedString(canonical.project)) ||
    (canonical.machine !== undefined && isWellFormedString(canonical.machine)) ||
    (canonical.checkout !== undefined && isWellFormedString(canonical.checkout)) ||
    (canonical.environmentId !== undefined && isWellFormedString(canonical.environmentId));
  if (!hasTargetInputKey && clearInheritedScope) {
    // Explicit empty machine clears inherited parent scope in retainSettingsScope, then strips to undefined.
    entries.unshift(["machine", ""]);
  }
  if (entries.length === 0) {
    return "/settings/memory";
  }
  const query = entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `/settings/memory?${query}`;
}

/**
 * Normalizes `/settings/memory` search locally during `beforeLoad` (covering browser initial loads
 * where parent `validateSettingsRouteSearch` runs before child `validateSearch`).
 * Returns a relative redirect `href` when normalization is needed, or `null` when already canonical.
 * Never overrides an explicitly supplied `machine` query parameter.
 */
export function resolveMemoryLedgerBeforeLoadRedirect(input: {
  readonly searchStr: string;
  readonly search: SimMemoryLedgerSearch;
}): string | null {
  const params = new URLSearchParams(input.searchStr);
  const rawSearch: Record<string, unknown> = { ...defaultParseSearch(input.searchStr) };
  const hasRawKey = (key: string): boolean => Object.prototype.hasOwnProperty.call(rawSearch, key);
  const hasExplicitMachine = hasRawKey("machine");

  let targetProject: string | undefined;
  let targetMachine: string | undefined;
  let targetCheckout: string | undefined;
  let clean: SimMemoryLedgerSearch;

  const hasRejectedTarget =
    (hasRawKey("project") &&
      rawSearch["project"] !== undefined &&
      input.search.project === undefined) ||
    (hasRawKey("checkout") &&
      rawSearch["checkout"] !== undefined &&
      input.search.checkout === undefined) ||
    (hasRawKey("environmentId") &&
      rawSearch["environmentId"] !== undefined &&
      input.search.environmentId === undefined &&
      (hasRawKey("recordEnvironmentId") || input.search.recordEnvironmentId === undefined)) ||
    (hasRawKey("recordEnvironmentId") &&
      rawSearch["recordEnvironmentId"] !== undefined &&
      input.search.recordEnvironmentId === undefined);
  const hasRejectedFilterOrRecord =
    (hasRawKey("recordId") &&
      rawSearch["recordId"] !== undefined &&
      input.search.recordId === undefined) ||
    (hasRawKey("problemGroup") &&
      rawSearch["problemGroup"] !== undefined &&
      input.search.problemGroup === undefined) ||
    (hasRawKey("model") && rawSearch["model"] !== undefined && input.search.model === undefined) ||
    (hasRawKey("domain") &&
      rawSearch["domain"] !== undefined &&
      input.search.domain === undefined) ||
    (hasRawKey("scope") && rawSearch["scope"] !== undefined && input.search.scope === undefined) ||
    (hasRawKey("status") && rawSearch["status"] !== undefined && input.search.status === undefined);

  if (hasExplicitMachine) {
    const revalidatedInput: Record<string, unknown> = { ...input.search };
    if (hasRejectedTarget) {
      revalidatedInput.recordId = undefined;
      revalidatedInput.action = undefined;
    } else if (hasRejectedFilterOrRecord) {
      revalidatedInput.action = undefined;
    }
    clean = validateMemoryLedgerSearch(revalidatedInput);
    targetProject = clean.project;
    targetMachine = clean.machine;
    targetCheckout = clean.checkout;
  } else {
    const revalidatedInput: Record<string, unknown> = {
      ...input.search,
      machine: undefined,
    };
    if (hasRejectedTarget) {
      revalidatedInput.recordId = undefined;
      revalidatedInput.action = undefined;
    } else if (hasRejectedFilterOrRecord) {
      revalidatedInput.action = undefined;
    } else if (hasRawKey("action") && input.search.action === undefined) {
      revalidatedInput.action = rawSearch["action"];
    }
    clean = validateMemoryLedgerSearch(revalidatedInput);
    targetProject = clean.project;
    targetCheckout = clean.checkout;
    targetMachine =
      clean.project === undefined && typeof clean.environmentId === "string"
        ? clean.environmentId
        : undefined;
  }

  const canonical: SimMemoryLedgerSearch = {
    project: targetProject,
    machine: targetMachine,
    checkout: targetCheckout,
    ...(clean.environmentId === undefined ? {} : { environmentId: clean.environmentId }),
    ...(clean.recordEnvironmentId === undefined
      ? {}
      : { recordEnvironmentId: clean.recordEnvironmentId }),
    ...(clean.recordId === undefined ? {} : { recordId: clean.recordId }),
    ...(clean.problemGroup === undefined ? {} : { problemGroup: clean.problemGroup }),
    ...(clean.model === undefined ? {} : { model: clean.model }),
    ...(clean.domain === undefined ? {} : { domain: clean.domain }),
    ...(clean.scope === undefined ? {} : { scope: clean.scope }),
    ...(clean.status === undefined ? {} : { status: clean.status }),
    ...(clean.action === undefined ? {} : { action: clean.action }),
  };

  const hasExplicitParentScope =
    hasRawKey("project") || hasExplicitMachine || hasRawKey("checkout");
  const clearInheritedScope =
    hasExplicitParentScope &&
    (input.search.project !== undefined ||
      input.search.machine !== undefined ||
      input.search.checkout !== undefined);

  if (
    input.search.project !== targetProject ||
    input.search.machine !== targetMachine ||
    input.search.checkout !== targetCheckout ||
    input.search.environmentId !== clean.environmentId ||
    input.search.recordEnvironmentId !== clean.recordEnvironmentId ||
    input.search.recordId !== clean.recordId ||
    input.search.problemGroup !== clean.problemGroup ||
    input.search.model !== clean.model ||
    input.search.domain !== clean.domain ||
    input.search.scope !== clean.scope ||
    input.search.status !== clean.status ||
    input.search.action !== clean.action
  ) {
    return buildMemoryLedgerRedirectHref(canonical, clearInheritedScope);
  }

  if (targetMachine !== undefined && !hasExplicitMachine) {
    return buildMemoryLedgerRedirectHref(canonical, clearInheritedScope);
  }

  for (const key of params.keys()) {
    if (!KNOWN_MEMORY_LEDGER_SEARCH_KEYS.has(key)) {
      return buildMemoryLedgerRedirectHref(canonical, clearInheritedScope);
    }
  }

  const expectedValues: Record<string, string | undefined> = {
    project: targetProject,
    machine: targetMachine,
    checkout: targetCheckout,
  };
  for (const key of LEDGER_SEARCH_KEYS) {
    expectedValues[key] = clean[key];
  }

  for (const key of KNOWN_MEMORY_LEDGER_SEARCH_KEYS) {
    if (!matchesSearchParamValue(params.getAll(key), expectedValues[key])) {
      return buildMemoryLedgerRedirectHref(canonical, clearInheritedScope);
    }
  }

  return null;
}

export function extractMemoryLedgerScopeSearch(
  search: Pick<SettingsScopeSearch, "project" | "machine" | "checkout">,
): SettingsScopeSearch {
  return validateSettingsScopeSearch({
    project: search.project,
    machine: search.machine,
    checkout: search.checkout,
  });
}

/** Stable scope key that changes only on project/machine/checkout, preserving input focus on filter edits. */
export function memoryLedgerScopeKey(
  search: Pick<SettingsScopeSearch, "project" | "machine" | "checkout">,
): string {
  const scope = extractMemoryLedgerScopeSearch(search);
  return JSON.stringify([scope.project ?? null, scope.machine ?? null, scope.checkout ?? null]);
}

export function updateMemoryLedgerSearch(
  current: SimMemoryLedgerSearch,
  patch: Partial<SimMemoryLedgerSearch>,
): SimMemoryLedgerSearch {
  return validateMemoryLedgerSearch({
    ...current,
    ...patch,
  });
}

function memoryLedgerFilterEnvironmentId(search?: SimMemoryLedgerSearch) {
  // A legacy link uses environmentId to identify its record until it has a canonical selector.
  return search?.recordId === undefined || search.recordEnvironmentId !== undefined
    ? search?.environmentId
    : undefined;
}

export function memoryLedgerSearchToFilter(
  search: SimMemoryLedgerSearch,
  local: Pick<SimMemoryLedgerFilter, "query" | "role" | "transferStatus" | "latestRevisionOnly"> & {
    readonly problemGroup?: string | null | undefined;
  } = {},
): SimMemoryLedgerFilter {
  const filterEnvironmentId = memoryLedgerFilterEnvironmentId(search);
  const problemGroup = search.problemGroup ?? local.problemGroup;
  return {
    ...(local.query === undefined ? {} : { query: local.query }),
    ...(filterEnvironmentId === undefined ? {} : { environmentId: filterEnvironmentId }),
    ...(search.scope === undefined ? {} : { scope: search.scope }),
    ...(search.status === undefined ? {} : { status: search.status }),
    ...(search.domain === undefined ? {} : { domain: search.domain }),
    ...(search.model === undefined ? {} : { model: search.model }),
    ...(local.role === undefined ? {} : { role: local.role }),
    ...(problemGroup === undefined ? {} : { problemGroup }),
    ...(local.transferStatus === undefined ? {} : { transferStatus: local.transferStatus }),
    ...(local.latestRevisionOnly === undefined
      ? {}
      : { latestRevisionOnly: local.latestRevisionOnly }),
  };
}

function pickRawMemoryLedgerScopeFields(baseScope?: SettingsScopeSearch): Record<string, unknown> {
  if (baseScope === undefined || baseScope === null || typeof baseScope !== "object") {
    return {};
  }
  const picked: Record<string, unknown> = {};
  if (Object.hasOwn(baseScope, "project")) {
    picked.project = baseScope.project;
  }
  if (Object.hasOwn(baseScope, "machine")) {
    picked.machine = baseScope.machine;
  }
  if (Object.hasOwn(baseScope, "checkout")) {
    picked.checkout = baseScope.checkout;
  }
  return picked;
}

function pickRawMemoryLedgerRecordFilters(
  filters?: Pick<SimMemoryLedgerSearch, "problemGroup" | "model" | "domain" | "scope" | "status">,
): Record<string, unknown> {
  if (filters === undefined || filters === null || typeof filters !== "object") {
    return {};
  }
  const picked: Record<string, unknown> = {};
  if (Object.hasOwn(filters, "problemGroup")) {
    picked.problemGroup = filters.problemGroup;
  }
  if (Object.hasOwn(filters, "model")) {
    picked.model = filters.model;
  }
  if (Object.hasOwn(filters, "domain")) {
    picked.domain = filters.domain;
  }
  if (Object.hasOwn(filters, "scope")) {
    picked.scope = filters.scope;
  }
  if (Object.hasOwn(filters, "status")) {
    picked.status = filters.status;
  }
  return picked;
}

function pickRawMemoryLedgerCreateDefaults(
  defaults?: Pick<SimMemoryLedgerSearch, "environmentId" | "domain" | "problemGroup" | "scope">,
): Record<string, unknown> {
  if (defaults === undefined || defaults === null || typeof defaults !== "object") {
    return {};
  }
  const picked: Record<string, unknown> = {};
  if (Object.hasOwn(defaults, "environmentId")) {
    const filterEnvironmentId = memoryLedgerFilterEnvironmentId(defaults);
    if (filterEnvironmentId !== undefined) {
      picked.environmentId = filterEnvironmentId;
    }
  }
  if (Object.hasOwn(defaults, "domain")) {
    picked.domain = defaults.domain;
  }
  if (Object.hasOwn(defaults, "problemGroup")) {
    picked.problemGroup = defaults.problemGroup;
  }
  if (Object.hasOwn(defaults, "scope")) {
    picked.scope = defaults.scope;
  }
  return picked;
}

export function buildMemoryLedgerRecordSearch(
  key: SimMemoryRecordKey,
  current?: SimMemoryLedgerSearch,
  filters?: Pick<SimMemoryLedgerSearch, "problemGroup" | "model" | "domain" | "scope" | "status">,
): SimMemoryLedgerSearch {
  return validateMemoryLedgerSearch({
    ...pickRawMemoryLedgerRecordFilters(filters),
    ...pickRawMemoryLedgerScopeFields(current),
    environmentId: memoryLedgerFilterEnvironmentId(current),
    recordEnvironmentId: key.environmentId,
    recordId: key.id,
    action: undefined,
  });
}

export function buildMemoryLedgerCreateSearch(
  current?: SimMemoryLedgerSearch,
  defaults?: Pick<SimMemoryLedgerSearch, "environmentId" | "domain" | "problemGroup" | "scope">,
): SimMemoryLedgerSearch {
  const { environmentId: candidate, ...fields } = pickRawMemoryLedgerCreateDefaults(defaults);
  const environmentId = validateTrimmedString(candidate, SIM_MEMORY_MAX_ID_LENGTH);
  const invalidTarget = candidate !== undefined && environmentId === undefined;
  return validateMemoryLedgerSearch({
    ...fields,
    ...pickRawMemoryLedgerScopeFields(current),
    environmentId: environmentId ?? memoryLedgerFilterEnvironmentId(current),
    recordEnvironmentId: undefined,
    recordId: undefined,
    action: invalidTarget ? undefined : "create",
  });
}

export function clearMemoryLedgerSelection(
  current: SimMemoryLedgerSearch,
  options?: { readonly preserveEnvironmentFilter?: boolean | undefined },
): SimMemoryLedgerSearch {
  if (current.recordId === undefined && current.recordEnvironmentId === undefined) {
    return validateMemoryLedgerSearch({ ...current });
  }
  const clearLegacyEnvironmentSelector =
    current.recordEnvironmentId === undefined && !options?.preserveEnvironmentFilter;
  return updateMemoryLedgerSearch(current, {
    recordEnvironmentId: undefined,
    recordId: undefined,
    ...(clearLegacyEnvironmentSelector ? { environmentId: undefined } : {}),
  });
}

export function clearMemoryLedgerAction(current: SimMemoryLedgerSearch): SimMemoryLedgerSearch {
  return updateMemoryLedgerSearch(current, { action: undefined });
}

export function projectLabelMapKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return JSON.stringify([environmentId, projectId]);
}

function indexLatestEnvironmentEntries(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
  environmentId: EnvironmentId,
): ReadonlyMap<string, SimMemoryEnvironmentRecord> {
  const latestById = new Map<string, SimMemoryEnvironmentRecord>();
  for (const entry of entries) {
    if (entry.environmentId !== environmentId) {
      continue;
    }
    const id = entry.record.id;
    const existing = latestById.get(id);
    if (existing === undefined) {
      latestById.set(id, entry);
      continue;
    }
    const winner = findSimMemoryRecord([existing, entry], { environmentId, id });
    if (winner !== undefined) {
      latestById.set(id, winner);
    }
  }
  return latestById;
}

/**
 * Resolves a URL selection target using `(recordEnvironmentId ?? environmentId, record.id)` identity.
 * Missing environment resolves only when a single environment matches without ambiguity.
 */
export function resolveMemoryLedgerSelection(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
  target: Pick<SimMemoryLedgerSearch, "environmentId" | "recordEnvironmentId" | "recordId">,
  options: SimMemorySelectionOptions = {},
): SimMemorySelectionResolution {
  const recordId = validateTrimmedString(target.recordId, SIM_MEMORY_MAX_ID_LENGTH);
  if (recordId === undefined) {
    return { kind: "none" };
  }

  const allowedSet =
    options.allowedEnvironmentIds === undefined ? null : new Set(options.allowedEnvironmentIds);
  const allowedIncompleteEnvironmentIds = [
    ...new Set(
      (options.incompleteEnvironmentIds ?? []).filter(
        (envId) => allowedSet === null || allowedSet.has(envId),
      ),
    ),
  ].sort(compareCodeUnits);
  const allowedIncompleteSet = new Set(allowedIncompleteEnvironmentIds);

  const targetEnvironmentId = target.recordEnvironmentId ?? target.environmentId;
  if (targetEnvironmentId !== undefined) {
    const validatedEnvId = validateTrimmedString(targetEnvironmentId, SIM_MEMORY_MAX_ID_LENGTH);
    if (validatedEnvId === undefined || validatedEnvId !== targetEnvironmentId) {
      return {
        kind: "stale",
        key: null,
        recordId,
        reason: "environment_out_of_scope",
      };
    }
    const key: SimMemoryRecordKey = { environmentId: targetEnvironmentId, id: recordId };
    if (allowedSet !== null && !allowedSet.has(targetEnvironmentId)) {
      return {
        kind: "stale",
        key,
        recordId,
        reason: "environment_out_of_scope",
      };
    }
    if (allowedIncompleteSet.has(targetEnvironmentId)) {
      return {
        kind: "unresolved",
        key,
        recordId,
        incompleteEnvironmentIds: [targetEnvironmentId],
      };
    }
    const match = findSimMemoryRecord(entries, key);
    if (match === undefined) {
      return {
        kind: "stale",
        key,
        recordId,
        reason: "not_found",
      };
    }
    return {
      kind: "selected",
      key: { environmentId: match.environmentId, id: match.record.id },
      entry: match,
    };
  }

  if (allowedIncompleteEnvironmentIds.length > 0) {
    return {
      kind: "unresolved",
      key: null,
      recordId,
      incompleteEnvironmentIds: allowedIncompleteEnvironmentIds,
    };
  }

  const latestByEnvId = new Map<EnvironmentId, SimMemoryEnvironmentRecord>();
  for (const entry of entries) {
    if (entry.record.id !== recordId) {
      continue;
    }
    const envId = entry.environmentId;
    if (allowedSet !== null && !allowedSet.has(envId)) {
      continue;
    }
    const existing = latestByEnvId.get(envId);
    if (existing === undefined) {
      latestByEnvId.set(envId, entry);
      continue;
    }
    const winner = findSimMemoryRecord([existing, entry], { environmentId: envId, id: recordId });
    if (winner !== undefined) {
      latestByEnvId.set(envId, winner);
    }
  }

  const candidates = [...latestByEnvId.entries()]
    .sort(([leftEnvId], [rightEnvId]) => compareCodeUnits(leftEnvId, rightEnvId))
    .map(([, entry]) => entry);

  if (candidates.length === 0) {
    return {
      kind: "stale",
      key: null,
      recordId,
      reason: "not_found",
    };
  }

  if (candidates.length > 1) {
    return {
      kind: "ambiguous",
      recordId,
      candidates,
    };
  }

  const sole = candidates[0]!;
  return {
    kind: "selected",
    key: { environmentId: sole.environmentId, id: sole.record.id },
    entry: sole,
  };
}

/**
 * Computes the length-framed legacy key only when `projectId` is explicitly present and authorized.
 */
export function deriveAuthorizedDistilledLegacyKey(
  input: AuthorizedDistilledLessonInput,
): AuthorizedDistilledLegacyKeyResolution {
  const lessonId = validateTrimmedString(input.distilledLessonId, SIM_MEMORY_MAX_IDENTIFIER_LENGTH);
  if (lessonId === undefined) {
    return { kind: "invalid", reason: "invalid_lesson_id" };
  }

  const projectId = input.projectId;
  if (projectId === undefined || projectId.trim().length === 0 || CONTROL_CHAR_RE.test(projectId)) {
    return { kind: "unauthorized", reason: "missing_project_identity" };
  }

  if (!input.authorizedProjectIds.includes(projectId)) {
    return { kind: "unauthorized", reason: "project_not_authorized" };
  }

  return {
    kind: "resolved",
    projectId,
    lessonId,
    legacyRecordId: simLegacyRecordKey(projectId, lessonId),
  };
}

function resolveUniqueLineageHead(
  candidates: ReadonlyArray<SimMemoryEnvironmentRecord>,
): SimMemoryEnvironmentRecord | null {
  const latest = selectLatestRevisionRecords(candidates);
  if (latest.length !== 1) {
    return null;
  }
  const head = latest[0]!;
  const byId = new Map(candidates.map((entry) => [entry.record.id, entry]));
  const reachable = new Set<string>();
  let current: SimMemoryEnvironmentRecord | undefined = head;
  while (current !== undefined && !reachable.has(current.record.id)) {
    reachable.add(current.record.id);
    const parentId: string | undefined = current.record.supersedesId;
    current = parentId === undefined ? undefined : byId.get(parentId);
  }
  return reachable.size === candidates.length ? head : null;
}

/**
 * Resolves a distilled legacy lesson ID strictly within `(environmentId, authorized projectId)`.
 * Never falls back to bare 8-hex local ID matching across projects or unauthorized scopes.
 */
export function resolveDistilledLessonRecord(
  entries: ReadonlyArray<SimMemoryEnvironmentRecord>,
  input: DistilledLessonLookupInput,
): DistilledLessonResolution {
  const environmentId = validateTrimmedString(input.environmentId, SIM_MEMORY_MAX_ID_LENGTH);
  if (environmentId === undefined || environmentId !== input.environmentId) {
    return { kind: "invalid", reason: "invalid_environment_id" };
  }

  const derived = deriveAuthorizedDistilledLegacyKey(input);
  if (derived.kind !== "resolved") {
    return derived;
  }

  const { projectId, lessonId, legacyRecordId } = derived;
  const latestById = indexLatestEnvironmentEntries(entries, input.environmentId);
  const candidatesById = new Map<string, SimMemoryEnvironmentRecord>();
  const childrenByParentId = new Map<string, SimMemoryEnvironmentRecord[]>();
  for (const entry of latestById.values()) {
    const { record } = entry;
    const isAuthorizedSuccessor =
      record.projectId === projectId ||
      (record.scope === "global" && record.projectId === undefined);
    if (record.supersedesId !== undefined && isAuthorizedSuccessor) {
      const existing = childrenByParentId.get(record.supersedesId);
      if (existing === undefined) {
        childrenByParentId.set(record.supersedesId, [entry]);
      } else {
        existing.push(entry);
      }
    }
    if (
      record.lessonId === lessonId &&
      (record.projectId === projectId ||
        (record.scope === "global" &&
          record.projectId === undefined &&
          record.id === legacyRecordId))
    ) {
      candidatesById.set(record.id, entry);
    }
  }

  if (candidatesById.size === 0) {
    return {
      kind: "stale",
      projectId,
      lessonId,
      legacyRecordId,
      reason: "not_found",
    };
  }

  const queue = [...candidatesById.keys()];
  for (let index = 0; index < queue.length; index += 1) {
    const parentId = queue[index]!;
    const children = childrenByParentId.get(parentId);
    if (children === undefined) {
      continue;
    }
    for (const child of children) {
      if (!candidatesById.has(child.record.id)) {
        candidatesById.set(child.record.id, child);
        queue.push(child.record.id);
      }
    }
  }

  const candidates = [...candidatesById.values()];
  if (candidates.length > 1) {
    candidates.sort((left, right) => compareCodeUnits(left.record.id, right.record.id));
  }

  if (candidates.length === 1) {
    const match = candidates[0]!;
    return {
      kind: "resolved",
      key: { environmentId: match.environmentId, id: match.record.id },
      entry: match,
      projectId,
      lessonId,
      legacyRecordId,
    };
  }

  const lineageHead = resolveUniqueLineageHead(candidates);
  if (lineageHead !== null) {
    return {
      kind: "resolved",
      key: { environmentId: lineageHead.environmentId, id: lineageHead.record.id },
      entry: lineageHead,
      projectId,
      lessonId,
      legacyRecordId,
    };
  }

  return {
    kind: "ambiguous",
    projectId,
    lessonId,
    legacyRecordId,
    candidates,
  };
}
