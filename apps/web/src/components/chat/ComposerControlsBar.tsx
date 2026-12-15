import type { ChatComposerProps } from "./ChatComposer";
import type { PromptUltrathink } from "./TraitsPicker";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { type AppModelOption } from "../../modelSelection";
import { CircleAlertIcon } from "lucide-react";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { ComposerControl } from "./ComposerControl";
import {
  ComposerFooterModeControls,
  ComposerModelPicker,
  type RuntimeModeOption,
} from "./ComposerFooterControls";
import {
  type EnvironmentId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
} from "@egresscode/contracts";
import type { EffortDisplay } from "@egresscode/contracts/settings";
import { cn } from "~/lib/utils";
import { resolveComposerTraitsInput } from "./composerProviderState";
import { createModelSelection } from "@egresscode/shared/model";
import { resolveModelPickerSelectedModel } from "./ModelPickerContent";
import { type ReactNode, useState } from "react";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "./ComposerModelEffort";
import type { useComposerProviderModel } from "./useComposerProviderModel";
import { resolveComposerControlsOwnership } from "./composerControlsOwnership";
import type { ModelPickerTeamSendHeader } from "./ProviderModelPicker";

/**
 * The composer footer controls: the model picker (which also holds effort, speed and
 * permissions), mode controls and the overflow menu for blocks that do not fit. Rendered in the
 * expanded footer or the resting controls host.
 */
// Model and effort share one trigger; it stays filled while its popup is open.
const MODEL_TRIGGER_STATES = "data-popup-open:bg-accent data-popup-open:text-foreground";

