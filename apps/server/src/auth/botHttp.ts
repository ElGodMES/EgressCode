import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  BOT_TOKEN_PREFIX,
  type BotMessagePostRequest,
  type BotModelEntry,
  type BotTeamEntry,
  type BotTeamListResult,
  type BotTeamUsage,
  type BotThreadCreateRequest,
  type BotUsageQuotaWindow,
  type BotUsageTotals,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentBotAuthenticatedPrincipal,
  EnvironmentBotPeerRefusedError,
  EnvironmentHttpApi,
  EnvironmentInternalError,
  EnvironmentRequestInvalidError,
  EnvironmentResourceNotFoundError,
  EnvironmentScopeRequiredError,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  type Project,
  ProjectId,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type ServerSettings,
  ThreadId,
  UsageDay,
  type UsageLimitSourceSnapshot,
  type UsageProviderKind,
  type UsageSummary,
} from "@egresscode/contracts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { HttpServerRequest } from "effect/http";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";

import {
  annotateEnvironmentRequest,
  currentEnvironmentTraceId,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "./http.ts";
import * as BotCredentialStore from "./BotCredentialStore.ts";
import * as BotPostAudit from "./BotPostAudit.ts";
import { acceptsPrivateNetworkConnection, isLoopbackHost } from "../startupAccess.ts";
import { requestUrl } from "../requestUrl.ts";
import { parseBearerToken } from "./EnvironmentAuth.ts";
import {
  isReservedChecklistCapCommandId,
  isReservedChecklistCapMessageId,
} from "../orchestration-v2/ChecklistCapContinuation.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageService from "../usage/UsageService.ts";
import { readCustomModelEntries } from "@egresscode/shared/model";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import {
  canAutomaticallySelectProvider,
  type ProviderBillingMetadataSources,
} from "@egresscode/shared/usageLimits";
import { waitForBotThreadReply } from "./botWait.ts";
import {
  BOT_WAIT_MAX_TIMEOUT_MS,
  BotInvalidMessageCursorError,
  botChecklistFromProjection,
  botSubagentsFromProjection,
  formatBotEtIso,
  formatBotPrefixedMessageText,
  mapBotThreadShellSummary,
  pageBotThreadMessages,
  selectDefaultBotProjectShell,
  shellRowForThread,
} from "./botThreadApi.ts";
import {
  listEffectiveBotTeams,
  resolveBotCreateTeamSelection,
  resolveBotServerSettings,
  resolveBotTeamDispatchPlan,
  resolveBotTeamProviders,
  resolveBotThreadTeamInfo,
  toBotThreadTeamInfo,
} from "./botTeamSend.ts";

const isThreadNotFound = (error: unknown) =>
  Predicate.hasProperty(error, "cause") &&
  Predicate.hasProperty(error.cause, "_tag") &&
  error.cause._tag === "ProjectionStoreThreadNotFoundError";

const FORWARDED_PEER_HEADERS = [
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-for",
  "forwarded",
  "cf-connecting-ip",
] as const;

const hasForwardedPeerHeader = (headers: Record<string, string | undefined>): boolean => {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (
      (FORWARDED_PEER_HEADERS as ReadonlyArray<string>).includes(lower) &&
      headers[key] !== undefined
    ) {
      return true;
    }
  }
  return false;
};

const requirePrivateBotPeer = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (hasForwardedPeerHeader(request.headers)) {
    const traceId = yield* currentEnvironmentTraceId;
    return yield* new EnvironmentBotPeerRefusedError({ code: "peer_refused", traceId });
  }
  const host = Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.hostname));
  const socketDecision = yield* Effect.sync((): boolean | null => {
    try {
      const incoming = NodeHttpServerRequest.toIncomingMessage(request) as
        | { readonly socket?: { readonly remoteAddress?: string; readonly localAddress?: string } }
        | undefined;
      const socket = incoming?.socket;
      if (socket === undefined) {
        return null;
      }
      return (
        socket.remoteAddress !== undefined &&
        socket.localAddress !== undefined &&
        acceptsPrivateNetworkConnection(socket)
      );
    } catch {
      return null;
    }
  });
  const allowed =
    socketDecision !== null ? socketDecision : host !== undefined && isLoopbackHost(host);
  if (!allowed) {
    const traceId = yield* currentEnvironmentTraceId;
    return yield* new EnvironmentBotPeerRefusedError({ code: "peer_refused", traceId });
  }
});

