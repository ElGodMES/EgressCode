import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EC_MCP_TOOL_NAMES } from "@egresscode/shared/ecMcpToolPresentation";
import { McpProviderSessions } from "@egresscode/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpServer } from "effect/ai";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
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
import { DocumentText } from "../provider/DocumentText.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";

import { ACP_INLINE_CAP_BYTES } from "./acpCallers.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolExposure from "./McpToolExposure.ts";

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

it.effect("has a presentation for every registered MCP tool", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const names = [...server.tools.map(({ tool }) => tool.name), "tool_search"];
    expect(names.filter((name) => !EC_MCP_TOOL_NAMES.has(name))).toEqual([]);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

const DEFERRED_NON_CORE_PREFIXES = ["pull_request_", "preview_", "ec_theme_"] as const;
const DEFERRED_NON_CORE_EXACT = new Set([
  "surface_status",
  "terminal_read",
  "list_issues",
  "read_issue",
  "list_thread_issues",
  "ci_logs",
  "ci_rerun",
  "ec_preview_list",
  "ec_preview_close",
  "component_workbench",
]);

const isDeferredNonCoreTool = (name: string) =>
  DEFERRED_NON_CORE_EXACT.has(name) ||
  DEFERRED_NON_CORE_PREFIXES.some((prefix) => name.startsWith(prefix));

it.effect("trims eager tools/list for delegated roles while keeping tool_search discovery", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const allTools = server.tools.map(({ tool }) => tool);
    expect(allTools.some((tool) => tool.name === McpToolExposure.TOOL_SEARCH)).toBe(true);

    let listChanges = 0;
    const exposure = McpToolExposure.make(
      () => allTools.map(({ name, description }) => ({ name, description: description ?? "" })),
      () =>
        Effect.sync(() => {
          listChanges += 1;
        }),
    );

    const eagerFor = (role: "inspector" | "planner" | "reviewer" | "coder" | undefined) =>
      allTools.filter(
        (tool) =>
          tool.name !== McpToolExposure.TOOL_SEARCH &&
          McpToolAccess.isToolListedForDelegatedRole(role, tool.name) &&
          McpToolAccess.isToolEagerlyListedForDelegatedRole(role, tool.name),
      );

    const deferredFor = (role: "inspector" | "planner" | "reviewer" | "coder" | undefined) =>
      allTools.filter(
        (tool) =>
          McpToolAccess.isToolListedForDelegatedRole(role, tool.name) &&
          exposure.isListed("s-initial", tool.name, role),
      );

    const previewReads = ["preview_snapshot", "preview_status", "preview_wait_for"];
    for (const role of ["inspector", "planner", "reviewer", "coder", undefined] as const) {
      const expected = role === "reviewer" ? previewReads : [];
      const eagerNames = eagerFor(role).map((tool) => tool.name);
      const deferredNames = deferredFor(role).map((tool) => tool.name);
      const isPreviewRead = (name: string) => previewReads.includes(name);
      expect(eagerNames.filter(isPreviewRead).sort(), `${role} eager preview reads`).toEqual(
        expected,
      );
      expect(deferredNames.filter(isPreviewRead).sort(), `${role} deferred preview reads`).toEqual(
        expected,
      );
      expect(
        eagerNames.filter((name) => isDeferredNonCoreTool(name) && !isPreviewRead(name)),
      ).toEqual([]);
    }

    expect(
      eagerFor("inspector")
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([...McpToolExposure.INSPECTOR_CORE_TOOLS].sort());
    expect(
      eagerFor("planner")
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([...McpToolExposure.PLANNER_CORE_TOOLS].sort());
    expect(
      eagerFor("reviewer")
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([...McpToolExposure.REVIEWER_CORE_TOOLS].sort());
    expect(
      eagerFor("coder")
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([...McpToolExposure.CODER_CORE_TOOLS].sort());
    expect(
      eagerFor(undefined)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([...McpToolExposure.ORCHESTRATOR_CORE_TOOLS].sort());

    // Measure the JSON-RPC tools/list wire payload for both eager and deferred (+tool_search) surfaces.
    const wireBytes = (tools: ReadonlyArray<unknown>) =>
      Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } }), "utf8");

    for (const role of ["inspector", "planner", "reviewer", "coder", undefined] as const) {
      const eager = eagerFor(role);
      const deferred = deferredFor(role);
      expect(
        deferred.some((tool) => tool.name === McpToolExposure.TOOL_SEARCH),
        `${String(role)} deferred tool_search presence`,
      ).toBe(role !== "inspector");
      expect(
        deferred.every((tool) => tool.outputSchema === undefined),
        `${String(role)} tools omit outputSchema`,
      ).toBe(true);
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

    expect(exposure.isListed("s-planner", "tool_search", "planner")).toBe(true);
    expect(exposure.isListed("s-planner", "pull_request_read", "planner")).toBe(false);
    expect(exposure.isListed("s-planner", "ec_diff", "planner")).toBe(false);
    expect(exposure.isListed("s-planner", "ec_verify", "planner")).toBe(false);
    expect(exposure.isListed("s-reviewer", "tool_search", "reviewer")).toBe(true);
    expect(exposure.isListed("s-reviewer", "ec_scratchpad", "reviewer")).toBe(false);
    expect(exposure.isListed("s-reviewer", "ec_thread_search", "reviewer")).toBe(false);
    expect(exposure.isListed("s-reviewer", "ec_diff", "reviewer")).toBe(true);
    expect(exposure.isListed("s-reviewer", "ec_verify_diff", "reviewer")).toBe(true);
    expect(exposure.isListed("s-reviewer", "ec_verify", "reviewer")).toBe(true);
    expect(exposure.isListed("s-reviewer", "ec_build_hint", "reviewer")).toBe(true);
    expect(exposure.isListed("s-reviewer", "pull_request_read", "reviewer")).toBe(false);
    expect(exposure.isListed("s-inspector", "tool_search", "inspector")).toBe(false);
    expect(exposure.isListed("s-inspector", "ec_diff", "inspector")).toBe(false);
    expect(exposure.isListed("s-inspector", "ec_verify", "inspector")).toBe(false);
    expect(exposure.isListed("s-coder", "tool_search", "coder")).toBe(true);
    expect(exposure.isListed("s-coder", "ec_diff", "coder")).toBe(true);
    expect(exposure.isListed("s-coder", "ec_verify", "coder")).toBe(true);
    expect(exposure.isListed("s-coder", "pull_request_read", "coder")).toBe(false);
    expect(exposure.isListed("s-coder", "preview_open", "coder")).toBe(false);
    expect(exposure.isListed("s-orchestrator", "tool_search", undefined)).toBe(true);
    expect(exposure.isListed("s-orchestrator", "delegate_task", undefined)).toBe(true);
    expect(exposure.isListed("s-orchestrator", "pull_request_read", undefined)).toBe(false);
    // Root sessions (solo or team lead) edit directly, so workspace read/search/replace stay eager.
    const rootWorkspaceTools = ["ec_ws_read", "ec_ws_replace", "ec_ws_search"];
    for (const tool of rootWorkspaceTools) {
      expect(exposure.isListed("s-orchestrator", tool, undefined), `root deferred ${tool}`).toBe(
        true,
      );
      expect(McpToolAccess.isToolEagerlyListedForDelegatedRole(undefined, tool)).toBe(true);
    }
    // Lower-frequency root tools wait for tool_search, then list in the searching session only.
    for (const tool of McpToolExposure.ORCHESTRATOR_SEARCHABLE_TOOLS) {
      expect(McpToolAccess.isToolListedForDelegatedRole(undefined, tool), tool).toBe(true);
      expect(McpToolAccess.isToolEagerlyListedForDelegatedRole(undefined, tool), tool).toBe(false);
      expect(exposure.isListed("s-root-search", tool, undefined), tool).toBe(false);
    }
    expect(exposure.isListed("s-orchestrator", "ec_ws_map", undefined)).toBe(false);
    expect(exposure.isListed("s-orchestrator", "ec_ws_recent", undefined)).toBe(false);
    for (const role of ["inspector", "planner", "reviewer"] as const) {
      expect(exposure.isListed(`s-${role}`, "ec_ws_replace", role), `${role} replace`).toBe(false);
      expect(McpToolAccess.isToolListedForDelegatedRole(role, "ec_ws_replace")).toBe(false);
      expect(McpToolAccess.isToolEagerlyListedForDelegatedRole(role, "ec_ws_replace")).toBe(false);
    }

    yield* exposure.search(
      "s-planner",
      "pull_request_read component_workbench preview_open ec_diff ec_verify",
    );
    expect(listChanges).toBe(1);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("planner", "pull_request_read") &&
        exposure.isListed("s-planner", "pull_request_read", "planner"),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("planner", "component_workbench") &&
        exposure.isListed("s-planner", "component_workbench", "planner"),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("planner", "ec_diff") &&
        exposure.isListed("s-planner", "ec_diff", "planner"),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("planner", "ec_verify") &&
        exposure.isListed("s-planner", "ec_verify", "planner"),
    ).toBe(false);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("planner", "preview_open") &&
        exposure.isListed("s-planner", "preview_open", "planner"),
    ).toBe(false);

    yield* exposure.search(
      "s-reviewer",
      "pull_request_read ci_logs preview_open component_workbench ec_scratchpad ec_thread_search",
    );
    expect(
      McpToolAccess.isToolListedForDelegatedRole("reviewer", "pull_request_read") &&
        exposure.isListed("s-reviewer", "pull_request_read", "reviewer"),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("reviewer", "ci_logs") &&
        exposure.isListed("s-reviewer", "ci_logs", "reviewer"),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("reviewer", "preview_open") &&
        exposure.isListed("s-reviewer", "preview_open", "reviewer"),
    ).toBe(false);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("reviewer", "component_workbench") &&
        exposure.isListed("s-reviewer", "component_workbench", "reviewer"),
    ).toBe(true);
    expect(exposure.isListed("s-reviewer", "ec_scratchpad", "reviewer")).toBe(false);
    expect(exposure.isListed("s-reviewer", "ec_thread_search", "reviewer")).toBe(false);

    expect(exposure.isListed("s-designer", "ec_lesson_add", "designer")).toBe(false);
    expect(exposure.isListed("s-designer", "ec_lesson_revise", "designer")).toBe(false);
    expect(exposure.isListed("s-designer", "ec_lesson_record_observation", "designer")).toBe(false);
    expect(exposure.isListed("s-designer", "ec_diff", "designer")).toBe(true);
    expect(exposure.isListed("s-designer", "ec_verify", "designer")).toBe(true);
    yield* exposure.search(
      "s-designer",
      "ec_lesson_add ec_lesson_revise ec_lesson_record_observation component_workbench",
      ["designer"],
    );
    expect(exposure.isListed("s-designer", "ec_lesson_add", "designer")).toBe(false);
    expect(exposure.isListed("s-designer", "ec_lesson_revise", "designer")).toBe(false);
    expect(exposure.isListed("s-designer", "ec_lesson_record_observation", "designer")).toBe(false);
    expect(exposure.isListed("s-designer", "component_workbench", "designer")).toBe(true);
    expect(McpToolAccess.isToolListedForDelegatedRole("reviewer", "ec_thread_search")).toBe(false);

    yield* exposure.search("s-coder", "pull_request_read preview_open component_workbench");
    expect(
      McpToolAccess.isToolListedForDelegatedRole("coder", "pull_request_read") &&
        exposure.isListed("s-coder", "pull_request_read", "coder"),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("coder", "preview_open") &&
        exposure.isListed("s-coder", "preview_open", "coder"),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole("coder", "component_workbench") &&
        exposure.isListed("s-coder", "component_workbench", "coder"),
    ).toBe(true);

    yield* exposure.search("s-orchestrator", "pull_request_read preview_open ec_ws_read");
    expect(
      McpToolAccess.isToolListedForDelegatedRole(undefined, "pull_request_read") &&
        exposure.isListed("s-orchestrator", "pull_request_read", undefined),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole(undefined, "preview_open") &&
        exposure.isListed("s-orchestrator", "preview_open", undefined),
    ).toBe(true);
    expect(
      McpToolAccess.isToolListedForDelegatedRole(undefined, "ec_ws_read") &&
        exposure.isListed("s-orchestrator", "ec_ws_read", undefined),
    ).toBe(true);

    expect(exposure.isListed("s-orchestrator", "ec_lesson_add")).toBe(false);
    yield* exposure.search("s-orchestrator", "ec_lesson_add");
    expect(exposure.isListed("s-orchestrator", "ec_lesson_add")).toBe(true);

    const rootFound = yield* exposure.search(
      "s-root-search",
      [...McpToolExposure.ORCHESTRATOR_SEARCHABLE_TOOLS].join(" "),
      [undefined],
    );
    expect(rootFound.map(({ name }) => name).sort()).toEqual(
      [...McpToolExposure.ORCHESTRATOR_SEARCHABLE_TOOLS].sort(),
    );
    for (const tool of McpToolExposure.ORCHESTRATOR_SEARCHABLE_TOOLS) {
      expect(exposure.isListed("s-root-search", tool, undefined), tool).toBe(true);
      expect(exposure.isListed("s-root-other", tool, undefined), tool).toBe(false);
    }

    for (const role of [undefined, "planner", "coder"] as const) {
      const session = `history-${role ?? "lead"}`;
      const tools = ["ec_thread_search", "ec_thread_read"];
      const matches = yield* exposure.search(session, tools.join(" "), [role]);
      for (const tool of tools) {
        expect(matches.map((match) => match.name)).toContain(tool);
        expect(McpToolAccess.isToolListedForDelegatedRole(role, tool)).toBe(true);
        expect(exposure.isListed(session, tool, role)).toBe(true);
      }
    }
    yield* exposure.search("s-inspector", "pull_request_read ec_diff ec_verify");
    expect(exposure.isListed("s-inspector", "pull_request_read", "inspector")).toBe(false);
    expect(exposure.isListed("s-inspector", "ec_diff", "inspector")).toBe(false);
    expect(exposure.isListed("s-inspector", "ec_verify", "inspector")).toBe(false);
  }).pipe(Effect.provide(layerAdvertisedToolsWithSearch)),
);

