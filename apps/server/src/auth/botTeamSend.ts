import {
  isProviderAvailable,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type ServerProvider,
} from "@egresscode/contracts";
import {
  buildAgentTeamLeadPrompt,
  isAgentTeamThread,
  resolveTeamSelectionsFromRoleAssignments,
  type AgentTeamProviderSnapshot,
} from "@egresscode/shared/agentTeamSend";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { formatBotPrefixedMessageText } from "./botThreadApi.ts";
import type { OrchestrationV2ConversationMessage } from "@egresscode/contracts";

const serverProviderSnapshot = (
  provider: ServerProvider | undefined,
): AgentTeamProviderSnapshot | undefined => {
  if (provider === undefined) return undefined;
  return {
    instanceId: provider.instanceId,
    displayName: provider.displayName ?? provider.instanceId,
    enabled: provider.enabled,
    isAvailable: provider.enabled && provider.installed && isProviderAvailable(provider),
    status: provider.status,
  };
};

const resolveBotTeamProviders = Effect.gen(function* () {
  const registry = Option.getOrNull(yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry));
  if (registry === null) return [] as ReadonlyArray<ServerProvider>;
  return yield* registry.getProviders.pipe(Effect.orElseSucceed(() => []));
});

export type BotTeamDispatchPlan = {
  readonly dispatchText: string;
  readonly orchestratorModel?: ModelSelection;
};

export const resolveBotTeamDispatchPlan = Effect.fn("botTeamSend.resolveBotTeamDispatchPlan")(
  function* (input: {
    readonly sendWithoutTeam?: boolean | undefined;
    readonly botName: string;
    readonly callerText: string;
    readonly isNewThread: boolean;
    readonly threadMessages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly thread?: OrchestrationV2AppThread | undefined;
  }) {
    const labeledText = formatBotPrefixedMessageText(input.botName, input.callerText);
    if (input.sendWithoutTeam === true) {
      return { dispatchText: labeledText };
    }

    const serverSettingsService = Option.getOrNull(
      yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    );
    const globalSettings = serverSettingsService
      ? yield* serverSettingsService.getSettings.pipe(Effect.orElseSucceed(() => null))
      : null;
    if (globalSettings === null) {
      return { dispatchText: labeledText };
    }

    const roleAssignments =
      input.thread?.agentRoleAssignments ?? globalSettings.agentRoleAssignments;
    const selections = resolveTeamSelectionsFromRoleAssignments(roleAssignments);
    if (!roleAssignments?.orchestrator || selections.length < 2) {
      return { dispatchText: labeledText };
    }

    const providers = yield* resolveBotTeamProviders;
    const providerFor = (instanceId: ModelSelection["instanceId"]) =>
      serverProviderSnapshot(providers.find((provider) => provider.instanceId === instanceId));

    const isFollowUp = !input.isNewThread && isAgentTeamThread(input.threadMessages);
    const lead = buildAgentTeamLeadPrompt({
      selections,
      roleAssignments,
      roles: input.thread?.agentRoles ?? globalSettings.agentRoles,
      isFollowUp,
      providerFor,
    });
    if (lead === null) {
      return { dispatchText: labeledText };
    }

    return {
      dispatchText: `${lead.leadPrompt}\n\n${labeledText}`,
      orchestratorModel: lead.orchestratorSelection,
    };
  },
);