const authenticateBotBearer = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = parseBearerToken(request);
  if (token === null || !token.startsWith(BOT_TOKEN_PREFIX)) {
    return yield* failEnvironmentAuthInvalid("missing_credential");
  }
  const store = yield* BotCredentialStore.BotCredentialStore;
  return yield* store.verify(token).pipe(
    Effect.catchTags({
      BotCredentialUnknownError: () => failEnvironmentAuthInvalid("invalid_credential"),
      BotCredentialRevokedError: () => failEnvironmentAuthInvalid("invalid_credential"),
    }),
  );
});

const failBotPostScope = currentEnvironmentTraceId.pipe(
  Effect.flatMap((traceId) =>
    Effect.fail(
      new EnvironmentScopeRequiredError({
        code: "insufficient_scope",
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: "bot:post",
        traceId,
      }),
    ),
  ),
);

const withBotAuth = Effect.fn("botHttp.withBotAuth")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  yield* requirePrivateBotPeer;
  const verified = yield* authenticateBotBearer;
  return yield* effect.pipe(
    Effect.provideService(EnvironmentBotAuthenticatedPrincipal, {
      credentialId: verified.id,
      name: verified.name,
      scope: verified.scope,
    }),
  );
});

const validateBotPostText = (payload: BotMessagePostRequest) => {
  const { text } = payload;
  if (typeof text !== "string" || text.trim().length === 0) {
    return failEnvironmentInvalidRequest("invalid_command");
  }
  return Effect.succeed(text);
};

const postBotThreadMessage = Effect.fn("environment.bot.postBotThreadMessage")(function* (args: {
  readonly params: { readonly threadId: ThreadId };
  readonly payload: BotMessagePostRequest;
}) {
  const principal = yield* EnvironmentBotAuthenticatedPrincipal;
  const callerText = yield* validateBotPostText(args.payload);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* Effect.flatten(threads.readShellSnapshot({ location: "active" })).pipe(
    Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
  );
  const shellRow = shellRowForThread(shell, args.params.threadId);
  if (shellRow === undefined) {
    return yield* failEnvironmentNotFound("thread_not_found");
  }
  const snapshot = yield* threads
    .getThreadSnapshot(args.params.threadId)
    .pipe(
      Effect.catch(
        (
          error,
        ): Effect.Effect<never, EnvironmentResourceNotFoundError | EnvironmentInternalError> =>
          isThreadNotFound(error)
            ? failEnvironmentNotFound("thread_not_found")
            : failEnvironmentInternal("internal_error", error),
      ),
    );
  const dispatchPlan = yield* resolveBotTeamDispatchPlan({
    sendWithoutTeam: args.payload.sendWithoutTeam,
    botName: principal.name,
    callerText,
    isNewThread: false,
    threadMessages: snapshot.projection.messages,
    thread: snapshot.projection.thread,
  });
  const messageId = MessageId.make(NodeCrypto.randomUUID());
  const commandId = CommandId.make(`bot-post:${principal.credentialId}:${messageId}`);
  const dispatchText = dispatchPlan.dispatchText;
  yield* threads
    .dispatch({
      type: "message.dispatch",
      commandId,
      threadId: args.params.threadId,
      messageId,
      text: dispatchText,
      attachments: [],
      ...(dispatchPlan.teamSlot === undefined ? {} : { teamSlot: dispatchPlan.teamSlot }),
      ...(dispatchPlan.orchestratorModel === undefined
        ? {}
        : { modelSelection: dispatchPlan.orchestratorModel }),
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    })
    .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
  const audit = yield* BotPostAudit.BotPostAudit;
  yield* appendAcceptedBotPost(audit, {
    botName: principal.name,
    threadId: args.params.threadId,
    messageId,
    textLength: callerText.length,
  });
  return { messageId: `${messageId}` };
});