it.effect.each([
  "mcp_eccode_",
  "mcp__eccode-direct__",
  "mcp__ec_code__",
  "mcp__ec-code__",
  "eccode/",
  "mcp::eccode::",
  "eccode::",
  "mcp__eccode__",
  "eccode.",
  "eccode-direct.",
])("ranks %s tool names like their bare names", (prefix) =>
  Effect.gen(function* () {
    const exposure = McpToolExposure.make(
      () => [
        { name: "ec_build_hint", description: "Check build hints" },
        { name: "ec_ws_symbols", description: "Find workspace symbols" },
        { name: "preview_open", description: "Open browser" },
        { name: "ec_scratchpad", description: "Team notes" },
      ],
      () => Effect.void,
    );
    const bare = yield* exposure.search("bare", "ec_build_hint ec_ws_symbols browser", [undefined]);
    expect(bare.map(({ name }) => name)).toEqual([
      "ec_build_hint",
      "ec_ws_symbols",
      "preview_open",
    ]);

    const qualified = yield* exposure.search(
      "qualified",
      `Open browser, then try (${prefix}ec_build_hint), [${prefix.toUpperCase()}ec_ws_symbols].`,
      [undefined],
    );
    expect(qualified.map(({ name }) => name)).toEqual(bare.map(({ name }) => name));
    expect(exposure.isListed("qualified", "ec_ws_symbols")).toBe(true);
    expect(exposure.isListed("fresh", "ec_ws_symbols")).toBe(false);
    expect(yield* exposure.search("reviewer", `${prefix}ec_scratchpad`, ["reviewer"])).toEqual([]);
  }),
);

