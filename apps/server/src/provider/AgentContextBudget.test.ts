import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ALL_BUILT_IN_AGENT_ROLES, ProviderInstanceId } from "@egresscode/contracts";
import { acpInstructionStateForTurn } from "@egresscode/provider-acp/server/adapter";
import { McpProviderSessions } from "@egresscode/provider-core/server/McpProviderSessions";
import {
  ecAcpPromptWithInstructions,
  type EcAcpInstructionState,
} from "@egresscode/provider-core/server/orchestrationInstructions";
import { buildAgentTeamLeadPrompt } from "@egresscode/shared/agentTeamSend";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { McpServer } from "effect/ai";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { ACP_INLINE_CAP_BYTES } from "../mcp/acpCallers.ts";
import {
  buildOrchestratorToolSignaturesSection,
  createDelegatedRootContextLoader,
  DELEGATED_ROOT_CONTEXT_MAX_BYTES,
  formatCompactToolSignature,
  ORCHESTRATOR_PREINJECTED_TOOL_NAMES,
} from "../mcp/delegatedRootContext.ts";
import { HOST_ENVIRONMENT_GUIDANCE, taskPrompt } from "../mcp/delegatedTaskModes.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { IssueService } from "../issue/IssueService.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { ReviewVerificationService } from "../review/ReviewVerificationService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { ComponentWorkbenchService } from "../workbench/ComponentWorkbenchService.ts";
import { WorkspaceEntries } from "../workspace/WorkspaceEntries.ts";
import { WorkspaceFileSystem } from "../workspace/WorkspaceFileSystem.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { DocumentText } from "./DocumentText.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