const appendAcceptedBotPost = Effect.fn("environment.bot.appendAcceptedBotPost")(function* (
  audit: BotPostAudit.BotPostAudit["Service"],
  input: Parameters<BotPostAudit.BotPostAudit["Service"]["append"]>[0],
) {
  // Dispatch has committed. A retry could send another message.
  yield* audit.append(input).pipe(
    Effect.catch((error) =>
      Effect.logError("Could not audit accepted bot message", {
        threadId: input.threadId,
        messageId: input.messageId,
        reason: error.reason._tag,
      }),
    ),
  );
});

const isBotInvalidMessageCursorError = Schema.is(BotInvalidMessageCursorError);

const DIRECT_USAGE_PROVIDERS = new Set<string>([
  "claude",
  "codex",
  "grok",
  "cursor",
  "openai",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "devin",
  "kiro",
  "fx",
  "acpRegistry",
]);

const mapProviderToUsageKind = (driver: string, instanceId: string): UsageProviderKind | null => {
  if (driver === "claudeAgent") return "claude";
  if (driver === "acpRegistry") {
    return instanceId.toLowerCase().includes("devin") ? "devin" : "acpRegistry";
  }
  return DIRECT_USAGE_PROVIDERS.has(driver) ? (driver as UsageProviderKind) : null;
};

const formatIsoInEt = (iso: string): string =>
  Option.match(DateTime.make(iso), {
    onNone: () => iso,
    onSome: (dt) => formatBotEtIso(dt),
  });

const quotaWindowAppliesToModel = (
  driver: string,
  model: string,
  window: ServerProviderUsageWindow,
): boolean => {
  if (window.modelIds && !window.modelIds.includes(model)) return false;
  if (window.providerIds && !window.providerIds.includes(model.split("/")[0] ?? "")) {
    return false;
  }
  if (driver === "antigravity") {
    const family = model.match(/^(gemini|claude|gpt)-/)?.[1];
    const pool = window.id.match(/^(gemini|claude|gpt|3p)-/)?.[1];
    return (
      pool === undefined ||
      family === undefined ||
      pool === family ||
      (pool === "3p" && (family === "claude" || family === "gpt"))
    );
  }
  if (driver === "opencode") {
    return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
  }
  return true;
};

const computeBotUsageTotals = (
  summary: UsageSummary | null,
  sinceDay: string,
  untilDay: string,
  pairs: ReadonlyArray<{ readonly usageProvider: UsageProviderKind; readonly model: string }>,
): BotUsageTotals | null => {
  if (summary === null) return null;
  const deduped = new Set(pairs.map((pair) => `${pair.usageProvider}\u0000${pair.model}`));
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;

  for (const bucket of summary.buckets) {
    if (!deduped.has(`${bucket.provider}\u0000${bucket.model}`)) continue;
    const bucketInput =
      bucket.totals.uncachedInputTokens +
      bucket.totals.cachedInputTokens +
      bucket.totals.cacheCreationTokens;
    calls += bucket.records;
    inputTokens += bucketInput;
    outputTokens += bucket.totals.outputTokens;
    totalTokens += bucketInput + bucket.totals.outputTokens;
    costUsd += bucket.costUsd;
  }

  return {
    window: "today_et",
    sinceDay,
    untilDay,
    calls,
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd,
  };
};