it.effect.each([
  "mcp__other__",
  "mcp::other::",
  "other::",
  "other.",
  "other/",
  "com.other::",
  "com.other.",
  "com.other/",
])("ignores foreign tool names with the %s prefix", (prefix) =>
  Effect.gen(function* () {
    const exposure = McpToolExposure.make(
      () => [
        { name: "ec_build_hint", description: "Check build hints" },
        { name: "preview_open", description: "Open browser" },
      ],
      () => Effect.void,
    );
    const found = yield* exposure.search("foreign", `(${prefix}ec_build_hint), browser/search.`, [
      undefined,
    ]);
    expect(found.map(({ name }) => name)).toEqual(["preview_open"]);
    expect(exposure.isListed("foreign", "ec_build_hint")).toBe(false);
  }),
);

it.effect.each(["other::", "other.", "other/", "com.other::", "com.other.", "com.other/"])(
  "ignores %s qualifiers for EC tools absent from the session catalog",
  (prefix) =>
    Effect.gen(function* () {
      const exposure = McpToolExposure.make(
        () => [
          { name: "ec_ws_read", description: "Read source before using ec_ws_replace" },
          { name: "orchestrator_capabilities", description: "Inspect other providers" },
          { name: "preview_open", description: "Open browser" },
        ],
        () => Effect.void,
      );
      const found = yield* exposure.search(
        "reviewer",
        `(${prefix}ec_ws_replace), browser/search.`,
        ["reviewer"],
      );
      expect(found.map(({ name }) => name)).toEqual(["preview_open"]);
    }),
);

