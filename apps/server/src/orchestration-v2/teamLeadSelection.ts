import {
  ANTIGRAVITY_DEFAULT_MODEL,
  isManagedDriverAllowed,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ManagedPolicySummary,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@egresscode/contracts";

export function teamSelectionAvailable(
  selection: ModelSelection,
  input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly adapters: ReadonlyArray<ProviderInstanceId>;
    readonly settings: ServerSettings;
    readonly projectId: ProjectId;
    readonly cwd: string | undefined;
    readonly managedPolicy: ManagedPolicySummary | undefined;
  },
): boolean {
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (
    !provider ||
    !provider.enabled ||
    !provider.installed ||
    provider.status !== "ready" ||
    !isProviderAvailable(provider) ||
    provider.auth.status === "unauthenticated" ||
    !input.adapters.includes(selection.instanceId) ||
    !isManagedDriverAllowed(input.managedPolicy, provider.driver) ||
    !resolveProjectProviderInstanceEnabled(input.settings, input.projectId, selection.instanceId) ||
    provider.updateRequiredModels?.some((model) => model.slug === selection.model)
  )
    return false;

  const models =
    provider.workspaceSnapshots?.find((row) => row.cwd === input.cwd)?.models ?? provider.models;
  const model =
    models.find((row) => row.slug === selection.model) ??
    models.find((row) =>
      row.aliases?.some((alias) => alias.toLowerCase() === selection.model.toLowerCase()),
    );
  const nativeDefault =
    (provider.driver === "acp" || provider.driver === "acpRegistry") &&
    (selection.model === "auto" ||
      selection.model === "default" ||
      (provider.driver === "acpRegistry" && selection.model === "devin-default"));
  const antigravityDefault =
    provider.driver === "antigravity" &&
    models.length > 0 &&
    selection.model === ANTIGRAVITY_DEFAULT_MODEL;
  if (
    !model &&
    !nativeDefault &&
    !antigravityDefault &&
    (models.length > 0 || provider.driver === "antigravity")
  )
    return false;
  const descriptors = model?.capabilities?.optionDescriptors;
  return (selection.options ?? []).every(({ id, value }) => {
    const descriptor = descriptors?.find((candidate) => candidate.id === id);
    return descriptor?.type === "boolean"
      ? typeof value === "boolean"
      : descriptor?.type === "select" && descriptor.options.some((choice) => choice.id === value);
  });
}