const computeBotQuota = (
  targets: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly model: string;
  }>,
  providers: ReadonlyArray<ServerProvider>,
  limitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
) => {
  const seenTargets = new Set<string>();
  const windowMap = new Map<string, BotUsageQuotaWindow>();
  let latestCheckedAtMs = -Infinity;
  let latestCheckedAt: string | null = null;
  let firstUnavailableReason: string | null = null;

  for (const target of targets) {
    const targetKey = `${target.instanceId}\u0000${target.driver}\u0000${target.model}`;
    if (seenTargets.has(targetKey)) continue;
    seenTargets.add(targetKey);

    const provider = providers.find((candidate) => candidate.instanceId === target.instanceId);
    const limitsList: Array<ServerProviderUsageLimits> = [];
    if (provider?.usageLimits) {
      limitsList.push(provider.usageLimits);
    } else {
      for (const source of limitSources) {
        for (const account of source.accounts) {
          if (account.driver === target.driver) {
            limitsList.push(account.usageLimits);
          }
        }
      }
    }

    for (const limits of limitsList) {
      const checkedAtEt = formatIsoInEt(limits.checkedAt);
      const parsedMs = Date.parse(limits.checkedAt);
      if (Number.isFinite(parsedMs)) {
        if (parsedMs > latestCheckedAtMs) {
          latestCheckedAtMs = parsedMs;
          latestCheckedAt = checkedAtEt;
        }
      } else if (latestCheckedAt === null) {
        latestCheckedAt = checkedAtEt;
      }

      if (limits.unavailable && firstUnavailableReason === null) {
        firstUnavailableReason = limits.unavailable.reason;
      }

      for (const window of limits.windows) {
        if (!quotaWindowAppliesToModel(target.driver, target.model, window)) continue;
        const windowKey = `${target.instanceId}\u0000${window.id}`;
        if (windowMap.has(windowKey)) continue;
        windowMap.set(windowKey, {
          id: window.id,
          kind: window.kind,
          label: window.label,
          instanceId: target.instanceId,
          provider: target.driver,
          usedPercent: window.usedPercent,
          remainingPercent: Math.max(0, Math.min(100, 100 - window.usedPercent)),
          resetsAt: window.resetsAt ? formatIsoInEt(window.resetsAt) : null,
          ...(window.windowDurationMins !== undefined
            ? { windowDurationMins: window.windowDurationMins }
            : {}),
        });
      }
    }
  }

  const windows = Array.from(windowMap.values());
  return {
    checkedAt: latestCheckedAt,
    windows,
    unavailableReason: windows.length === 0 ? firstUnavailableReason : null,
  };
};

const buildBotTeamUsage = (
  targets: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly model: string;
  }>,
  usageSummary: UsageSummary | null,
  todayEt: string,
  providers: ReadonlyArray<ServerProvider>,
  limitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
): BotTeamUsage => {
  const usagePairs = targets.flatMap((target) => {
    const usageProvider = mapProviderToUsageKind(target.driver, target.instanceId);
    return usageProvider ? [{ usageProvider, model: target.model }] : [];
  });
  const totals = computeBotUsageTotals(usageSummary, todayEt, todayEt, usagePairs);
  const quota = computeBotQuota(targets, providers, limitSources);
  return {
    tracked: totals !== null || quota.windows.length > 0 || quota.checkedAt !== null,
    totals,
    quota,
  };
};

const listBotTeams = Effect.fn("environment.bot.listTeams")(
  function* (): Effect.fn.Return<BotTeamListResult> {
    const settings = yield* resolveBotServerSettings;
    const providers = yield* resolveBotTeamProviders;

    const limitSourcesService = Option.getOrNull(
      yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources),
    );
    const limitSources = limitSourcesService
      ? yield* limitSourcesService.current.pipe(Effect.orElseSucceed(() => []))
      : [];

    const now = yield* DateTime.now;
    const todayEt = formatBotEtIso(now).slice(0, 10);
    const todayUsageDay = UsageDay.make(todayEt);

    const usageService = Option.getOrNull(yield* Effect.serviceOption(UsageService.UsageService));
    const usageSummary = usageService
      ? yield* usageService
          .readSummary({
            sinceDay: todayUsageDay,
            untilDay: todayUsageDay,
            timeZone: "America/New_York",
            provisional: true,
          })
          .pipe(
            Effect.timeoutOption(Duration.seconds(3)),
            Effect.map(Option.getOrNull),
            Effect.orElseSucceed(() => null),
          )
      : null;

    const catalog = yield* listEffectiveBotTeams({ settings, providers });
    const teams: Array<BotTeamEntry> = catalog.teams.map((team) => ({
      id: team.id,
      label: team.label,
      isDefault: team.isDefault,
      available: team.available,
      orchestrator: team.orchestrator,
      roles: team.roles,
      usage: buildBotTeamUsage(
        team.roles.map((role) => ({
          instanceId: role.instanceId,
          driver: role.driver,
          model: role.model,
        })),
        usageSummary,
        todayEt,
        providers,
        limitSources,
      ),
    }));

    const defaultSelection = settings?.defaultModelSelection ?? null;
    const models: Array<BotModelEntry> = [];
    for (const provider of providers) {
      if (!provider.enabled || !provider.installed) continue;
      const available =
        isProviderAvailable(provider) &&
        provider.status === "ready" &&
        provider.auth.status !== "unauthenticated";
      const displayName = provider.displayName ?? provider.instanceId;
      for (const modelEntry of provider.models) {
        const model = modelEntry.slug;
        models.push({
          instanceId: provider.instanceId,
          driver: provider.driver,
          displayName,
          model,
          name: modelEntry.name,
          isDefault:
            defaultSelection !== null &&
            defaultSelection.instanceId === provider.instanceId &&
            defaultSelection.model === model,
          available,
          usage: buildBotTeamUsage(
            [{ instanceId: provider.instanceId, driver: provider.driver, model }],
            usageSummary,
            todayEt,
            providers,
            limitSources,
          ),
        });
      }
    }

    return {
      defaultTeamId: catalog.defaultTeamId,
      defaultTeamLabel: catalog.defaultTeamLabel,
      teams,
      models,
    };
  },
);

