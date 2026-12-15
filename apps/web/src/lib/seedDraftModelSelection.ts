import type { EnvironmentId, ScopedProjectRef, ServerSettings } from "@egresscode/contracts";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import {
  resolveNewThreadModelSelection,
  type ProviderBillingMetadataSources,
  type ProviderBillingSourcesLookup,
} from "@egresscode/shared/usageLimits";

import {
  type DraftId,
  resolveEligibleStickyState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { readProject } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

export function readBillingSourcesForEnvironment(
  environmentId: EnvironmentId,
): ProviderBillingMetadataSources | undefined {
  const providers = readEnvironmentProviders(environmentId);
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  if (providers === undefined && settings === undefined) return undefined;
  return {
    ...(providers !== undefined ? { providers } : {}),
    ...(settings !== undefined ? { settings } : {}),
  };
}

function isServerSettings(
  settings: ProviderBillingMetadataSources["settings"],
): settings is ServerSettings {
  return settings !== undefined && "projectSettingsOverrides" in settings;
}

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  options?: { readonly billingSourcesForEnvironment?: ProviderBillingSourcesLookup },
): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  const billingSourcesForEnvironment =
    options?.billingSourcesForEnvironment ?? readBillingSourcesForEnvironment;
  store.applyStickyState(draftId, {
    targetEnvironmentId: projectRef.environmentId,
    billingSourcesForEnvironment,
  });
  const project = readProject(projectRef);
  const destinationBilling = billingSourcesForEnvironment(projectRef.environmentId);
  const settings: ServerSettings | undefined =
    readEnvironment(projectRef.environmentId)?.serverConfig?.settings ??
    (isServerSettings(destinationBilling?.settings) ? destinationBilling.settings : undefined);
  const providers = readEnvironmentProviders(projectRef.environmentId) ?? [];
  const defaultSelection = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
        .defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  const hasEligibleStickySelection =
    resolveEligibleStickyState(useComposerDraftStore.getState(), projectRef.environmentId, {
      billingSourcesForEnvironment,
    }).activeProvider !== null;
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      defaultSelection ??
      (hasEligibleStickySelection || !settings
        ? null
        : resolveProjectDefaultProviderModelSelection(providers, settings, projectRef.projectId)),
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    providers,
    ...(settings ? { settings } : {}),
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  const selection = resolution.fallback ? resolution.selection : defaultSelection;
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
}
