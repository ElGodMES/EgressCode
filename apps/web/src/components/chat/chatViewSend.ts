import {
  CommandId,
  DEFAULT_AGENT_ROLES,
  normalizeAgentRoles,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
  type ThreadId,
  type AgentRoleAssignments,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@egresscode/contracts";
import {
  wasBootstrapThreadDeleted,
  wasBootstrapThreadNotCreated,
} from "@egresscode/client-runtime/errors";
import { Atom } from "effect/reactivity";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@egresscode/client-runtime/state/runtime";
import { resolveEffectiveNextTurnModelSelection } from "@egresscode/client-runtime/handoff";
import { readLocalApi } from "../../localApi";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
} from "../../lib/attachmentUploadQueue";
import { findRevertCheckpoint } from "../../session-logic";
import { type ChatMessage } from "../../types";
import { randomUUID } from "~/lib/utils";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { newThreadId } from "~/lib/utils";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
  DraftId,
} from "../../composerDraftStore";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@egresscode/shared/composerContextReferences";
import {
  resolveTeamSelectionsFromRoleAssignments,
  sanitizeModelSelectionOptions,
  TEAM_LEAD_FOLLOWUP_INSTRUCTIONS,
  TEAM_LEAD_INSTRUCTIONS,
  TEAM_PLANNER_INSTRUCTIONS,
} from "@egresscode/shared/agentTeamSend";
import { createModelSelection } from "@egresscode/shared/model";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import {
  formatOutgoingPrompt,
  getAntigravitySendBlockReason,
  cloneComposerImageForRetry,
  type ComposerSendSnapshot,
  readFileAsDataUrl,
  prepareRevertedMessageAttachments,
  waitForRevertedMessage,
} from "../ChatView.logic";
import { readPreparedConnection } from "../../state/session";
import { recallComposerMessage } from "./composerPromptHistory";

// Kept per route so a send in flight, and the multiple-model selections, survive
// ChatView remounting while the user navigates.
export const draftFanoutSelectionsAtom = Atom.family((_routeKey: string) =>
  Atom.make<ReadonlyArray<ModelSelection> | null>(null).pipe(Atom.keepAlive),
);
const draftSendStateByRouteKey = new Map<
  string,
  {
    readonly sendInFlight: { current: boolean };
    readonly uncertainSubmissions: { current: Map<string, ThreadId> };
  }
>();
export function draftSendState(routeKey: string) {
  let state = draftSendStateByRouteKey.get(routeKey);
  if (!state) {
    state = { sendInFlight: { current: false }, uncertainSubmissions: { current: new Map() } };
    draftSendStateByRouteKey.set(routeKey, state);
  }
  return state;
}

/**
 * Starts one thread of a multiple-model send. A request that may have
 * reached the server before failing is remembered by `retryKey`, so sending
 * again cannot silently create a duplicate thread; its failure toast offers
 * to open that thread or to allow the retry.
 */
export async function startFanoutThread(input: {
  readonly retryKey: string;
  readonly model: string;
  readonly uncertainSubmissions: Map<string, ThreadId>;
  readonly start: (threadId: ThreadId) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly openThread: (threadId: ThreadId) => void;
}): Promise<boolean> {
  const { retryKey, uncertainSubmissions } = input;
  const uncertainThreadId = uncertainSubmissions.get(retryKey);
  const targetThreadId = uncertainThreadId ?? newThreadId();
  let requestMayHaveStarted = false;
  try {
    if (uncertainThreadId) {
      throw new Error(
        "The previous request may have started. Open its thread to check before sending again.",
      );
    }
    requestMayHaveStarted = true;
    const result = await input.start(targetThreadId);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (wasBootstrapThreadDeleted(error) || wasBootstrapThreadNotCreated(error)) {
        requestMayHaveStarted = false;
      }
      throw error;
    }
    return true;
  } catch (error) {
    if (requestMayHaveStarted && !uncertainSubmissions.has(retryKey)) {
      uncertainSubmissions.set(retryKey, targetThreadId);
    }
    const retainedThreadId = uncertainSubmissions.get(retryKey);
    const failureToastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: `Could not start ${input.model}`,
        description: error instanceof Error ? error.message : "Failed to send message.",
        ...(retainedThreadId
          ? {
              timeout: 0,
              data: {
                secondaryActionProps: {
                  children: "Allow retry",
                  onClick: () => {
                    void readLocalApi()
                      ?.dialogs.confirm(
                        "The previous request may already be running. Check its thread first. Allow another send that could create a duplicate thread?",
                      )
                      .then(
                        (confirmed) => {
                          if (
                            confirmed &&
                            uncertainSubmissions.get(retryKey) === retainedThreadId
                          ) {
                            uncertainSubmissions.delete(retryKey);
                            toastManager.close(failureToastId);
                          }
                        },
                        () => undefined,
                      );
                  },
                },
              },
              actionProps: {
                children: "Open thread",
                onClick: () => input.openThread(retainedThreadId),
              },
            }
          : {}),
      }),
    );
    return false;
  }
}

