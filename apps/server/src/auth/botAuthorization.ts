import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  GitRunStackedActionInput,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  isBotCredentialSubject,
  isBotForbiddenDispatchCommandType,
  type AuthEnvironmentScope,
  type OrchestrationV2Command,
} from "@egresscode/contracts";
import * as Schema from "effect/Schema";

const decodeGitStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);

const BOT_FORBIDDEN_RPC_METHODS = [
  ORCHESTRATION_V2_WS_METHODS.stopWorkflow,
  ORCHESTRATION_V2_WS_METHODS.forceStopThread,
  ORCHESTRATION_V2_WS_METHODS.launchThread,
  ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
] as const;

const BOT_FORBIDDEN_GIT_STACKED_ACTIONS = new Set([
  "commit",
  "push",
  "commit_push",
  "commit_push_pr",
] as const);

export function botDeniedRpcScope(
  subject: string,
  method: string,
  payload: unknown,
): AuthEnvironmentScope | undefined {
  if (!isBotCredentialSubject(subject)) return undefined;
  if ((BOT_FORBIDDEN_RPC_METHODS as ReadonlyArray<string>).includes(method)) {
    return AuthOrchestrationOperateScope;
  }
  if (method === WS_METHODS.gitRunStackedAction && payload !== undefined) {
    const decoded = decodeGitStackedAction(payload);
    if (BOT_FORBIDDEN_GIT_STACKED_ACTIONS.has(decoded.action)) {
      return AuthOrchestrationOperateScope;
    }
  }
  if (method === WS_METHODS.pullRequestsSubmitReview) {
    return AuthOrchestrationOperateScope;
  }
  return undefined;
}

export function botDeniedDispatchCommand(
  subject: string,
  command: OrchestrationV2Command,
): AuthEnvironmentScope | undefined {
  if (!isBotCredentialSubject(subject)) return undefined;
  if (isBotForbiddenDispatchCommandType(command.type)) {
    return AuthOrchestrationOperateScope;
  }
  return undefined;
}

export const botOrchestrationReadScopes = [AuthOrchestrationReadScope] as const;