const listBotThreads = Effect.fn("environment.bot.listThreads")(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* Effect.flatten(threads.readShellSnapshot({ location: "active" })).pipe(
    Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
  );
  const rows = [...shell.threads, ...shell.archivedThreads].filter(
    (thread) => thread.deletedAt === null,
  );
  return { threads: rows.map(mapBotThreadShellSummary) };
});

const listBotProjects = Effect.fn("environment.bot.listProjects")(function* () {
  const projectService = yield* ProjectService.ProjectService;
  const shells = yield* projectService
    .listShells()
    .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
  const projects = shells
    .filter((shell) => shell.archivedAt == null)
    .map((shell) => ({
      id: `${shell.id}`,
      title: shell.title,
      workspaceRoot: shell.workspaceRoot,
    }));
  return { projects };
});

const readBotThread = Effect.fn("environment.bot.readThread")(function* (args: {
  readonly params: { readonly threadId: ThreadId };
  readonly query: { readonly cursor?: string | undefined; readonly limit?: number | undefined };
}) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* Effect.flatten(threads.readShellSnapshot({ location: "active" })).pipe(
    Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
  );
  const shellRow = shellRowForThread(shell, args.params.threadId);
  const snapshot = yield* threads
    .getThreadSnapshot(args.params.threadId)
    .pipe(
      Effect.catch(
        (
          error,
        ): Effect.Effect<never, EnvironmentResourceNotFoundError | EnvironmentInternalError> =>
          isThreadNotFound(error)
            ? failEnvironmentNotFound("thread_not_found")
            : failEnvironmentInternal("internal_error", error),
      ),
    );
  const page = yield* Effect.try({
    try: () =>
      pageBotThreadMessages({
        messages: snapshot.projection.messages,
        cursor: args.query.cursor,
        limit: args.query.limit,
      }),
    catch: (error) =>
      isBotInvalidMessageCursorError(error)
        ? ("invalid_history_cursor" as const)
        : { _tag: "UnexpectedCursorError" as const, cause: error },
  }).pipe(
    Effect.catch(
      (error): Effect.Effect<never, EnvironmentRequestInvalidError | EnvironmentInternalError> =>
        error === "invalid_history_cursor"
          ? failEnvironmentInvalidRequest("invalid_history_cursor")
          : failEnvironmentInternal("internal_error", error.cause),
    ),
  );
  const status = shellRow?.status ?? "idle";
  const updatedAt = formatBotEtIso(shellRow?.updatedAt ?? snapshot.projection.updatedAt);
  const team = yield* resolveBotThreadTeamInfo({
    messages: snapshot.projection.messages,
    thread: snapshot.projection.thread,
  });
  return {
    id: snapshot.projection.thread.id,
    title: snapshot.projection.thread.title,
    status,
    updatedAt,
    team,
    messages: page.messages,
    subagents: botSubagentsFromProjection(snapshot.projection),
    checklist: botChecklistFromProjection(snapshot.projection),
    nextCursor: page.nextCursor,
  };
});

const parseWaitTimeoutMs = (payload: { readonly timeoutMs: number }) => {
  const { timeoutMs } = payload;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return failEnvironmentInvalidRequest("invalid_command");
  }
  return Effect.succeed(Math.min(timeoutMs, BOT_WAIT_MAX_TIMEOUT_MS));
};

const validateBotCreateText = (payload: BotThreadCreateRequest) => {
  const { message } = payload;
  if (typeof message !== "string" || message.trim().length === 0) {
    return failEnvironmentInvalidRequest("invalid_command");
  }
  return Effect.succeed(message.trim());
};