const leadPromptMeasurement = (mixed: boolean) => {
  const instanceId = ProviderInstanceId.make("codex");
  const orchestrator = { instanceId, model: "gpt-5.4" };
  const coder = {
    instanceId,
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const reviewer = {
    instanceId,
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const designer = { instanceId, model: "gpt-5.4" };
  const inspector = { instanceId, model: "gpt-5.4-mini" };
  const claudeId = ProviderInstanceId.make("claude");
  const roleAssignments = {
    orchestrator,
    coder,
    reviewer,
    ...(mixed
      ? {
          designer,
          inspector,
          researcher: {
            instanceId: claudeId,
            model: "claude-sonnet-4-6",
            options: [{ id: "effort", value: "medium" }],
          },
          "test-engineer": {
            instanceId,
            model: "gpt-5.4-mini",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          "performance-specialist": {
            instanceId: claudeId,
            model: "claude-opus-4-6",
            options: [{ id: "effort", value: "high" }],
          },
        }
      : {}),
  };
  const result = buildAgentTeamLeadPrompt({
    selections: Object.values(roleAssignments),
    roleAssignments,
    roles: ALL_BUILT_IN_AGENT_ROLES,
    isFollowUp: false,
    providerFor: (id) => ({
      instanceId: id,
      displayName: id === claudeId ? "Claude" : "Codex",
      enabled: true,
      isAvailable: true,
      status: "ready",
    }),
  });

  return result!.leadPrompt;
};

it.each([
  { count: 2, mixed: false, budgetKey: "defaultTeamLeadPromptBytes" },
  { count: 7, mixed: true, budgetKey: "mixedTeamLeadPromptBytes" },
] as const)(
  "keeps the $count-teammate first-turn lead prompt within 4,200 UTF-8 bytes",
  ({ count, mixed, budgetKey }) => {
    const leadPrompt = leadPromptMeasurement(mixed);
    const roster = leadPrompt.split("\n\nTeammates:\n")[1]?.split("\n\n")[0]?.split("\n");
    const bytes = utf8Bytes(leadPrompt);
    expect(roster).toHaveLength(count);
    expect(leadPrompt).not.toContain("\u2014");
    expect(bytes).toBeLessThanOrEqual(4_200);
    expect(bytes).toBe(budget[budgetKey]);
  },
);

// Registration only stores tool definitions, so the handlers' services are never called.
import { SurfaceViewService } from "../surface/SurfaceViewService.ts";
import { TerminalManager } from "../terminal/Manager.ts";

const toolHandlerServices = Layer.mergeAll(
  Layer.mock(SurfaceViewService)({}),
  Layer.mock(TerminalManager)({}),
  Layer.mock(AssetSigner)({}),
  Layer.mock(ComponentWorkbenchService)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStoreV2)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(ReviewVerificationService)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  ServerConfig.layerTest(process.cwd(), { prefix: "ec-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsProcess)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries)({}),
  Layer.mock(WorkspaceFileSystem)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { eccode: { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

const acpBaseInstructionState = (interactionMode: "default" | "plan") =>
  ({ interactionMode, hasEcMcp: true, hasDeviceTools: true, rosterResolved: false }) as const;

const acpInstructionBytes = (prompt: string, state: EcAcpInstructionState) =>
  utf8Bytes(ecAcpPromptWithInstructions({ prompt, state })) - utf8Bytes(prompt);

const BUDGET_TASK = "Fix the queue.";
const BUDGET_PREINJECTED_CONTEXT =
  '<preinjected_workspace_context root="/workspace">\n### AGENTS.md\n# Workspace\n</preinjected_workspace_context>';

const DELEGATED_TURN1_ROLES = [
  { key: "Inspector", role: "inspector", interactionMode: "default" },
  { key: "Planner", role: "planner", interactionMode: "plan" },
  { key: "Coder", role: "implementation", interactionMode: "default" },
  { key: "Reviewer", role: "review", interactionMode: "default" },
] as const;

/** A delegated child's Turn 1 as an ACP agent receives it, with and without role trimming. */
const delegatedTurn1 = ({ role, interactionMode }: (typeof DELEGATED_TURN1_ROLES)[number]) => {
  const prompt = taskPrompt(
    { role, task: BUDGET_TASK },
    { preinjectedRootContext: BUDGET_PREINJECTED_CONTEXT },
  );
  const base = acpBaseInstructionState(interactionMode);
  return {
    wrapperBytes:
      utf8Bytes(prompt) - utf8Bytes(BUDGET_TASK) - utf8Bytes(BUDGET_PREINJECTED_CONTEXT),
    instructionBytes: acpInstructionBytes(
      prompt,
      acpInstructionStateForTurn({ base, messageText: prompt }),
    ),
    untrimmedInstructionBytes: acpInstructionBytes(prompt, base),
  };
};

const acpContextMeasurements = () => {
  const measured: Record<string, number> = {
    acpPromptInstructionsBytes: acpInstructionBytes(
      BUDGET_TASK,
      acpBaseInstructionState("default"),
    ),
  };
  for (const entry of DELEGATED_TURN1_ROLES) {
    const turn1 = delegatedTurn1(entry);
    measured[`acp${entry.key}PromptInstructionsBytes`] = turn1.instructionBytes;
    measured[`delegated${entry.key}Turn1WrapperBytes`] = turn1.wrapperBytes;
  }
  return measured;
};

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);
const layerAdvertisedToolsWithSearch = Layer.mergeAll(
  McpHttpServer.layerTools,
  McpHttpServer.layerToolSearch,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

// Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
it.effect("only request_secret and send_to_user ask Claude Code to load them up front", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const alwaysLoad = mcp.tools
      .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
      .map(({ tool }) => [tool.name, tool._meta]);
    expect(alwaysLoad).toEqual([
      ["request_secret", { "anthropic/alwaysLoad": true }],
      ["send_to_user", { "anthropic/alwaysLoad": true }],
    ]);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

// CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
// needs the agent-context-increase label. Lower the values when the text shrinks.
it.effect("agent context matches the committed budget", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const measured = {
      claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
      codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
      // The model sees these fields. outputSchema and annotations are protocol metadata.
      mcpToolListJsonBytes: utf8Bytes(
        JSON.stringify(
          mcp.tools.map(({ tool }) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        ),
      ),
      ...acpContextMeasurements(),
      hostEnvironmentGuidanceBytes: utf8Bytes(HOST_ENVIRONMENT_GUIDANCE),
      defaultTeamLeadPromptBytes: utf8Bytes(leadPromptMeasurement(false)),
      mixedTeamLeadPromptBytes: utf8Bytes(leadPromptMeasurement(true)),
    };

    expect(measured.mcpToolListJsonBytes).toBeLessThanOrEqual(75_600);
    expect(
      measured,
      "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
    ).toEqual(budget);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

it("keeps every delegated role's ACP Turn 1 smaller than the untrimmed and top-level instructions", () => {
  const topLevel = acpInstructionBytes(BUDGET_TASK, acpBaseInstructionState("default"));
  for (const entry of DELEGATED_TURN1_ROLES) {
    const turn1 = delegatedTurn1(entry);
    expect(turn1.instructionBytes, `${entry.key} vs untrimmed`).toBeLessThan(
      turn1.untrimmedInstructionBytes,
    );
    expect(turn1.instructionBytes, `${entry.key} vs top-level`).toBeLessThan(topLevel);
    // Trimmed instructions plus the whole role wrapper still undercut the untrimmed instructions alone.
    expect(turn1.instructionBytes + turn1.wrapperBytes, `${entry.key} Turn 1 total`).toBeLessThan(
      turn1.untrimmedInstructionBytes,
    );
  }
});

it.effect("keeps delegated role eager and deferred tools/list surfaces within inline budgets", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const allTools = mcp.tools.map(({ tool }) => tool);
    expect(allTools.some((tool) => tool.name === McpToolExposure.TOOL_SEARCH)).toBe(true);
    const exposure = McpToolExposure.make(
      () => allTools.map(({ name, description }) => ({ name, description: description ?? "" })),
      () => Effect.void,
    );
    const wireBytes = (tools: ReadonlyArray<unknown>) =>
      utf8Bytes(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } }));

    for (const role of ["inspector", "planner", "reviewer", "coder", undefined] as const) {
      const eager = allTools.filter(
        (tool) =>
          tool.name !== McpToolExposure.TOOL_SEARCH &&
          McpToolAccess.isToolListedForDelegatedRole(role, tool.name) &&
          McpToolAccess.isToolEagerlyListedForDelegatedRole(role, tool.name),
      );
      const deferred = allTools.filter(
        (tool) =>
          McpToolAccess.isToolListedForDelegatedRole(role, tool.name) &&
          exposure.isListed("budget-session", tool.name, role),
      );
      expect(
        deferred.some((tool) => tool.name === McpToolExposure.TOOL_SEARCH),
        `${String(role)} deferred tool_search presence`,
      ).toBe(role !== "inspector");
      // Wave 2D + 6-stage closed-loop protocol expanded ec_scratchpad / ec_checklist / ec_lesson_add
      // structured schemas, which are included in delegated role core tool surfaces.
      const roleInlineCapBytes = ACP_INLINE_CAP_BYTES + 3_072;
      expect(wireBytes(eager), `eager wire bytes for ${String(role)}`).toBeLessThanOrEqual(
        roleInlineCapBytes,
      );
      expect(wireBytes(deferred), `deferred wire bytes for ${String(role)}`).toBeLessThanOrEqual(
        roleInlineCapBytes,
      );
    }
  }).pipe(Effect.provide(layerAdvertisedToolsWithSearch)),
);

it.effect(
  "keeps orchestrator Turn 1 preinjected tool signatures in sync with registered MCP tool schemas",
  () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const byName = new Map(mcp.tools.map(({ tool }) => [tool.name, tool] as const));
      const expectedLines = ORCHESTRATOR_PREINJECTED_TOOL_NAMES.map((name) => {
        const registered = byName.get(name);
        expect(registered, `missing registered MCP tool ${name}`).toBeDefined();
        const schema = registered!.inputSchema as {
          readonly properties?: Readonly<Record<string, unknown>>;
          readonly required?: ReadonlyArray<string>;
        };
        const signature = formatCompactToolSignature(name, schema);
        const required = new Set(schema.required ?? []);
        for (const propName of Object.keys(schema.properties ?? {})) {
          const token = required.has(propName) ? `${propName}:` : `${propName}?:`;
          expect(signature).toContain(token);
        }
        return `- \`${signature}\``;
      });

      const expectedSection = [
        "### eccode Tool Signatures",
        "Required params omit `?`; optional params end with `?`.",
        ...expectedLines,
      ].join("\n");

      expect(buildOrchestratorToolSignaturesSection()).toBe(expectedSection);
    }).pipe(Effect.provide(layerAdvertisedTools)),
);

it.effect("renders the Egress Code root orientation guide within the preinjected budget", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const repoRoot = path.resolve(NodeURL.fileURLToPath(new URL("../../../../", import.meta.url)));
    const selection = yield* createDelegatedRootContextLoader().loadWithSelection({
      root: repoRoot,
      task: BUDGET_TASK,
      role: "coder",
    });

    expect(selection.text).toBeDefined();
    expect(utf8Bytes(selection.text!)).toBeLessThanOrEqual(DELEGATED_ROOT_CONTEXT_MAX_BYTES);
    expect(selection.caps?.inlineMaxBytes).toBe(DELEGATED_ROOT_CONTEXT_MAX_BYTES);

    const match =
      /^Orientation:\r?\n([\s\S]*?)(?=\r?\n## |\r?\n### |<\/preinjected_workspace_context>)/m.exec(
        selection.text!,
      );
    expect(match).not.toBeNull();
    const orientationSection = match![0].trimEnd();
    expect(orientationSection.split(/\r?\n/).length).toBeLessThanOrEqual(12);
    expect(utf8Bytes(orientationSection)).toBeLessThanOrEqual(768);
    for (const expected of [
      "Root-only `AGENTS.md`",
      "vp test run <files>",
      "vp run typecheck",
      "apps/server/src/config.ts",
      "deriveServerPaths",
      "server.trace.ndjson",
      "apps/server/src/review/ReviewVerificationService.ts",
      "apps/server/src/persistence/SimMemoryRepository.ts",
      "apps/server/src/mcp/delegatedRootContext.ts",
      "runSimMemorySelection",
      "apps/server/src/mcp/toolkits/workspace/handlers.ts",
    ]) {
      expect(orientationSection).toContain(expected);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