export function ComposerControlsBar(props: {
  environmentId: EnvironmentId;
  workspaceCwd: string | null;
  routeKind: ChatComposerProps["routeKind"];
  routeThreadRef: ChatComposerProps["routeThreadRef"];
  draftId: ChatComposerProps["draftId"];
  selectedProvider: ProviderDriverKind;
  selectedInstanceId: ProviderInstanceId;
  selectedModel: string;
  selectedProviderModels: ServerProvider["models"];
  composerModelOptions: ReturnType<typeof useComposerProviderModel>["composerModelOptions"];
  reportedModelSelection: ChatComposerProps["reportedModelSelection"];
  promptUltrathink: PromptUltrathink;
  onPromptEdit: (edit: (prompt: string) => string) => void;
  effortDisplay: EffortDisplay;
  /** The strip under a new thread names the permissions, so the row does not repeat them. */
  permissionsShownInStrip: boolean;
  compatibleRuntimeMode: RuntimeMode;
  defaultRuntimeMode: RuntimeMode | undefined;
  compatibleRuntimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  handleRuntimeModeChange: (mode: RuntimeMode) => void;
  composerControlsCollapsed: boolean;
  composerControlsHidden: boolean;
  restingHiddenBlockCount: number;
  iconOnlyBlockCount: number;
  showProviderUnavailable: boolean;
  needsExplicitAccountChoice?: boolean;
  explicitChoiceLabel?: string | undefined;
  explicitChoiceTooltip?: string | undefined;
  presentationInstanceId?: ProviderInstanceId | undefined;
  presentationModel?: string | undefined;
  providerSetupInstanceId: ProviderInstanceId | undefined;
  onOpenProviderSetup: ChatComposerProps["onOpenProviderSetup"];
  providerCatalogPending: boolean;
  isSendBusy: boolean;
  multipleModelsEnabled: boolean;
  /** `${instanceId}${model}` -> role label shown next to assigned models in the picker. */
  roleBadges?: ReadonlyMap<string, string> | undefined;
  multipleModelSelections: ChatComposerProps["multipleModelSelections"];
  onMultipleModelSelectionsChange: ChatComposerProps["onMultipleModelSelectionsChange"];
  selectedModelSelection: ModelSelection;
  onProviderModelSelect: ChatComposerProps["onProviderModelSelect"];
  activeThreadModelSelection: ChatComposerProps["activeThreadModelSelection"];
  selectedModelForPickerWithCustomFallback: string;
  lockedProvider: ChatComposerProps["lockedProvider"];
  lockedContinuationGroupKey: string | null;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings: ChatComposerProps["keybindings"];
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  terminalOpen: boolean;
  modelPickerOpen: boolean;
  onModelPickerOpenChange: (open: boolean) => void;
  modelPickerIconClassName: string | undefined;
  getModelDisabledReason: ChatComposerProps["getModelDisabledReason"];
  sendToTeam: boolean;
  teamSendHeader: ModelPickerTeamSendHeader | undefined;
  teamModeControl: ReactNode;
  teamTriggerLabel: string | undefined;
  teamTriggerTooltip: string | undefined;
  teamTriggerTooltipContent?: ReactNode;
  teamRosterModels: ReadonlyArray<ModelSelection> | undefined;
}) {
  const {
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    selectedProvider,
    selectedInstanceId,
    selectedModel,
    selectedProviderModels,
    composerModelOptions,
    reportedModelSelection,
    promptUltrathink,
    onPromptEdit,
    compatibleRuntimeMode,
    defaultRuntimeMode,
    compatibleRuntimeModeOptions,
    handleRuntimeModeChange,
    composerControlsCollapsed,
    composerControlsHidden,
    restingHiddenBlockCount: measuredHiddenBlockCount,
    iconOnlyBlockCount,
    showProviderUnavailable,
    needsExplicitAccountChoice = false,
    explicitChoiceLabel,
    explicitChoiceTooltip,
    presentationInstanceId,
    presentationModel,
    providerSetupInstanceId,
    onOpenProviderSetup,
    providerCatalogPending,
    isSendBusy,
    multipleModelsEnabled,
    multipleModelSelections,
    roleBadges,
    onMultipleModelSelectionsChange,
    selectedModelSelection,
    onProviderModelSelect,
    activeThreadModelSelection,
    selectedModelForPickerWithCustomFallback,
    lockedProvider,
    lockedContinuationGroupKey,
    providerInstanceEntries,
    keybindings,
    modelOptionsByInstance,
    terminalOpen,
    modelPickerOpen,
    onModelPickerOpenChange,
    modelPickerIconClassName,
    getModelDisabledReason,
    sendToTeam,
    teamSendHeader,
    teamTriggerLabel,
    teamTriggerTooltip,
    teamTriggerTooltipContent,
    teamRosterModels,
  } = props;
  const accessMatchesDefault = compatibleRuntimeMode === defaultRuntimeMode;
  const {
    accessDisplay,
    showModeBlock,
    hiddenBlockCount: restingHiddenBlockCount,
    hiddenBlockIds: hiddenRestingBlockIds,
    overflowShowsPermissions,
    pickerOwnsModeShortcut,
  } = resolveComposerControlsOwnership({
    matchesDefault: accessMatchesDefault || props.permissionsShownInStrip,
    collapsed: composerControlsCollapsed,
    measuredHiddenBlockCount,
  });
  const controlSize = composerControlsCollapsed ? "xs" : "sm";
  const applyThreadModelPick = useApplyThreadModelPick();
  const applyRouteThreadModelPick = useStableCallback(() => applyThreadModelPick(routeThreadRef));
  const traitsInput = resolveComposerTraitsInput({
    provider: selectedProvider,
    instanceId: selectedInstanceId,
    ...(routeKind === "server"
      ? { threadRef: routeThreadRef, onDraftModelOptionsChange: applyRouteThreadModelPick }
      : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    model: selectedModel,
    models: selectedProviderModels,
    modelOptions: composerModelOptions?.[selectedInstanceId],
    reportedModelSelection,
    promptUltrathink,
    onPromptEdit,
  });
  const effort = describeComposerEffort(traitsInput, props.effortDisplay, controlSize);
  // In multi-select the checked models stay put while the user browses provider tabs, so the
  // docked effort column follows the viewed tab instead of the single selected model.
  const [pickerViewedInstanceId, setPickerViewedInstanceId] = useState<
    ProviderInstanceId | "favorites"
  >(selectedInstanceId);
  const effortColumnTraits = (() => {
    if (
      multipleModelSelections === null ||
      pickerViewedInstanceId === "favorites" ||
      pickerViewedInstanceId === selectedInstanceId
    ) {
      return traitsInput;
    }
    const entry = providerInstanceEntries.find(
      (candidate) => candidate.instanceId === pickerViewedInstanceId,
    );
    if (!entry) return traitsInput;
    const options = modelOptionsByInstance.get(pickerViewedInstanceId) ?? [];
    const model =
      multipleModelSelections.find((s) => s.instanceId === pickerViewedInstanceId)?.model ??
      resolveModelPickerSelectedModel({ driverKind: entry.driverKind, model: "", options })?.slug ??
      options.find((option) => !option.isUnavailable)?.slug;
    if (!model) return traitsInput;
    return resolveComposerTraitsInput({
      provider: entry.driverKind,
      instanceId: pickerViewedInstanceId,
      ...(routeKind === "server"
        ? { threadRef: routeThreadRef, onDraftModelOptionsChange: applyRouteThreadModelPick }
        : {}),
      ...(routeKind === "draft" && draftId ? { draftId } : {}),
      model,
      models: entry.models,
      modelOptions: composerModelOptions?.[pickerViewedInstanceId],
      reportedModelSelection,
      promptUltrathink,
      onPromptEdit,
    });
  })();
  const restingBlockDefs = showModeBlock
    ? [
        {
          id: "mode",
          content: (
            <ComposerFooterModeControls
              runtimeMode={compatibleRuntimeMode}
              runtimeModeOptions={compatibleRuntimeModeOptions}
              size={controlSize}
              hidden={composerControlsHidden || restingHiddenBlockCount > 0}
              accessDisplay={accessDisplay}
              emphasized={!accessMatchesDefault}
              onRuntimeModeChange={handleRuntimeModeChange}
            />
          ),
        },
      ]
    : [];
  // Its own element, so typing (which rebuilds the controls around it) leaves it cached.
  const suppressSingleSelectionControls = needsExplicitAccountChoice && !sendToTeam;
  const triggerAriaLabel = sendToTeam
    ? (teamSendHeader?.sendToTeamLabel ?? teamTriggerLabel)
    : suppressSingleSelectionControls
      ? explicitChoiceLabel
      : undefined;
  const effectiveTriggerLabel =
    teamTriggerLabel ?? (suppressSingleSelectionControls ? explicitChoiceLabel : undefined);
  const effectiveTriggerTooltip =
    teamTriggerTooltip ?? (suppressSingleSelectionControls ? explicitChoiceTooltip : undefined);
  const composerModelPicker = (
    <ComposerModelPicker
      environmentId={environmentId}
      workspaceCwd={props.workspaceCwd}
      compact={false}
      isComposerOwned
      // The trigger grows away from this edge when its model or effort label changes.
      popupAlign={composerControlsCollapsed ? "start" : "end"}
      disabled={providerCatalogPending || isSendBusy}
      multipleModelsEnabled={multipleModelsEnabled && !suppressSingleSelectionControls}
      roleBadges={roleBadges}
      multipleModelSelections={multipleModelSelections}
      {...(!suppressSingleSelectionControls
        ? {
            onSetSelectedModels: (selections) => {
              if (selections.length > 1) {
                onMultipleModelSelectionsChange(
                  selections.map((s) => createModelSelection(s.instanceId, s.model)),
                );
              } else if (selections.length === 1) {
                const only = selections[0];
                if (!only) return;
                onMultipleModelSelectionsChange(null);
                onProviderModelSelect(only.instanceId, only.model, { focusComposer: false });
              } else {
                onMultipleModelSelectionsChange([]);
              }
            },
          }
        : {})}
      onMultipleModelSelectionsChange={onMultipleModelSelectionsChange}
      selectedModelSelection={selectedModelSelection}
      onProviderModelSelect={onProviderModelSelect}
      activeInstanceId={
        providerCatalogPending
          ? (activeThreadModelSelection?.instanceId ?? selectedInstanceId)
          : suppressSingleSelectionControls && presentationInstanceId !== undefined
            ? presentationInstanceId
            : selectedInstanceId
      }
      model={
        providerCatalogPending
          ? (activeThreadModelSelection?.model ?? selectedModelForPickerWithCustomFallback)
          : suppressSingleSelectionControls && presentationModel !== undefined
            ? presentationModel
            : selectedModelForPickerWithCustomFallback
      }
      lockedProvider={lockedProvider}
      lockedContinuationGroupKey={lockedContinuationGroupKey}
      instanceEntries={providerInstanceEntries}
      keybindings={keybindings}
      modelOptionsByInstance={modelOptionsByInstance}
      size={controlSize}
      triggerClassName={cn(
        "group/model-trigger",
        MODEL_TRIGGER_STATES,
        composerControlsCollapsed ? "min-w-13 shrink text-xs!" : "min-w-13",
      )}
      {...(suppressSingleSelectionControls
        ? {}
        : {
            triggerSuffix: effort.suffix,
            triggerDetail: effort.detail,
          })}
      triggerShortcuts={
        pickerOwnsModeShortcut ? "composer.effort composer.mode" : "composer.effort"
      }
      effortColumn={
        suppressSingleSelectionControls ? (
          <div className="flex flex-1 items-center justify-center px-3 text-center text-xs text-muted-foreground">
            {explicitChoiceLabel}
          </div>
        ) : (
          <ComposerEffortColumn traits={effortColumnTraits} />
        )
      }
      onViewedInstanceChange={setPickerViewedInstanceId}
      footer={
        <ComposerPickerFooter
          traits={traitsInput}
          runtimeMode={compatibleRuntimeMode}
          runtimeModeOptions={compatibleRuntimeModeOptions}
          onRuntimeModeChange={handleRuntimeModeChange}
        />
      }
      terminalOpen={terminalOpen}
      open={modelPickerOpen}
      instanceIndicatorBackground={
        composerControlsCollapsed
          ? "color-mix(in srgb, var(--chat-composer-glass-surface) var(--glass-opacity), transparent)"
          : "var(--contrast-input)"
      }
      {...(modelPickerIconClassName
        ? { activeProviderIconClassName: modelPickerIconClassName }
        : {})}
      onOpenChange={onModelPickerOpenChange}
      getModelDisabledReason={getModelDisabledReason}
      onOpenProviderSetup={onOpenProviderSetup}
      {...(teamSendHeader ? { teamSendHeader } : {})}
      {...(effectiveTriggerLabel ? { triggerLabel: effectiveTriggerLabel } : {})}
      {...(effectiveTriggerTooltip ? { triggerTooltip: effectiveTriggerTooltip } : {})}
      {...(teamTriggerTooltipContent !== undefined
        ? { triggerTooltipContent: teamTriggerTooltipContent }
        : {})}
      {...(teamRosterModels ? { rosterModels: teamRosterModels } : {})}
      {...(triggerAriaLabel !== undefined ? { triggerAriaLabel } : {})}
    />
  );
  return showProviderUnavailable ? (
    <>
      {props.teamModeControl}
      <ComposerControl
        type="button"
        disabled={!providerSetupInstanceId}
        onClick={() => {
          if (providerSetupInstanceId) {
            onOpenProviderSetup(providerSetupInstanceId);
          }
        }}
        data-chat-provider-unavailable="true"
        className="shrink-0"
      >
        <CircleAlertIcon className="size-4" />
        {providerSetupInstanceId ? "Open provider settings" : "No provider available"}
      </ComposerControl>
    </>
  ) : (
    <>
      <div className="flex min-w-0 shrink items-center gap-0.5">
        {props.teamModeControl}
        {composerModelPicker}
      </div>

      <>
        {restingBlockDefs.map((def, index) => {
          const hidden = index >= restingBlockDefs.length - restingHiddenBlockCount;
          return (
            <div
              key={def.id}
              data-resting-block={def.id}
              data-composer-block-icon-only={
                index >= restingBlockDefs.length - iconOnlyBlockCount ? "true" : "false"
              }
              aria-hidden={hidden || undefined}
              inert={hidden || undefined}
              className={cn(
                "flex w-max min-w-max shrink-0 items-center gap-1",
                hidden && "pointer-events-none invisible absolute",
                index >= restingBlockDefs.length - iconOnlyBlockCount &&
                  "[&_[data-composer-control-label]]:pointer-events-none [&_[data-composer-control-label]]:invisible [&_[data-composer-control-label]]:absolute [&_[data-composer-control-label]]:w-max [&_[data-composer-control-label]]:max-w-none [&_[data-composer-control-compact-icon]]:[visibility:inherit] [&_[data-composer-control-compact-icon]]:relative",
              )}
            >
              {def.content}
            </div>
          );
        })}
        <div
          data-resting-controls-overflow
          aria-hidden={hiddenRestingBlockIds.length === 0 || undefined}
          inert={hiddenRestingBlockIds.length === 0 || undefined}
          className={cn(
            "min-w-0 shrink-0",
            hiddenRestingBlockIds.length === 0 && "pointer-events-none invisible absolute",
          )}
        >
          <CompactComposerControlsMenu
            runtimeMode={compatibleRuntimeMode}
            runtimeModeOptions={compatibleRuntimeModeOptions}
            size={controlSize}
            hidden={composerControlsHidden || hiddenRestingBlockIds.length === 0}
            // Permissions join the overflow only when their normal home is in it.
            showPermissions={overflowShowsPermissions}
            onRuntimeModeChange={handleRuntimeModeChange}
          />
        </div>
      </>
    </>
  );
}