const isBotProviderEnabledForProject = (
  settings: ServerSettings | null,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  snapshot: ServerProvider | undefined,
): boolean => {
  if (snapshot !== undefined && (!snapshot.enabled || snapshot.status === "disabled")) {
    return false;
  }
  if (settings === null) {
    return snapshot !== undefined;
  }
  const projectOverrideEnabled =
    settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled;
  if (projectOverrideEnabled !== undefined) {
    return projectOverrideEnabled;
  }
  if (Object.hasOwn(settings.providerInstances, instanceId)) {
    return resolveProjectProviderInstanceEnabled(settings, projectId, instanceId);
  }
  return snapshot !== undefined
    ? snapshot.enabled
    : resolveProjectProviderInstanceEnabled(settings, projectId, instanceId);
};

const isBotSelectionModelHidden = (
  settings: ServerSettings | null,
  selection: ModelSelection,
): boolean => {
  if (settings === null) return false;
  const hiddenModels = settings.providerModelPreferences?.[selection.instanceId]?.hiddenModels;
  if (!hiddenModels?.includes(selection.model)) return false;
  const config = settings.providerInstances[selection.instanceId]?.config as
    | { customModels?: unknown }
    | undefined;
  return !readCustomModelEntries(config?.customModels).some(
    (entry) => entry.slug === selection.model,
  );
};

const isBotProviderUsableSnapshot = (provider: ServerProvider): boolean =>
  provider.enabled &&
  provider.installed &&
  isProviderAvailable(provider) &&
  provider.status !== "disabled" &&
  provider.status !== "error" &&
  provider.auth.status !== "unauthenticated";