it.effect("keeps punctuation-separated tool names in a multi-tool search", () =>
  Effect.gen(function* () {
    const exposure = McpToolExposure.make(
      () => [
        { name: "ec_build_hint", description: "" },
        { name: "ec_ws_symbols", description: "" },
        { name: "ec_ws_read", description: "" },
        { name: "preview_open", description: "Open browser" },
      ],
      () => Effect.void,
    );
    const found = yield* exposure.search(
      "punctuation",
      "(ec_build_hint.ec_ws_symbols/ec_ws_read), browser/search.",
    );
    expect(found.map(({ name }) => name)).toEqual([
      "ec_build_hint",
      "ec_ws_symbols",
      "ec_ws_read",
      "preview_open",
    ]);
  }),
);

it.effect("finds ordinary diff verification by typecheck, lint, or test in fresh sessions", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const allTools = server.tools.map(({ tool }) => tool);
    const exposure = McpToolExposure.make(
      () => allTools.map(({ name, description }) => ({ name, description: description ?? "" })),
      () => Effect.void,
    );

    for (const query of ["typecheck", "lint", "test"]) {
      const found = yield* exposure.search(`fresh-coder-${query}`, query, ["coder"]);
      const names = found.map(({ name }) => name);
      expect.soft(names, query).toContain("ec_verify_diff");
    }
    expect(exposure.isListed("unsearched-coder", "ec_verify_diff", "coder")).toBe(true);
  }).pipe(Effect.provide(layerAdvertisedToolsWithSearch)),
);