/**
 * Reverts the thread to before `message` and puts that message's text, mentions
 * and attachments back in the composer draft. Returns the restored prompt, or the
 * error to show; on error the draft is untouched.
 */
export async function rewindToMessage(input: {
  readonly message: ChatMessage;
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly turnCount: number;
  readonly restoreFiles: boolean;
  readonly checkpoint: ReturnType<typeof findRevertCheckpoint>;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly composerHasPendingAttachments: boolean;
  readonly createAssetUrl: Parameters<
    typeof prepareRevertedMessageAttachments
  >[0]["createAssetUrl"];
  readonly revertThreadCheckpoint: (value: {
    environmentId: EnvironmentId;
    input: {
      commandId: CommandId;
      threadId: ThreadId;
      turnCount: number;
      restoreFiles: boolean;
      checkpointId?: string;
      scopeId?: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<
  | { readonly error: string; readonly prompt?: never }
  | { readonly error: null; readonly prompt: string }
> {
  const { message, environmentId, draftTarget } = input;
  try {
    if (input.composerHasPendingAttachments) {
      throw new Error("Wait for attachments to finish preparing before rewinding.");
    }
    const connection = readPreparedConnection(environmentId);
    if (!connection) throw new Error("The environment is not connected.");
    const files = await prepareRevertedMessageAttachments({
      message,
      environmentId,
      httpBaseUrl: connection.httpBaseUrl,
      createAssetUrl: input.createAssetUrl,
    });
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(draftTarget);
    if (
      (draft?.images.length ?? 0) + (draft?.files.length ?? 0) + files.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      throw new Error("Make room for this message's attachments in the composer before rewinding.");
    }
    const commandId = CommandId.make(randomUUID());
    await waitForRevertedMessage(input.routeThreadRef, input.turnCount, commandId, async () => {
      const result = await input.revertThreadCheckpoint({
        environmentId,
        input: {
          commandId,
          threadId: input.threadId,
          turnCount: input.turnCount,
          restoreFiles: input.restoreFiles,
          ...(input.checkpoint === undefined
            ? {}
            : { checkpointId: input.checkpoint.id, scopeId: input.checkpoint.scopeId }),
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    });
    const currentPrompt = store.getComposerDraft(draftTarget)?.prompt ?? "";
    const { prompt: restoredPrompt, mentions } = recallComposerMessage(message);
    const nextPrompt =
      restoredPrompt.length === 0
        ? currentPrompt
        : currentPrompt.length > 0
          ? `${currentPrompt}\n\n${restoredPrompt}`
          : restoredPrompt;
    store.setPrompt(draftTarget, nextPrompt);
    // The restored prompt already carries the chips; these add only their records.
    store.addThreadContexts(draftTarget, mentions.threadContexts, { appendReference: false });
    store.addEnvironmentContexts(draftTarget, mentions.environmentContexts, {
      appendReference: false,
    });
    const images: ComposerImageAttachment[] = [];
    const restoredFiles: ComposerFileAttachment[] = [];
    files.forEach((file, index) => {
      const attachment = {
        id: randomUUID(),
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      };
      if (message.attachments?.[index]?.type === "image") {
        images.push({ ...attachment, type: "image", previewUrl: URL.createObjectURL(file) });
      } else {
        restoredFiles.push({ ...attachment, type: "file" });
      }
    });
    store.addImages(draftTarget, images, { allowDuplicates: true });
    store.addFiles(draftTarget, restoredFiles, { allowDuplicates: true });
    return { error: null, prompt: nextPrompt };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Failed to revert thread state." };
  }
}

/**
 * Writes a failed send's composer contents back into its draft. Returns the
 * restored images, which are fresh copies so their preview URLs outlive the
 * optimistic row that held the originals.
 */
export function restoreComposerDraft(
  draftTarget: ScopedThreadRef | DraftId,
  snapshot: ComposerSendSnapshot,
): ComposerImageAttachment[] {
  const store = useComposerDraftStore.getState();
  const images = snapshot.images.map(cloneComposerImageForRetry);
  store.setPrompt(draftTarget, snapshot.draftText);
  store.setReplyTo(draftTarget, snapshot.replyTo);
  store.addImages(draftTarget, images);
  store.addFiles(draftTarget, snapshot.files);
  store.setTerminalContexts(draftTarget, snapshot.terminalContexts);
  store.setPreviewAnnotations(draftTarget, snapshot.previewAnnotations);
  store.setReviewComments(draftTarget, snapshot.reviewComments);
  store.setThreadContexts(draftTarget, snapshot.threadContexts);
  store.setEnvironmentContexts(draftTarget, snapshot.environmentContexts);
  return images;
}

export interface MultipleModelTarget {
  readonly selection: ModelSelection;
  readonly text: string;
  /** Set when the selection maps to an agent-team role assignment. */
  readonly role?: { readonly id: string; readonly label: string };
}

/**
 * The thread each selected model starts for a multiple-model send, in
 * selection order, or why that model cannot take the message.
 */
export function resolveMultipleModelTargets(input: {
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly messageText: string;
  /** roleId -> assigned provider/model; matching selections get the role label + prompt prefix. */
  readonly roleAssignments?: ReadonlyMap<string, ModelSelection> | undefined;
  readonly roles?:
    | ReadonlyArray<{ readonly id: string; readonly label: string; readonly prompt?: string }>
    | undefined;
}): Array<MultipleModelTarget | { readonly error: string }> {
  const { messageText } = input;
  const roleBySelection = (selection: ModelSelection) => {
    if (!input.roleAssignments || !input.roles) return undefined;
    for (const [roleId, assigned] of input.roleAssignments) {
      if (assigned.instanceId !== selection.instanceId) continue;
      if (assigned.model !== undefined && assigned.model !== selection.model) continue;
      const role = input.roles.find((r) => r.id === roleId);
      if (role) return role;
    }
    return undefined;
  };
  return input.selections.map((selection) => {
    const provider = input.providerInstanceEntries.find(
      (entry) => entry.instanceId === selection.instanceId,
    );
    if (!provider?.enabled || !provider.isAvailable || provider.status !== "ready") {
      return { error: `Provider for ${selection.model} is unavailable.` };
    }
    const providerBlockReason = getAntigravitySendBlockReason(provider.snapshot, selection.model);
    if (providerBlockReason) return { error: providerBlockReason };
    const providerState = getComposerProviderState({
      provider: provider.driverKind,
      model: selection.model,
      models: provider.models,
      modelOptions: selection.options,
      promptInjectionState: getComposerPromptInjectionState(messageText),
    });
    const role = roleBySelection(selection);
    const baseText = formatOutgoingPrompt({
      provider: provider.driverKind,
      model: selection.model,
      models: provider.models,
      effort: providerState.promptEffort,
      text: messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    });
    return {
      selection: createModelSelection(
        selection.instanceId,
        selection.model,
        providerState.modelOptionsForDispatch,
      ),
      text: role?.prompt ? `${role.prompt}\n\n${baseText}` : baseText,
      ...(role === undefined ? {} : { role: { id: role.id, label: role.label } }),
    };
  });
}

export const teamThreadSelectionsAtom = Atom.family((_threadId: string) =>
  Atom.make<true | null>(null).pipe(Atom.keepAlive),
);

export {
  isAgentTeamThread,
  resolveTeamSelectionsFromRoleAssignments,
} from "@egresscode/shared/agentTeamSend";

export interface AgentTeamSendPlan {
  /** Hydrated selection the orchestrator's normal send dispatches with. */
  readonly selection: ModelSelection;
  /** Orchestrator brief + delegation instructions + teammate roster. */
  readonly leadPrompt: string;
  /** Prompt-injected effort for the resolved lead model, when applicable. */
  readonly promptEffort?: string | null;
}

const FLASH_INSPECTOR_CANDIDATES: ReadonlyArray<{
  readonly slugPattern: RegExp;
  readonly lowEffortOption?: { readonly id: string; readonly value: string };
}> = [
  { slugPattern: /gemini.*flash/i, lowEffortOption: { id: "thinking_level", value: "low" } },
  {
    slugPattern: /gpt-6-luna|codex-spark|mini|flash/i,
    lowEffortOption: { id: "reasoningEffort", value: "low" },
  },
  { slugPattern: /haiku/i, lowEffortOption: { id: "effort", value: "low" } },
  { slugPattern: /^composer-2$/i, lowEffortOption: { id: "reasoning_effort", value: "low" } },
];

export function resolveDefaultInspectorSelection(
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>,
): ModelSelection | null {
  const readyEntries = providerInstanceEntries.filter(
    (entry) => entry.enabled && entry.isAvailable && entry.status === "ready",
  );
  for (const candidate of FLASH_INSPECTOR_CANDIDATES) {
    for (const entry of readyEntries) {
      const matched = entry.models.find((model) => candidate.slugPattern.test(model.slug));
      if (matched) {
        return createModelSelection(
          entry.instanceId,
          matched.slug,
          candidate.lowEffortOption ? [candidate.lowEffortOption] : undefined,
        );
      }
    }
  }
  return null;
}

export interface TeamSendOverride {
  readonly sendToTeam: boolean;
  readonly sendWithoutTeam: boolean;
}

const DEFAULT_TEAM_SEND_OVERRIDE: TeamSendOverride = {
  sendToTeam: false,
  sendWithoutTeam: false,
};

export function readTeamSendOverride(
  overridesByRouteKey: Readonly<Record<string, TeamSendOverride>> | undefined,
  routeKey: string,
): TeamSendOverride {
  return overridesByRouteKey?.[routeKey] ?? DEFAULT_TEAM_SEND_OVERRIDE;
}

export function applyTeamSendOverridePatch(
  overridesByRouteKey: Readonly<Record<string, TeamSendOverride>>,
  routeKey: string,
  patch: Partial<TeamSendOverride>,
): Readonly<Record<string, TeamSendOverride>> {
  const previous = readTeamSendOverride(overridesByRouteKey, routeKey);
  const next: TeamSendOverride = {
    sendToTeam: patch.sendToTeam ?? previous.sendToTeam,
    sendWithoutTeam: patch.sendWithoutTeam ?? previous.sendWithoutTeam,
  };
  if (
    next.sendToTeam === previous.sendToTeam &&
    next.sendWithoutTeam === previous.sendWithoutTeam
  ) {
    return overridesByRouteKey;
  }
  if (!next.sendToTeam && !next.sendWithoutTeam) {
    if (!(routeKey in overridesByRouteKey)) {
      return overridesByRouteKey;
    }
    const { [routeKey]: _removed, ...rest } = overridesByRouteKey;
    return rest;
  }
  return {
    ...overridesByRouteKey,
    [routeKey]: next,
  };
}

function providerCanLead(provider: ProviderInstanceEntry | undefined, model: string): boolean {
  return (
    !!provider?.enabled &&
    provider.isAvailable &&
    provider.status === "ready" &&
    getAntigravitySendBlockReason(provider.snapshot, model) === null
  );
}

export function resolveRouteTeamPendingHandoffSelection(input: {
  readonly overridesByRouteKey: Readonly<Record<string, TeamSendOverride>> | undefined;
  readonly routeKey: string;
  readonly selectedModelSelection: ModelSelection | null | undefined;
  readonly isExistingTeam: boolean;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null | undefined;
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
}): ModelSelection | null {
  const override = readTeamSendOverride(input.overridesByRouteKey, input.routeKey);
  const canOptInTeamSend =
    (override.sendToTeam &&
      resolveTeamSelectionsFromRoleAssignments(input.roleAssignments).length >= 2) ||
    ((input.multipleModelSelections?.length ?? 0) >= 2 &&
      input.roleAssignments?.orchestrator !== undefined);
  const orchestratorSelection = input.roleAssignments?.orchestrator;
  const orchestratorProviderEntry = orchestratorSelection
    ? input.providerInstanceEntries.find(
        (entry) => entry.instanceId === orchestratorSelection.instanceId,
      )
    : undefined;
  const orchestratorAvailable =
    orchestratorSelection !== undefined &&
    providerCanLead(orchestratorProviderEntry, orchestratorSelection.model);
  return resolveEffectiveNextTurnModelSelection({
    selectedModelSelection: input.selectedModelSelection,
    isExistingTeam: input.isExistingTeam,
    sendToTeam: canOptInTeamSend,
    sendWithoutTeam: override.sendWithoutTeam,
    roleAssignments: input.roleAssignments,
    orchestratorAvailable,
  });
}

export function buildAgentTeamSendPlan(input: {
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly messageText: string;
  readonly roleAssignments?: ReadonlyMap<string, ModelSelection> | undefined;
  readonly roles?:
    | ReadonlyArray<{ readonly id: string; readonly label: string; readonly prompt?: string }>
    | undefined;
  readonly isFollowUp?: boolean;
  /** The model in the composer, used when the assigned lead is unavailable. */
  readonly composerSelection?: ModelSelection | null | undefined;
}): AgentTeamSendPlan | null {
  const orchestratorAssignment = input.roleAssignments?.get("orchestrator");
  if (!orchestratorAssignment) return null;
  const normalizedRoles = input.roles ? normalizeAgentRoles(input.roles) : DEFAULT_AGENT_ROLES;
  const providerFor = (instanceId: ModelSelection["instanceId"]) =>
    input.providerInstanceEntries.find((entry) => entry.instanceId === instanceId);
  const sanitizeSelection = (selection: ModelSelection) => {
    const model = providerFor(selection.instanceId)?.models.find(
      (candidate) => candidate.slug === selection.model,
    );
    return sanitizeModelSelectionOptions(
      selection,
      model && (model.capabilities?.optionDescriptors ?? []).map((option) => option.id),
    );
  };
  const effectiveRoleAssignments = new Map(input.roleAssignments);
  if (
    !effectiveRoleAssignments.has("inspector") &&
    normalizedRoles.some((role) => role.id === "inspector")
  ) {
    const defaultInspector = resolveDefaultInspectorSelection(input.providerInstanceEntries);
    if (defaultInspector) effectiveRoleAssignments.set("inspector", defaultInspector);
  }
  const assignedLead = sanitizeSelection(orchestratorAssignment);
  const picked = input.composerSelection ?? null;
  const leadBase = providerCanLead(providerFor(assignedLead.instanceId), assignedLead.model)
    ? assignedLead
    : picked !== null && providerCanLead(providerFor(picked.instanceId), picked.model)
      ? sanitizeSelection(picked)
      : null;
  if (leadBase === null) return null;
  const leadProvider = providerFor(leadBase.instanceId);
  if (!leadProvider) return null;
  const leadProviderState = getComposerProviderState({
    provider: leadProvider.driverKind,
    model: leadBase.model,
    models: leadProvider.models,
    modelOptions: leadBase.options,
    promptInjectionState: getComposerPromptInjectionState(input.messageText),
  });
  const rosterLine = (label: string | undefined, selection: ModelSelection, prompt?: string) => {
    const provider = providerFor(selection.instanceId);
    const who = label
      ? `${label} (${provider?.displayName ?? selection.instanceId})`
      : (provider?.displayName ?? selection.instanceId);
    const availability =
      provider?.enabled && provider.isAvailable && provider.status === "ready"
        ? ""
        : " (provider unavailable, report it instead of delegating to it)";
    const brief = prompt ? ` Brief: ${prompt}` : "";
    const optionsHint =
      selection.options && selection.options.length > 0
        ? `, options ${JSON.stringify(selection.options)}`
        : "";
    return `- ${who}: providerInstanceId "${selection.instanceId}", model "${selection.model}"${optionsHint}.${brief}${availability}`;
  };
  const coveredModels = new Set<string>();
  const rosterLines: string[] = [];
  for (const role of normalizedRoles) {
    if (role.id === "orchestrator") continue;
    const assigned = effectiveRoleAssignments.get(role.id);
    if (!assigned) continue;
    coveredModels.add(`${assigned.instanceId}\0${assigned.model}`);
    rosterLines.push(rosterLine(role.label, sanitizeSelection(assigned), role.prompt));
  }
  for (const selection of input.selections) {
    if (selection.instanceId === leadBase.instanceId && selection.model === leadBase.model) {
      continue;
    }
    if (coveredModels.has(`${selection.instanceId}\0${selection.model}`)) continue;
    rosterLines.push(rosterLine(undefined, sanitizeSelection(selection)));
  }
  const orchestratorRole = normalizedRoles.find((role) => role.id === "orchestrator");
  const hasPlannerTeammate = normalizedRoles.some(
    (role) =>
      role.id !== "orchestrator" &&
      (role.id === "planner" || role.label.toLowerCase().includes("planner")) &&
      effectiveRoleAssignments.has(role.id),
  );
  const leadPrompt = [
    orchestratorRole?.prompt,
    input.isFollowUp ? TEAM_LEAD_FOLLOWUP_INSTRUCTIONS : TEAM_LEAD_INSTRUCTIONS,
    !input.isFollowUp && hasPlannerTeammate ? TEAM_PLANNER_INSTRUCTIONS : null,
    rosterLines.length > 0 ? `Teammates:\n${rosterLines.join("\n")}` : null,
    input.isFollowUp ? "User follow-up request:" : "User request:",
  ]
    .filter((part) => part !== undefined && part !== null)
    .join("\n\n");
  return {
    selection: createModelSelection(
      leadBase.instanceId,
      leadBase.model,
      leadProviderState.modelOptionsForDispatch,
    ),
    leadPrompt,
    ...(leadProviderState.promptEffort ? { promptEffort: leadProviderState.promptEffort } : {}),
  };
}

export type AgentTeamSendBlockReason =
  | "no-orchestrator"
  | "too-few-models"
  | "orchestrator-unavailable";

export const AGENT_TEAM_SEND_BLOCK_MESSAGES: Record<AgentTeamSendBlockReason, string> = {
  "no-orchestrator": "Assign an Orchestrator role to send to the team.",
  "too-few-models": "A team needs at least 2 models.",
  "orchestrator-unavailable": "Orchestrator model unavailable.",
};

/**
 * Why a team send cannot start, mirroring the checks `buildAgentTeamSendPlan`
 * makes before it returns null. Null when nothing blocks it.
 */
export function agentTeamSendBlockReason(input: {
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly roleAssignments: AgentRoleAssignments | undefined;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
}): AgentTeamSendBlockReason | null {
  const orchestratorAssignment = input.roleAssignments?.orchestrator;
  if (!orchestratorAssignment) return "no-orchestrator";
  if (input.selections.length < 2) return "too-few-models";
  const leadBase =
    input.selections.find(
      (selection) =>
        selection.instanceId === orchestratorAssignment.instanceId &&
        selection.model === orchestratorAssignment.model,
    ) ?? orchestratorAssignment;
  const leadProvider = input.providerInstanceEntries.find(
    (entry) => entry.instanceId === leadBase.instanceId,
  );
  if (
    !leadProvider?.enabled ||
    !leadProvider.isAvailable ||
    leadProvider.status !== "ready" ||
    getAntigravitySendBlockReason(leadProvider.snapshot, leadBase.model)
  ) {
    return "orchestrator-unavailable";
  }
  return null;
}

export type AgentTeamSendResolution =
  | {
      readonly kind: "team";
      readonly plan: AgentTeamSendPlan;
      readonly selections: ReadonlyArray<ModelSelection>;
    }
  | { readonly kind: "blocked"; readonly reason: AgentTeamSendBlockReason }
  | { readonly kind: "none" };

/** Resolves agent-team send from `sendToTeam` / role roster; blocks when the plan cannot be built. */
export function resolveAgentTeamSend(
  input: (
    | {
        readonly sendToTeam: boolean;
        readonly sendWithoutTeam: boolean;
        readonly overridesByRouteKey?: never;
        readonly routeKey?: never;
      }
    | {
        readonly overridesByRouteKey: Readonly<Record<string, TeamSendOverride>> | undefined;
        readonly routeKey: string;
        readonly sendToTeam?: never;
        readonly sendWithoutTeam?: never;
      }
  ) & {
    readonly isExistingTeam: boolean;
    readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
    readonly roleAssignments: AgentRoleAssignments | undefined;
    readonly roles?:
      | ReadonlyArray<{ readonly id: string; readonly label: string; readonly prompt?: string }>
      | undefined;
    readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly messageText: string;
    readonly composerSelection?: ModelSelection | null | undefined;
  },
): AgentTeamSendResolution {
  const routeOverride =
    input.routeKey !== undefined
      ? readTeamSendOverride(input.overridesByRouteKey, input.routeKey)
      : undefined;
  const sendToTeam = routeOverride ? routeOverride.sendToTeam : (input.sendToTeam ?? false);
  const sendWithoutTeam = routeOverride
    ? routeOverride.sendWithoutTeam
    : (input.sendWithoutTeam ?? false);
  const optedIn = sendToTeam && !input.isExistingTeam;
  const teamSelections =
    optedIn || input.isExistingTeam
      ? resolveTeamSelectionsFromRoleAssignments(input.roleAssignments)
      : input.multipleModelSelections;
  const plan =
    sendWithoutTeam ||
    teamSelections === null ||
    (!input.isExistingTeam && teamSelections.length < 2)
      ? null
      : buildAgentTeamSendPlan({
          selections: teamSelections,
          providerInstanceEntries: input.providerInstanceEntries,
          messageText: input.messageText,
          roleAssignments:
            input.roleAssignments && Object.keys(input.roleAssignments).length > 0
              ? new Map(Object.entries(input.roleAssignments))
              : undefined,
          roles: input.roles,
          isFollowUp: input.isExistingTeam,
          composerSelection: input.composerSelection,
        });
  if (plan !== null && teamSelections !== null) {
    return { kind: "team", plan, selections: teamSelections };
  }
  if (optedIn && !sendWithoutTeam) {
    const reason =
      agentTeamSendBlockReason({
        selections: teamSelections ?? [],
        roleAssignments: input.roleAssignments,
        providerInstanceEntries: input.providerInstanceEntries,
      }) ?? "orchestrator-unavailable";
    // A usage-limited or offline lead must not swallow the click. The selected model can still send.
    if (reason === "orchestrator-unavailable") {
      return { kind: "none" };
    }
    return { kind: "blocked", reason };
  }
  return { kind: "none" };
}

/**
 * The attachments a turn sends: the server's upload records when it takes uploads, otherwise
 * images inlined as data URLs. Waits for in-flight uploads; rejects when one cannot go out.
 */
export function prepareTurnAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly usesAttachmentUploads: boolean;
  readonly draftTarget: ComposerThreadTarget;
}) {
  const { environmentId, usesAttachmentUploads, draftTarget } = input;
  return Promise.all(
    input.attachments.map(async (attachment) => {
      if (usesAttachmentUploads) {
        await refreshExpiredAttachmentUploads({
          environmentId,
          images: [attachment],
          draftTarget,
        });
        const uploaded = getUploadedAttachments({ environmentId, images: [attachment] })?.[0];
        if (!uploaded) {
          throw new Error(`Attachment '${attachment.name}' failed to upload.`);
        }
        return uploaded;
      }
      if (attachment.type !== "image") {
        throw new Error("This server does not support file attachments.");
      }
      return {
        type: "image" as const,
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        dataUrl: await readFileAsDataUrl(attachment.file),
        ...(attachment.source ? { source: attachment.source } : {}),
      };
    }),
  );
}