const resolveBotThreadModelSelection = (input: {
  readonly resolvedTeamSelection: ModelSelection | undefined;
  readonly settings: ServerSettings | null;
  readonly effectiveSettings: ServerSettings | undefined;
  readonly projectId: ProjectId;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ModelSelection | null => {
  if (input.resolvedTeamSelection !== undefined) {
    return input.resolvedTeamSelection;
  }
  const configuredDefault = input.effectiveSettings?.defaultModelSelection ?? null;
  if (configuredDefault !== null) {
    const snapshot = input.providers.find(
      (provider) => provider.instanceId === configuredDefault.instanceId,
    );
    if (
      !isBotProviderEnabledForProject(
        input.settings,
        input.projectId,
        configuredDefault.instanceId,
        snapshot,
      )
    ) {
      return null;
    }
    if (isBotSelectionModelHidden(input.settings, configuredDefault)) {
      return null;
    }
    if (snapshot !== undefined && !isBotProviderUsableSnapshot(snapshot)) {
      return null;
    }
    if (
      snapshot === undefined &&
      input.providers.length > 0 &&
      !Object.hasOwn(input.settings?.providerInstances ?? {}, configuredDefault.instanceId)
    ) {
      return null;
    }
    return configuredDefault;
  }

  const billingSources: ProviderBillingMetadataSources = {
    providers: input.providers,
    ...(input.settings !== null ? { settings: input.settings } : {}),
  };
  const safeAutomaticProviders = input.providers.filter(
    (provider) =>
      canAutomaticallySelectProvider(provider, billingSources) &&
      isBotProviderEnabledForProject(
        input.settings,
        input.projectId,
        provider.instanceId,
        provider,
      ) &&
      isBotProviderUsableSnapshot(provider),
  );
  const orderedSafeProviders = [
    ...safeAutomaticProviders.filter(
      (provider) => provider.status === "ready" || provider.auth.status === "authenticated",
    ),
    ...safeAutomaticProviders.filter(
      (provider) => !(provider.status === "ready" || provider.auth.status === "authenticated"),
    ),
  ];
  for (const provider of orderedSafeProviders) {
    if (provider.models.length === 0) {
      return { instanceId: provider.instanceId, model: "default" };
    }
    const visibleModel = provider.models.find(
      (entry) =>
        !isBotSelectionModelHidden(input.settings, {
          instanceId: provider.instanceId,
          model: entry.slug,
        }),
    );
    if (visibleModel !== undefined) {
      return { instanceId: provider.instanceId, model: visibleModel.slug };
    }
  }
  return null;
};

const createBotThread = Effect.fn("environment.bot.createThread")(function* (args: {
  readonly payload: BotThreadCreateRequest;
}) {
  const principal = yield* EnvironmentBotAuthenticatedPrincipal;
  const callerText = yield* validateBotCreateText(args.payload);
  if (args.payload.team !== undefined && args.payload.sendWithoutTeam === true) {
    return yield* failEnvironmentInvalidRequest("invalid_command");
  }
  const requestedId = args.payload.commandId;
  if (
    requestedId !== undefined &&
    (isReservedChecklistCapCommandId(CommandId.make(requestedId)) ||
      isReservedChecklistCapMessageId(MessageId.make(requestedId)))
  ) {
    return yield* failEnvironmentInvalidRequest("invalid_command");
  }
  const projectService = yield* ProjectService.ProjectService;

  let targetProjectId: ProjectId;
  let projectEntry: Project | undefined;

  if (args.payload.projectId !== undefined) {
    const maybeProject = yield* projectService
      .getById(ProjectId.make(args.payload.projectId))
      .pipe(Effect.orElseSucceed(Option.none));
    if (Option.isNone(maybeProject) || maybeProject.value.deletedAt !== null) {
      return yield* failEnvironmentNotFound("project_not_found");
    }
    targetProjectId = maybeProject.value.id;
    projectEntry = maybeProject.value;
  } else {
    const shells = yield* projectService
      .listShells()
      .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
    const defaultShell = selectDefaultBotProjectShell(shells);
    if (defaultShell === undefined) {
      return yield* failEnvironmentNotFound("project_not_found");
    }
    targetProjectId = defaultShell.id;
    const maybeProject = yield* projectService
      .getById(defaultShell.id)
      .pipe(Effect.orElseSucceed(Option.none));
    projectEntry = Option.getOrUndefined(maybeProject);
  }

  const settings = yield* resolveBotServerSettings;
  const effectiveSettings = settings
    ? resolveProjectSettings(settings, targetProjectId, projectEntry).settings
    : undefined;
  const providers = yield* resolveBotTeamProviders;
  const teamResolution = yield* resolveBotCreateTeamSelection({
    requestedTeam: args.payload.team,
    sendWithoutTeam: args.payload.sendWithoutTeam,
    settings: effectiveSettings ?? settings,
    providers,
  });
  if (teamResolution.kind === "not_found") {
    return yield* failEnvironmentNotFound("team_not_found");
  }
  if (teamResolution.kind === "unavailable") {
    return yield* failEnvironmentInvalidRequest("team_unavailable");
  }
  const resolvedTeam = teamResolution.kind === "ok" ? teamResolution.team : null;

  const modelSelection = resolveBotThreadModelSelection({
    resolvedTeamSelection: resolvedTeam?.orchestratorSelection,
    settings,
    effectiveSettings,
    projectId: targetProjectId,
    providers,
  });
  if (modelSelection === null) {
    return yield* failEnvironmentInvalidRequest("invalid_command");
  }

  const runtimeMode = effectiveSettings?.defaultRuntimeMode ?? "full-access";
  const interactionMode = DEFAULT_PROVIDER_INTERACTION_MODE;

  const randomId = NodeCrypto.randomUUID();
  const commandId = args.payload.commandId
    ? CommandId.make(args.payload.commandId)
    : CommandId.make(`bot-create:${principal.credentialId}:${randomId}`);
  const threadId = args.payload.commandId
    ? ThreadId.make(args.payload.commandId)
    : ThreadId.make(randomId);
  const messageId = args.payload.commandId
    ? MessageId.make(args.payload.commandId)
    : MessageId.make(randomId);

  const labeledText = formatBotPrefixedMessageText(principal.name, callerText);
  const title =
    args.payload.title?.trim() ||
    (callerText.length > 60 ? `${callerText.slice(0, 57)}...` : callerText);

  const launchResult = yield* ThreadMessageIntake.launchThread({
    commandId,
    threadId,
    projectId: targetProjectId,
    title,
    modelSelection,
    runtimeMode,
    interactionMode,
    workspaceStrategy: { type: "root" },
    initialMessage: {
      messageId,
      text: labeledText,
      teamSlot: resolvedTeam ? resolvedTeam.id : null,
      attachments: [],
    },
    createdBy: "user",
    creationSource: "web",
  }).pipe(
    Effect.catch(
      (
        error,
      ): Effect.Effect<never, EnvironmentResourceNotFoundError | EnvironmentInternalError> => {
        if (
          (Predicate.hasProperty(error, "_tag") &&
            error._tag === "ThreadLaunchError" &&
            Predicate.hasProperty(error, "operation") &&
            error.operation === "resolve-project") ||
          (Predicate.hasProperty(error, "message") &&
            typeof error.message === "string" &&
            error.message.includes("Project"))
        ) {
          return failEnvironmentNotFound("project_not_found");
        }
        return failEnvironmentInternal("internal_error", error);
      },
    ),
  );

  const audit = Option.getOrNull(yield* Effect.serviceOption(BotPostAudit.BotPostAudit));
  if (audit !== null) {
    yield* appendAcceptedBotPost(audit, {
      botName: principal.name,
      threadId: launchResult.threadId,
      messageId,
      textLength: callerText.length,
    });
  }

  return {
    threadId: `${launchResult.threadId}`,
    team: resolvedTeam ? toBotThreadTeamInfo(resolvedTeam) : null,
  };
});

export const layerBotAdmin = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "botAdmin",
  Effect.fnUntraced(function* (handlers) {
    const store = yield* BotCredentialStore.BotCredentialStore;

    return handlers
      .handle(
        "mintBotCredential",
        Effect.fn("environment.botAdmin.mint")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const { record, token } = yield* store.mint(args.payload);
            return {
              id: record.id,
              name: record.name,
              scope: record.scope,
              token,
              createdAt: record.createdAt,
            };
          },
          Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
        ),
      )
      .handle(
        "revokeBotCredential",
        Effect.fn("environment.botAdmin.revoke")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revoked = yield* store.revoke(args.payload.id);
            return { revoked };
          },
          Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
        ),
      )
      .handle(
        "listBotCredentials",
        Effect.fn("environment.botAdmin.list")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const credentials = yield* store.list();
            return { credentials };
          },
          Effect.catch((error) => failEnvironmentInternal("internal_error", error)),
        ),
      );
  }),
);