it.effect(
  "omits ec_scratchpad and exposes verification/build-hint core tools for reviewer with eager/deferred parity",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const allTools = server.tools.map(({ tool }) => tool);
      const registeredNames = new Set(allTools.map((tool) => tool.name));
      const exposure = McpToolExposure.make(
        () => allTools.map(({ name, description }) => ({ name, description: description ?? "" })),
        () => Effect.void,
      );

      for (const requiredCore of [
        "ec_diff",
        "ec_verify",
        "ec_verify_diff",
        "ec_build_hint",
        "ec_ws_search",
        "ec_ws_symbols",
        "ec_ws_read",
        "ec_lesson_read",
        "ec_lesson_search",
        "ec_checklist",
      ]) {
        expect(registeredNames.has(requiredCore), `${requiredCore} registered`).toBe(true);
        expect(
          McpToolExposure.REVIEWER_CORE_TOOLS.has(requiredCore),
          `${requiredCore} in REVIEWER_CORE_TOOLS`,
        ).toBe(true);
        expect(
          McpToolAccess.isToolListedForDelegatedRole("reviewer", requiredCore),
          `${requiredCore} listed for reviewer`,
        ).toBe(true);
        expect(
          McpToolAccess.isToolEagerlyListedForDelegatedRole("reviewer", requiredCore),
          `${requiredCore} eagerly listed for reviewer`,
        ).toBe(true);
        expect(
          exposure.isListed("s-reviewer-core", requiredCore, "reviewer"),
          `${requiredCore} initially listed in deferred reviewer exposure`,
        ).toBe(true);
      }

      // Independent Reviewer zero-chat-context isolation: ec_scratchpad is registered
      // globally, omitted from REVIEWER_CORE_TOOLS, and never listed in eager or deferred
      // reviewer exposure (even if searched via tool_search).
      expect(registeredNames.has("ec_scratchpad"), "ec_scratchpad registered").toBe(true);
      expect(
        McpToolExposure.REVIEWER_CORE_TOOLS.has("ec_scratchpad"),
        "ec_scratchpad omitted from REVIEWER_CORE_TOOLS",
      ).toBe(false);
      expect(
        McpToolAccess.isToolEagerlyListedForDelegatedRole("reviewer", "ec_scratchpad"),
        "ec_scratchpad omitted from eager reviewer listing",
      ).toBe(false);
      expect(
        exposure.isListed("s-reviewer-core", "ec_scratchpad", "reviewer"),
        "ec_scratchpad omitted from initial deferred reviewer listing",
      ).toBe(false);
      yield* exposure.search("s-reviewer-core", "ec_scratchpad");
      expect(
        exposure.isListed("s-reviewer-core", "ec_scratchpad", "reviewer"),
        "ec_scratchpad stays omitted from deferred reviewer listing after tool_search",
      ).toBe(false);

      // ec_thread_read is omitted from eager reviewer core tools but remains discoverable
      // via tool_search (for self-thread reads; sibling/Coder thread reads are denied at call time).
      expect(registeredNames.has("ec_thread_read"), "ec_thread_read registered").toBe(true);
      expect(McpToolExposure.REVIEWER_CORE_TOOLS.has("ec_thread_read")).toBe(false);
      expect(McpToolAccess.isToolListedForDelegatedRole("reviewer", "ec_thread_read")).toBe(true);
      expect(exposure.isListed("s-reviewer-core", "ec_thread_read", "reviewer")).toBe(false);
      yield* exposure.search("s-reviewer-core", "ec_thread_read");
      expect(exposure.isListed("s-reviewer-core", "ec_thread_read", "reviewer")).toBe(true);

      expect(exposure.isListed("s-reviewer-evidence", "ec_candidate_evidence", "reviewer")).toBe(
        false,
      );
      yield* exposure.search("s-reviewer-evidence", "ec_candidate_evidence");
      expect(exposure.isListed("s-reviewer-evidence", "ec_candidate_evidence", "reviewer")).toBe(
        true,
      );

      // Read-only delegated roles (reviewer, planner, inspector) must never be offered ec_lesson_add.
      expect(registeredNames.has("ec_lesson_add"), "ec_lesson_add registered").toBe(true);
      expect(McpToolExposure.REVIEWER_CORE_TOOLS.has("ec_lesson_add")).toBe(false);
      expect(McpToolExposure.PLANNER_CORE_TOOLS.has("ec_lesson_add")).toBe(false);
      expect(McpToolExposure.INSPECTOR_CORE_TOOLS.has("ec_lesson_add")).toBe(false);
      expect(McpToolAccess.isToolListedForDelegatedRole("reviewer", "ec_lesson_add")).toBe(false);
      expect(McpToolAccess.isToolEagerlyListedForDelegatedRole("reviewer", "ec_lesson_add")).toBe(
        false,
      );
      expect(exposure.isListed("s-reviewer-core", "ec_lesson_add", "reviewer")).toBe(false);
      yield* exposure.search("s-reviewer-core", "ec_lesson_add");
      expect(exposure.isListed("s-reviewer-core", "ec_lesson_add", "reviewer")).toBe(false);

      // Every eagerly listed tool for every delegated role must also be allowed by
      // isToolListedForDelegatedRole and initially listed in deferred exposure.
      for (const role of ["inspector", "planner", "reviewer", "coder"] as const) {
        for (const tool of allTools) {
          if (tool.name === McpToolExposure.TOOL_SEARCH) continue;
          if (McpToolAccess.isToolEagerlyListedForDelegatedRole(role, tool.name)) {
            expect(
              McpToolAccess.isToolListedForDelegatedRole(role, tool.name),
              `${role} listed parity for eager ${tool.name}`,
            ).toBe(true);
            expect(
              exposure.isListed(`s-${role}-parity`, tool.name, role),
              `${role} deferred parity for eager ${tool.name}`,
            ).toBe(
              !(role === "reviewer" && tool.name === "ec_candidate_evidence") &&
                !(role === "coder" && tool.name === "ec_build_hint"),
            );
          }
        }
      }
    }).pipe(Effect.provide(layerAdvertisedToolsWithSearch)),
);