export const layerBotRoutes = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "bot",
  Effect.fnUntraced(function* (handlers) {
    yield* Effect.void;
    return handlers
      .handle(
        "listTeams",
        Effect.fn("environment.bot.listTeams")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(listBotTeams());
        }),
      )
      .handle(
        "listProjects",
        Effect.fn("environment.bot.listProjects")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(listBotProjects());
        }),
      )
      .handle(
        "listThreads",
        Effect.fn("environment.bot.listThreads")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(listBotThreads());
        }),
      )
      .handle(
        "readThread",
        Effect.fn("environment.bot.readThread")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(readBotThread(args));
        }),
      )
      .handle(
        "postMessage",
        Effect.fn("environment.bot.postMessage")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(
            Effect.gen(function* () {
              const principal = yield* EnvironmentBotAuthenticatedPrincipal;
              if (principal.scope !== "post") {
                return yield* failBotPostScope;
              }
              return yield* postBotThreadMessage(args);
            }),
          );
        }),
      )
      .handle(
        "createThread",
        Effect.fn("environment.bot.createThread")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(
            Effect.gen(function* () {
              const principal = yield* EnvironmentBotAuthenticatedPrincipal;
              if (principal.scope !== "post") {
                return yield* failBotPostScope;
              }
              return yield* createBotThread(args);
            }),
          );
        }),
      )
      .handle(
        "waitForReply",
        Effect.fn("environment.bot.waitForReply")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          return yield* withBotAuth(
            Effect.gen(function* () {
              const timeoutMs = yield* parseWaitTimeoutMs(args.payload);
              return yield* waitForBotThreadReply({
                threadId: args.params.threadId,
                timeoutMs,
              }).pipe(
                Effect.catch(
                  (
                    error,
                  ): Effect.Effect<
                    never,
                    EnvironmentResourceNotFoundError | EnvironmentInternalError
                  > =>
                    isThreadNotFound(error)
                      ? failEnvironmentNotFound("thread_not_found")
                      : failEnvironmentInternal("internal_error", error),
                ),
              );
            }),
          );
        }),
      );
  }),
);
