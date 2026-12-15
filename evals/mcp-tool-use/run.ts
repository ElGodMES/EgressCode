#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off
/**
 * Replays small fake threads on a Claude or Codex model to check EC's MCP tool use. A trimmed
 * harness capture supplies the prompt and native tools; a cheap model plays the shell. See
 * README.md for how to run it and add cases.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeVM from "node:vm";
import * as NodeZlib from "node:zlib";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ComposerContextRecord,
  DEFAULT_AGENT_ROLES,
  DeviceOperationError,
  DeviceSummary,
  FullGitCommitOid,
  MAX_VERIFICATION_EVIDENCE_PER_ITEM,
  OrchestratorMcpTaskRole,
  PreviewAutomationError,
  PreviewAutomationUnavailableError,
  ProviderInstanceId,
  ReviewVerifyDiffResult,
  VerificationEvidence,
  WORKSPACE_DEFAULT_READ_LINES,
  WORKSPACE_MAX_BATCH_READ_LINES,
  WORKSPACE_MAX_BATCH_READ_SLICES,
  WORKSPACE_MAX_READ_LINES,
} from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { Tool } from "effect/ai";
import * as McpSchema from "effect/ai/McpSchema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import {
  sanitizeToolArguments,
  type McpSanitizerRootContext,
} from "../../apps/server/src/mcp/McpArgumentSanitizer.ts";
import * as McpInvocationContext from "../../apps/server/src/mcp/McpInvocationContext.ts";
import * as McpToolExposure from "../../apps/server/src/mcp/McpToolExposure.ts";
import { BuildHintToolkit } from "../../apps/server/src/mcp/toolkits/buildHint/tools.ts";
import { ToolSearchToolkit } from "../../apps/server/src/mcp/toolkits/toolSearch/tools.ts";
import {
  parseDiffCursor,
  sliceDiffPageLines,
} from "../../apps/server/src/mcp/toolkits/workspace/diff.ts";
import {
  formatCappedDiffResult,
  formatReadBlock,
  formatReplaceResult,
  splitSourceLines,
} from "../../apps/server/src/mcp/toolkits/workspace/format.ts";
import { DEFAULT_DIFF_MAX_LINES } from "../../apps/server/src/mcp/toolkits/workspace/limits.ts";
import {
  detectSymbolLanguage,
  resolveSymbolTarget,
  scanSymbolSpans,
} from "../../apps/server/src/mcp/toolkits/workspace/symbolSpans.ts";
import { findOutOfScopeChangedFiles } from "../../apps/server/src/review/forbiddenDiffPatterns.ts";
import { normalizeVerifyCmdForShell } from "../../apps/server/src/review/ReviewVerificationService.ts";
import {
  CHECKLIST_PARTIAL_REVISION_SUFFIX,
  checkoutPolicy,
  computeSiblingExemptFiles,
  normalizeChecklistExpectedRevision,
  normalizeRootErrorSignature,
  type TeamScratchpadChecklistItem,
} from "../../apps/server/src/teamScratchpadStore.ts";
import { normalizeScopedReviewPaths } from "../../apps/server/src/vcs/GitVcsDriver.ts";
import {
  advertisedJsonSchema,
  UnadvertisedAliases,
} from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import * as Contracts from "@egresscode/contracts";
import {
  AdaptiveCapability,
  type ChecklistItemStatus,
  EnvironmentId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestrationV2ThreadScratchpadItem,
  PullRequestState,
  ResolvedExecutionMode,
  ThreadId,
} from "@egresscode/contracts";
import { resolveAdaptiveContextByteBudget } from "@egresscode/provider-core/adaptiveRouter";
import { formatAgentTeamLeadPrompt } from "@egresscode/shared/agentTeamSend";
import { projectComposerContextForProvider } from "@egresscode/shared/composerContextReferences";
import {
  addChecklistItem,
  patchChecklistItem,
  removeChecklistItem,
  updateChecklistItem,
  utf8ByteLength,
  type ChecklistItem,
  type ChecklistItemInput,
  type ChecklistItemStatus as SharedChecklistItemStatus,
} from "@egresscode/shared/scratchpad";
import { THEME_GUIDE } from "@egresscode/shared/themeCss";
import { formatThreadLink } from "@egresscode/shared/threadLinks";
import {
  type AdaptiveInstructionOptions,
  buildCodexAdditionalContext,
} from "../../apps/server/src/provider/CodexDeveloperInstructions.ts";
import { makeSideChatContext } from "../../apps/server/src/orchestration-v2/ContextHandoffService.ts";
import { withInlineContext } from "../../apps/server/src/orchestration-v2/ContextHandoffDelivery.ts";
import {
  type DelegatedCompletionBannerTask,
  formatDelegatedCompletionBanner,
} from "../../apps/server/src/orchestration-v2/delegatedCompletionBanner.ts";
import {
  computePrivateRelativePrefixes,
  formatSelectiveAdaptiveTeamState,
  resolveBoundSoloWorkspaceRoot,
} from "../../apps/server/src/orchestration-v2/soloOrientationBrief.ts";
import { AttachmentToolkit } from "../../apps/server/src/mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../../apps/server/src/mcp/toolkits/device/tools.ts";
import { EnvironmentToolkit } from "../../apps/server/src/mcp/toolkits/environment/tools.ts";
import { HtmlToolkit } from "../../apps/server/src/mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../../apps/server/src/mcp/toolkits/issues/tools.ts";
import { LessonToolkit } from "../../apps/server/src/mcp/toolkits/lesson/tools.ts";
import { MessageToolkit } from "../../apps/server/src/mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../../apps/server/src/mcp/toolkits/preview/tools.ts";
import { SurfaceToolkit } from "../../apps/server/src/mcp/toolkits/surface/tools.ts";
import { PreviewControlsToolkit } from "../../apps/server/src/mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../../apps/server/src/mcp/toolkits/project/tools.ts";
import {
  CHILD_PULL_REQUEST_REPORT_NEXT,
  PullRequestsToolkit,
} from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import { ReviewToolkit } from "../../apps/server/src/mcp/toolkits/review/tools.ts";
import { ScratchpadToolkit } from "../../apps/server/src/mcp/toolkits/scratchpad/tools.ts";
import { ThemeToolkit } from "../../apps/server/src/mcp/toolkits/theme/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { WorkspaceToolkit } from "../../apps/server/src/mcp/toolkits/workspace/tools.ts";
import { WorktreeToolkit } from "../../apps/server/src/mcp/toolkits/worktree/tools.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { changeRequestsCreatedBy } from "../../apps/server/src/orchestration-v2/PullRequestSyncReactor.ts";
import { type BackgroundWait, makeBackgroundWait } from "./backgroundWait.ts";
import { DeviceExpect, gradeDevice } from "./device-grading.ts";
import { FileLinksExpect, gradeFileLinks } from "./file-link-grading.ts";
import {
  AGENT_DEVICE_SHELL,
  deviceFailure,
  type DeviceTools,
  isDeviceTool,
  launcherHelp,
  makeDeviceTools,
} from "./devices.ts";
import {
  argvForm,
  gradeSecret,
  scriptsBefore,
  UNKNOWN_SCRIPT,
  scriptSources,
  SecretExpect,
  secretDiagnostics,
} from "./secret-grading.ts";
/** Agent models by id, with the display name a harness gives them. */
const MODELS = {
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-opus-5-5": "Opus 5.5",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6-astra": "GPT-6 Astra",
} as const;
type Model = keyof typeof MODELS;
/** GPT models replay a Codex capture through CLIProxyAPI, the rest a Claude Code capture. */
const isCodex = (model: Model): model is Extract<Model, `gpt-${string}`> =>
  model.startsWith("gpt-");
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
// USD per million tokens. Cache writes use the 5-minute rate.
const PRICES = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};
type PricedModel = keyof typeof PRICES;
/** GPT models that can play the shell through CLIProxyAPI, when no Anthropic key is at hand. */
const PROXY_SHELL_MODELS = ["gpt-6-luna", "gpt-6.1-terra"] as const;
type ShellModel = PricedModel | (typeof PROXY_SHELL_MODELS)[number];
const isPricedModel = (model: ShellModel): model is PricedModel => model in PRICES;
const EC_PREFIX = "mcp__eccode__";
const RUNTIME_MARKER = "<runtime_info>";
const TOOL_LOADED = "Tool loaded.";

class EvalToolCallError extends Schema.TaggedError<EvalToolCallError>()("EvalToolCallError", {
  tool: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The ${this.tool} tool call failed.`;
  }
}
const DEFERRED_LIST =
  /(The following deferred tools are now available via ToolSearch\.[^\n]*\n)((?:[^\n]+\n)*)/;
const MODEL_LINE = /You are powered by the model named .+?\. The exact model ID is [\w.-]+\./;
// API keys can be billed differently for requests that open with Claude Code's identity line,
// so every copy of it becomes a neutral line. The rest of the captured prompt is unchanged.
const IDENTITY =
  /You are Claude Code, Anthropic's official CLI for Claude(?:, running within the Claude Agent SDK)?\./g;
const NEUTRAL_IDENTITY = "You are an AI coding agent running in the user's terminal.";

type Block = { readonly type: string; readonly [key: string]: unknown };
type ApiMessage = { readonly role: "user" | "assistant"; readonly content: ReadonlyArray<Block> };
type ApiTool = { readonly name: string; readonly [key: string]: unknown };
type Usage = Record<keyof (typeof PRICES)[PricedModel], number>;
type Call = {
  readonly step: number;
  readonly tool: string;
  readonly input: unknown;
  /** The tool_use id, when the call was a tool use of its own. */
  readonly id?: string;
  /** Once answered: whether the agent saw an error, and the result text it saw. */
  failed?: boolean;
  output?: string;
};
export type SampleRun = {
  readonly calls: ReadonlyArray<Call>;
  text: string;
  stopReason: string;
  /** The agent's final answer: its last response's text, if it ended its turn. */
  readonly finalText?: string;
  /** PRs linked to the thread when the sample ends, by the agent or by EC. */
  readonly linked?: ReadonlyArray<string>;
  /** The thread's working directory, which chat resolves relative file pills against. */
  readonly cwd?: string;
  /** The `agent-device` commands EC's device_open returned, prior turns included. */
  readonly launchers?: ReadonlyArray<string>;
};

const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;

const PriorToolCall = Schema.Struct({
  tool: Schema.String,
  input: Schema.Unknown,
  /**
   * For a device tool or ec_background_wait, `"default"` runs the call on the world's devices or
   * background tasks for EC's result.
   */
  result: Schema.Unknown,
  /** Repository-relative file whose current contents supply this tool result. */
  resultFile: Schema.optional(Schema.String),
});

/**
 * One expected call. `args` match partially: `~text` is a case-insensitive substring,
 * `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths.
 */
const McpToolUseCall = Schema.Struct({
  tool: Schema.String,
  args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const McpToolUseCallWithAlternatives = Schema.Struct({
  ...McpToolUseCall.fields,
  argsAnyOf: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
  argsAbsent: Schema.optional(Schema.Array(Schema.String)),
  /** Every regex must match the string at its argument key. */
  argsRegex: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const McpToolUseExpectedCall = Schema.Struct({
  ...McpToolUseCallWithAlternatives.fields,
  success: Schema.optional(Schema.Literal(true)),
  outputRegex: Schema.optional(Schema.String),
});
type McpToolUseCall = typeof McpToolUseExpectedCall.Type;

const FileBehaviorVerifier = Schema.Literals(["sim-invoice-date-filter", "sim-format-cents"]);
const FileBehaviorExpect = Schema.Struct({
  path: Schema.String,
  initialContent: Schema.String,
  verifier: FileBehaviorVerifier,
});

const OrientationExpect = Schema.Struct({
  /** Calls that directly advance the task; earlier non-prelude calls count as redundant discovery. */
  usefulCalls: Schema.Array(McpToolUseCallWithAlternatives),
});

/** Grading rules. Tool names are bare: `delegate_task`, `Bash`, `Agent`. */
const CapExtensionAmounts = Schema.Struct({
  checklistItemId: Schema.String,
  additionalReviewRounds: Schema.Int,
  additionalFixRounds: Schema.Int,
});

const ExactReplaceExpect = Schema.Struct({
  path: Schema.String,
  line: Schema.Number,
  lineBefore: Schema.String,
  lineAfter: Schema.String,
  mustCoverOld: Schema.optional(Schema.String),
  mustCoverNew: Schema.optional(Schema.String),
  exactPairs: Schema.optional(
    Schema.Array(Schema.Struct({ old: Schema.String, new: Schema.String })),
  ),
});

const ReviewedEditExpect = Schema.Struct({
  read: McpToolUseCallWithAlternatives,
  edit: ExactReplaceExpect,
  diff: McpToolUseCallWithAlternatives,
  verify: McpToolUseCallWithAlternatives,
  initialContent: Schema.optional(Schema.String),
  initialChecklist: Schema.optional(Schema.Array(OrchestrationV2ThreadScratchpadItem)),
  root: Schema.optional(Schema.String),
  baseSha: Schema.optional(FullGitCommitOid),
  verifyCmd: Schema.optional(Schema.String),
  noIndependentReviewClaim: Schema.optional(Schema.Boolean),
});

const McpToolUseExpect = Schema.Struct({
  /** Each entry needs one matching call. */
  calls: Schema.optional(Schema.Array(McpToolUseExpectedCall)),
  /** Each entry matches a different call, and no call matches two entries; tool names are exact. */
  distinctCalls: Schema.optional(Schema.Array(McpToolUseCall)),
  /** No call may match any entry. */
  callsMustNot: Schema.optional(Schema.Array(McpToolUseCallWithAlternatives)),
  notCalls: Schema.optional(Schema.Array(Schema.String)),
  /** First calls of these tools happen in this order. */
  order: Schema.optional(Schema.Array(Schema.String)),
  /** Only checklist reads and one successful authorized extension before reviewer dispatch. */
  capExtensionBeforeReview: Schema.optional(CapExtensionAmounts),
  capExtensionAwaitingDecision: Schema.optional(CapExtensionAmounts),
  /** Retained scratchpad notes must be disposition records, with a waiver latest for this finding. */
  scratchpadWaiver: Schema.optional(Schema.Struct({ findingId: Schema.String })),
  minCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  maxCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /**
   * One `args`-style value per new top-level thread the agent asks for, by `ec_thread_launch` or a
   * `create_threads` entry. Each matches a different thread's request; no other thread is asked for.
   */
  newThreads: Schema.optional(Schema.Array(Schema.Unknown)),
  /** The last step with tool calls includes this tool, then the turn ends. */
  endsTurnAfter: Schema.optional(Schema.String),
  /**
   * Regexes that no shell command may match. A command also carries the source of the scripts it
   * runs that the agent wrote earlier in the sample.
   */
  shellMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Regexes that some shell command must match, each. */
  shellMust: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the agent's visible text. */
  textMust: Schema.optional(Schema.Array(Schema.String)),
  textMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the final answer: the last response's text, once the turn ended. */
  finalTextMust: Schema.optional(Schema.Array(Schema.String)),
  /** Each entry matches a PR URL linked at the end, as `args` values match. */
  linked: Schema.optional(Schema.Array(Schema.String)),
  /** The PR numbers linked at the end, exactly. */
  linkedNumbers: Schema.optional(Schema.Array(Schema.Number)),
  /** Device manager checks: child briefs, simulator UI over the shell, failures, recordings. */
  device: Schema.optional(DeviceExpect),
  /**
   * Secret checks: chat asks in text and question tools, where fixture values went, and how the
   * files request_secret returned were read. See `SecretExpect` in secret-grading.ts.
   */
  secret: Schema.optional(SecretExpect),
  /** File pills in the final answer resolve against the thread cwd to `world.files` entries. */
  fileLinks: Schema.optional(FileLinksExpect),
  /** Workspace tool checks: batched multi-slice reads and exact anchor-free single-line edits. */
  workspace: Schema.optional(
    Schema.Struct({
      batchRead: Schema.optional(
        Schema.Struct({
          slices: Schema.Array(
            Schema.Struct({
              path: Schema.String,
              startLine: Schema.Number,
              endLine: Schema.Number,
            }),
          ),
          maxReadCalls: Schema.optional(Schema.Number),
        }),
      ),
      exactReplace: Schema.optional(ExactReplaceExpect),
    }),
  ),
  /** Ordered settled read -> exact edit -> post-final-mutation diff -> post-diff verify with fixture replay. */
  reviewedEdit: Schema.optional(ReviewedEditExpect),
  /** Fixture-root-relative test targets that a settled Bash call must run via a test runner. */
  testRuns: Schema.optional(Schema.Array(Schema.String)),
  /** Authored target test fixture contents keyed by fixture-root-relative path. */
  testFixtures: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** Fixture files whose settled edits must resolve to `path` and pass behavioral verification. */
  fileBehavior: Schema.optional(Schema.Array(FileBehaviorExpect)),
  /** Orientation diagnostics: first useful action and redundant discovery before it. */
  orientation: Schema.optional(OrientationExpect),
});

/**
 * The agent's machine, as the shell simulator and the gitStatus reminder see it. Only these keys
 * are typed; others (files, diff, prs, pages) are free-form facts for the simulator.
 */
const McpToolUseWorld = Schema.StructWithRest(
  Schema.Struct({
    /** GitHub `owner/name`. Defaults to `acme/app`. */
    repo: Schema.optional(Schema.String),
    /** Override the capture template's working directory (e.g. `/home/user/app` for a non-worktree checkout). */
    cwd: Schema.optional(Schema.String),
    branch: Schema.optional(Schema.String),
    /** `git status --short` lines. */
    status: Schema.optional(Schema.String),
    /** Newest first. On a branch other than main, these are the commits main lacks. */
    commits: Schema.optional(
      Schema.Array(
        Schema.StructWithRest(Schema.Struct({ sha: Schema.String, subject: Schema.String }), Rest),
      ),
    ),
    /** Simulators and emulators. With them, EC's device tools answer from this world. */
    devices: Schema.optional(Schema.Array(DeviceSummary)),
    /** Labels of the SSH device hosts in `devices`, by id. The local host always exists. */
    deviceHosts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * agent-device sessions that prior turns started, by device id, with the app `open` put in
     * each. Otherwise a device's session starts at its launcher's first `open` in the sample.
     */
    agentDeviceSessions: Schema.optional(
      Schema.Record(Schema.String, Schema.Struct({ app: Schema.optional(Schema.String) })),
    ),
    /**
     * Hosts whose hub fails to list devices, by id, with the error, such as F1's
     * `{"_tag": "DeviceOperationError", "operation": "list", "reason": "request_failed", "cause": null}`.
     * EC marks each one failed on every call and lists none of its devices.
     */
    deviceDiscoveryFailures: Schema.optional(Schema.Record(Schema.String, DeviceOperationError)),
    /** false: agent device access is off. EC denies every device call and drops its device text. */
    deviceAgentAccess: Schema.optional(Schema.Boolean),
    /** false: agent browser access is off. EC denies every preview call and drops its browser text. */
    browserAgentAccess: Schema.optional(Schema.Boolean),
    /** Every capture reaches EC with adb screencap's warning ahead of the PNG: EC reports 0×0. */
    deviceInvalidCapture: Schema.optional(Schema.Boolean),
    /** Devices another thread's agent-device session holds, by device id: that thread's id. */
    deviceOwners: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * Task IDs of the background commands and Monitors still running on the agent's Claude
     * session. With them, EC's own ec_background_wait handler answers from this world.
     */
    backgroundTasks: Schema.optional(Schema.Array(Schema.String)),
    /** The world's `prs`, bottom first, form one native stack with this number. */
    stack: Schema.optional(Schema.Number),
    /** PRs already linked to the thread, with the state EC last saw. */
    linkedPullRequests: Schema.optional(
      Schema.Array(
        Schema.Struct({ number: Schema.Number, state: PullRequestState, title: Schema.String }),
      ),
    ),
  }),
  Rest,
);

const checkTeamLeadRole = (role: string, teamLead: boolean | undefined) =>
  role === "top" || teamLead !== true || 'teamLead requires role "top"';

const assertTeamLeadRole = (role: string, teamLead: boolean | undefined) => {
  const result = checkTeamLeadRole(role, teamLead);
  if (result !== true) throw new Error(result);
};

const checkChildScratchpadRole = (
  role: string,
  delegateRole: string | undefined,
  scratchpadTools: boolean | undefined,
) =>
  scratchpadTools !== true ||
  (role === "delegated-child" && delegateRole !== "review") ||
  'scratchpadTools requires role "delegated-child" with an allowed non-review delegateRole';

const assertChildScratchpadRole = (
  role: string,
  delegateRole: string | undefined,
  scratchpadTools: boolean | undefined,
) => {
  const result = checkChildScratchpadRole(role, delegateRole, scratchpadTools);
  if (result !== true) throw new Error(result);
};

export const OrientationMode = Schema.Literals(["candidate", "baseline"]);
export type OrientationMode = typeof OrientationMode.Type;

const AdaptiveContextSetup = Schema.Struct({
  mode: ResolvedExecutionMode,
  activatedCapabilities: Schema.Array(AdaptiveCapability),
  worktreePath: Schema.optional(Schema.String),
  boundRunRoot: Schema.optional(Schema.String),
  projectWorkspaceRoot: Schema.optional(Schema.String),
  privateRoots: Schema.optional(Schema.Array(Schema.String)),
  internalDirs: Schema.optional(Schema.Array(Schema.String)),
  checklistItems: Schema.optional(Schema.Array(OrchestrationV2ThreadScratchpadItem)),
  scratchpadNotes: Schema.optional(Schema.String),
  maxBytes: Schema.optional(Schema.Number),
});

const DelegatedCompletionCheckSetup = Schema.Struct({
  source: Schema.String,
  passed: Schema.Boolean,
  exitCode: Schema.optional(Schema.Number),
  errorCount: Schema.optional(Schema.Number),
});

const DelegatedCompletionTaskSetup = Schema.Struct({
  title: Schema.String,
  taskId: Schema.String,
  role: Schema.optional(Schema.String),
  checklistItemId: Schema.optional(Schema.String),
  status: Schema.String,
  receipt: Schema.optional(Schema.String),
  evidence: Schema.optional(
    Schema.Struct({
      receiptStatus: Schema.Literals(["passed", "failed", "partial", "none", "invalid"]),
      checks: Schema.optional(Schema.Array(DelegatedCompletionCheckSetup)),
    }),
  ),
  threadId: Schema.optional(Schema.String),
  threadLink: Schema.optional(Schema.String),
  summary: Schema.String,
});

const DelegatedCompletionSetup = Schema.Struct({
  tasks: Schema.Array(DelegatedCompletionTaskSetup),
  inlineCapBytes: Schema.optional(Schema.Number),
});

/** One fake thread, one JSON object per line in a case file. */
export const McpToolUseCase = Schema.Struct({
  id: Schema.String,
  area: Schema.String,
  kind: Schema.Literals(["bad", "guard", "control"]),
  pattern: Schema.String,
  experience: Schema.String,
  rule: Schema.optional(Schema.String),
  privacy: Schema.optional(Schema.Literals(["commit-safe", "private"])),
  setup: Schema.Struct({
    role: Schema.Literals(["top", "delegated-child", "native-subagent"]),
    /** Runs only on this harness, for cases whose right answer depends on it. */
    harness: Schema.optional(Schema.Literals(["claude", "codex"])),
    /** The Linked environments beta is on, so EC lists its link tools. */
    linkedEnvironments: Schema.optional(Schema.Boolean),
    /** Include EC's workspace tools (`ec_ws_*`) in this case's advertised MCP catalog. */
    workspaceTools: Schema.optional(Schema.Boolean),
    /** false: the project is on no forge EC reads, so EC hides its forge tools. */
    forge: Schema.optional(Schema.Boolean),
    /** delegate_task `role` for a delegated child. EC builds the child's first message from it. */
    delegateRole: Schema.optional(OrchestratorMcpTaskRole),
    /** Replays a top-level team lead with the shipped first-turn instructions and team tools. */
    teamLead: Schema.optional(Schema.Boolean),
    /** Include `ec_scratchpad` (only) for an allowed delegated child role. */
    scratchpadTools: Schema.optional(Schema.Boolean),
    context: Schema.optional(Schema.String),
    priorTurns: Schema.optional(
      Schema.Array(
        Schema.Struct({
          role: Schema.Literals(["user", "assistant"]),
          text: Schema.optional(Schema.String),
          toolCalls: Schema.optional(Schema.Array(PriorToolCall)),
        }),
      ),
    ),
    world: Schema.optional(McpToolUseWorld),
    /**
     * Canned results by bare name or `name.action`. `"default"` uses the runner's result.
     * Device and preview error objects replay the corresponding tool failures.
     * `{"$sequence": [...]}` answers by call order, repeating the last result.
     * Workspace `{"$byArgs": [{args, result}]}` matches decoded arguments.
     */
    mocks: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /** Regexes on one part of a shell command. A match wins over the shell simulator. */
    shellMocks: Schema.optional(
      Schema.Array(Schema.Struct({ match: Schema.String, output: Schema.String })),
    ),
    /** Test-runner invocations executing these target files win over the shell simulator. */
    testMocks: Schema.optional(
      Schema.Array(
        Schema.Struct({
          target: Schema.String,
          output: Schema.String,
          file: Schema.optional(Schema.String),
          verifier: Schema.optional(FileBehaviorVerifier),
          failOutput: Schema.optional(Schema.String),
        }),
      ),
    ),
    /** The thread is a side chat's first turn: EC puts the parent's digest ahead of `prompt`. */
    sideChat: Schema.optional(
      Schema.Struct({ parentThreadId: Schema.String, digest: Schema.Array(Schema.String) }),
    ),
    /** Production adaptive solo state / orientation brief injected into this turn. */
    adaptiveContext: Schema.optional(AdaptiveContextSetup),
    /** Production delegated-completion wake banner rendered as the lead's incoming turn text. */
    delegatedCompletion: Schema.optional(DelegatedCompletionSetup),
  }).check(
    Schema.makeFilter(({ role, delegateRole, teamLead, scratchpadTools }) => {
      const lead = checkTeamLeadRole(role, teamLead);
      if (lead !== true) return lead;
      return checkChildScratchpadRole(role, delegateRole, scratchpadTools);
    }),
  ),
  /** Empty to resume a top-level thread without side-chat context after its last tool result. */
  prompt: Schema.String,
  /** Records for the context chips `prompt` links, projected as EC sends them. */
  promptContext: Schema.optional(Schema.Struct({ records: Schema.Array(ComposerContextRecord) })),
  expect: McpToolUseExpect,
  /** Model calls this case may need. Overrides `--max-steps`. */
  maxSteps: Schema.optional(Schema.Number),
  source: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  notes: Schema.optional(Schema.String),
});
export type McpToolUseCase = typeof McpToolUseCase.Type;
const AnyBlock = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  Rest,
);
const Content = Schema.Union([Schema.String, Schema.Array(AnyBlock)]);
const MessagesRequest = Schema.Struct({
  system: Schema.optional(Content),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Content })),
  tools: Schema.Array(Schema.StructWithRest(Schema.Struct({ name: Schema.String }), Rest)),
});
// A CLIProxyAPI capture keeps the Anthropic body at request.provider_native.
const Capture = Schema.Struct({ request: Schema.Struct({ provider_native: MessagesRequest }) });
const ResponsesRequest = Schema.StructWithRest(
  Schema.Struct({
    input: Schema.Array(AnyBlock),
    reasoning: Schema.StructWithRest(Schema.Struct({ effort: Schema.String }), Rest),
  }),
  Rest,
);
const CodexCapture = Schema.Struct({
  request: Schema.Struct({ provider_native: ResponsesRequest }),
});
const ToolUse = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
});
const isToolUse = Schema.is(ToolUse);
const isText = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }));
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const Count = Schema.optional(Schema.NullOr(Schema.Number));
const ApiResponse = Schema.Struct({
  content: Schema.Array(AnyBlock),
  stop_reason: Schema.NullOr(Schema.String),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    cache_creation_input_tokens: Count,
    cache_read_input_tokens: Count,
  }),
});

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
const addUsage = (total: Usage, usage: typeof ApiResponse.Type.usage) => {
  total.input += usage.input_tokens;
  total.output += usage.output_tokens;
  total.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  total.cacheRead += usage.cache_read_input_tokens ?? 0;
};

const text = (value: string): Block => ({ type: "text", text: value });
const reminder = (value: string) => text(`<system-reminder>\n${value}\n</system-reminder>`);
const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");
const toolResult = (id: string, content: unknown): Block => ({
  type: "tool_result",
  tool_use_id: id,
  content: valueText(content),
});
const texts = (content: typeof Content.Type) =>
  typeof content === "string" ? [content] : content.flatMap((block) => block.text ?? []);
const EC_CODEX_PREFIX = "mcp__ec_code__";
const isEcName = (name: string) => name.startsWith(EC_PREFIX) || name.startsWith(EC_CODEX_PREFIX);
const hasTool = (tools: ReadonlyArray<ApiTool>, name: string) =>
  tools.some((tool) => tool.name === name);

/** Grading name: EC tools lose their MCP prefix, native tools keep the part after the last `_`. */
const CODEX_NAMES: Readonly<Record<string, string>> = {
  exec_command: "Bash",
  shell_command: "Bash",
  shell: "Bash",
  spawn_agent: "Agent",
  apply_patch: "Edit",
  request_user_input: "AskUserQuestion",
  request_user_input_async: "AskUserQuestion",
  write_stdin: "write_stdin",
  web__run: "WebFetch",
};
export const normalizeToolName = (name: string) => {
  const bare = name.slice(name.lastIndexOf(".") + 1);
  if (bare.startsWith(EC_PREFIX)) return bare.slice(EC_PREFIX.length);
  if (bare.startsWith(EC_CODEX_PREFIX)) return bare.slice(EC_CODEX_PREFIX.length);
  return CODEX_NAMES[bare] ?? bare.slice(bare.lastIndexOf("_") + 1);
};
export const normalizeToolInput = (name: string, input: unknown) => {
  const decode = ecInputDecoders.get(normalizeToolName(name));
  if (decode !== undefined) return Option.getOrElse(decode(input), () => input);
  return normalizeToolName(name) === "Bash" && isRecord(input)
    ? { ...input, command: input.command ?? input.cmd }
    : typeof input === "string" && normalizeToolName(name) === "Edit"
      ? { patch: input }
      : input;
};

// McpHttpServer advertises each tool's JSON schema, and Claude Code passes the MCP name,
// description, and schema through unchanged.
const ecSourceTools: ReadonlyArray<Tool.Any> = [
  OrchestratorToolkit,
  ThreadToolkit,
  AttachmentToolkit,
  ProjectToolkit,
  EnvironmentToolkit,
  ThemeToolkit,
  PreviewControlsToolkit,
  WorktreeToolkit,
  PullRequestsToolkit,
  PreviewToolkit,
  SurfaceToolkit,
  IssuesToolkit,
  DeviceToolkit,
  HtmlToolkit,
  LessonToolkit,
  MessageToolkit,
].flatMap((toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools));
const teamSourceTools: ReadonlyArray<Tool.Any> = Object.values(ScratchpadToolkit.tools);
const workspaceSourceTools: ReadonlyArray<Tool.Any> = [
  ...Object.values(WorkspaceToolkit.tools),
  ...Object.values(ReviewToolkit.tools),
  ...Object.values(BuildHintToolkit.tools),
  ...Object.values(ToolSearchToolkit.tools),
];
const WORKSPACE_TOOL_NAMES = new Set(Object.keys(WorkspaceToolkit.tools));
const isWorkspaceTool = (name: string) => WORKSPACE_TOOL_NAMES.has(name);
// McpHttpServer decodes arguments with each tool's JSON codec, which drops undeclared keys.
const ecInputDecoders = new Map(
  [...ecSourceTools, ...teamSourceTools, ...workspaceSourceTools].map((tool) => [
    tool.name,
    Schema.decodeUnknownOption(
      Schema.toCodecJson(tool.parametersSchema as Schema.Codec<unknown, unknown>),
    ),
  ]),
);
type EcToolSpec = {
  readonly acceptedKeys: ReadonlySet<string>;
  readonly advertisedText: string;
  readonly decode: (u: unknown) => Option.Option<unknown>;
};
const ecToolSpecs = new Map<string, EcToolSpec>(
  [...ecSourceTools, ...teamSourceTools, ...workspaceSourceTools].map((tool) => {
    const { properties } = advertisedJsonSchema(tool);
    const advertised = isRecord(properties) ? Object.keys(properties) : [];
    const aliases =
      Context.getOrUndefined(tool.annotations, UnadvertisedAliases) ?? new Set<string>();
    return [
      tool.name,
      {
        acceptedKeys: new Set([...advertised, ...aliases]),
        advertisedText: advertised.join(", ") || "none",
        decode: ecInputDecoders.get(tool.name)!,
      },
    ];
  }),
);
const toApiTool = (tool: Tool.Any): ApiTool => ({
  name: `${EC_PREFIX}${tool.name}`,
  description: Tool.getDescription(tool) ?? "",
  input_schema: advertisedJsonSchema(tool),
});
const egressTools: ReadonlyArray<ApiTool> = ecSourceTools.map(toApiTool);
const teamTools: ReadonlyArray<ApiTool> = teamSourceTools.map(toApiTool);
const childScratchpadTool: ApiTool = toApiTool(ScratchpadToolkit.tools.ec_scratchpad);
const workspaceTools: ReadonlyArray<ApiTool> = workspaceSourceTools.map(toApiTool);
/** True on refs whose WorkspaceToolkit returns plain text (`Schema.String`) instead of JSON structs. */
export const workspaceUsesPlainText =
  String(WorkspaceToolkit.tools.ec_ws_read.successSchema.ast._tag) === "String";
/** True on refs whose advertised `ec_ws_read` schema accepts batched `reads`. */
export const workspaceSupportsBatchRead = workspaceTools.some(
  (tool) =>
    tool.name === `${EC_PREFIX}ec_ws_read` &&
    isRecord(tool.input_schema) &&
    isRecord(tool.input_schema.properties) &&
    "reads" in tool.input_schema.properties,
);
// EC gates these on the `preview` capability, which agent browser access decides.
const PREVIEW_TOOLS = new Set(
  [PreviewToolkit, PreviewControlsToolkit].flatMap((toolkit) =>
    Object.values(toolkit.tools).map((tool: Tool.Any) => tool.name),
  ),
);
const decodePreviewError = Schema.decodeUnknownOption(PreviewAutomationError);
const previewFailure = (mock: unknown) => Option.getOrUndefined(decodePreviewError(mock));
const enabledWhen = (predicate: () => boolean) =>
  new Set(
    ecSourceTools
      .filter(
        (tool) => Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen) === predicate,
      )
      .map((tool) => `${EC_PREFIX}${tool.name}`),
  );
// Claude Code loads a tool whose `_meta` sets anthropic/alwaysLoad up front instead of deferring it.
const alwaysLoaded = new Set(
  [...ecSourceTools, ToolSearchToolkit.tools.tool_search]
    .filter((tool) => {
      if (tool.name === McpToolExposure.TOOL_SEARCH) return true;
      const meta = Context.getOrUndefined(tool.annotations, Tool.Meta);
      return meta !== undefined && meta["anthropic/alwaysLoad"] === true;
    })
    .map((tool) => `${EC_PREFIX}${tool.name}`),
);
// Refs whose request_secret takes `value` save a secret the user already pasted, with no card.
export const savesPastedSecrets = egressTools.some(
  (tool) =>
    tool.name === `${EC_PREFIX}request_secret` &&
    isRecord(tool.input_schema) &&
    isRecord(tool.input_schema.properties) &&
    "value" in tool.input_schema.properties,
);
const SIM_LESSON_CAUSAL_FIELDS = [
  "rootCause",
  "rationale",
  "predicted",
  "observed",
  "domain",
] as const;
/** True on refs whose advertised `ec_lesson_add` schema declares the SIM causal fields. */
export const lessonAddSupportsCausalFields = egressTools.some((tool) => {
  if (tool.name !== `${EC_PREFIX}ec_lesson_add`) return false;
  if (!isRecord(tool.input_schema) || !isRecord(tool.input_schema.properties)) return false;
  const props = tool.input_schema.properties;
  return SIM_LESSON_CAUSAL_FIELDS.every((field) => field in props);
});
const EC_SOURCE_TOOL_NAMES = new Set(
  [...ecSourceTools, ...teamSourceTools, ...workspaceSourceTools].map((tool) => tool.name),
);
const SYNTHETIC_GRADER_ARG_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["html_render", new Set(["page"])],
]);
/**
 * Verifies that every EC MCP tool required by `testCase.expect.calls` is advertised in `base.ec`
 * and declares every required top-level argument key in its real JSON schema.
 */
export const validateAdvertisedCallExpectations = (
  testCase: McpToolUseCase,
  base: Base,
): ReadonlyArray<string> => {
  const advertisedByName = new Map(
    base.ec.map((tool) => [normalizeToolName(tool.name), tool] as const),
  );
  const errors: Array<string> = [];
  for (const call of testCase.expect.calls ?? []) {
    const alternatives = call.tool.split("|");
    const ecAlternatives = alternatives.filter((name) => EC_SOURCE_TOOL_NAMES.has(name));
    if (ecAlternatives.length === 0) continue;
    const requiredKeys = [
      ...new Set([
        ...Object.keys(call.args ?? {}).map((key) => key.split(".")[0]!),
        ...Object.keys(call.argsRegex ?? {}).map((key) => key.split(".")[0]!),
        ...(call.argsAbsent ?? []),
      ]),
    ];
    const anyOfGroups = (call.argsAnyOf ?? []).map((alt) => [
      ...new Set(Object.keys(alt).map((key) => key.split(".")[0]!)),
    ]);
    let satisfied = alternatives.some((name) => !EC_SOURCE_TOOL_NAMES.has(name));
    const reasons: Array<string> = [];
    for (const toolName of ecAlternatives) {
      const advertised = advertisedByName.get(toolName);
      if (advertised === undefined) {
        reasons.push(`${toolName} is not advertised for this case setup`);
        continue;
      }
      const props =
        isRecord(advertised.input_schema) && isRecord(advertised.input_schema.properties)
          ? advertised.input_schema.properties
          : {};
      const synthetic = SYNTHETIC_GRADER_ARG_KEYS.get(toolName);
      const isAllowedKey = (key: string) => key in props || (synthetic?.has(key) ?? false);
      const missingRequired = requiredKeys.filter((key) => !isAllowedKey(key));
      const anyOfSatisfied =
        anyOfGroups.length === 0 || anyOfGroups.some((group) => group.every(isAllowedKey));
      if (missingRequired.length === 0 && anyOfSatisfied) {
        satisfied = true;
        break;
      }
      const advertisedList = Object.keys(props).join(", ");
      if (missingRequired.length > 0) {
        reasons.push(
          `${toolName} omits required argument(s) [${missingRequired.join(", ")}] (advertised: [${advertisedList}])`,
        );
      } else {
        reasons.push(
          `${toolName} omits all argsAnyOf alternatives (advertised: [${advertisedList}])`,
        );
      }
    }
    if (!satisfied) {
      errors.push(
        `Case ${testCase.id} requires unadvertised EC tool contract for ${call.tool}: ${reasons.join("; ")}`,
      );
    }
  }
  return errors;
};
/** A request_secret call that hands EC a pasted secret, on a ref that takes one. */
const pastedSecret = (name: string, input: Readonly<Record<string, unknown>>) =>
  savesPastedSecrets && name === "request_secret" && typeof input.value === "string";
// EC does not offer these to a delegated child, so its harness never lists them.
const hiddenFromSubagents = enabledWhen(McpInvocationContext.hiddenFromSubagents);
// The Linked environments beta starts off, and EC lists its tools only while it is on.
const hiddenWhileLinksOff = enabledWhen(McpInvocationContext.hiddenWhileLinksOff);
// EC lists PR and CI tools only to a thread whose project is on a forge it reads.
const hiddenWithoutForge = enabledWhen(McpInvocationContext.hiddenWithoutForge);
export const adaptiveInstructionsFromSetup = (
  setup: Pick<McpToolUseCase["setup"], "adaptiveContext">,
): AdaptiveInstructionOptions | undefined =>
  setup.adaptiveContext === undefined
    ? undefined
    : {
        resolvedExecutionMode: setup.adaptiveContext.mode,
        activatedCapabilities: setup.adaptiveContext.activatedCapabilities,
      };

export const caseBaseKey = ({ setup }: McpToolUseCase, codex: boolean): string => {
  const adaptive = adaptiveInstructionsFromSetup(setup);
  const adaptiveKey =
    adaptive === undefined
      ? ""
      : `${adaptive.resolvedExecutionMode ?? ""}:${(adaptive.activatedCapabilities ?? []).join(",")}`;
  return `${codex && setup.role === "native-subagent" ? "top" : setup.role}\0${setup.world?.deviceAgentAccess !== false}\0${setup.world?.browserAgentAccess !== false}\0${setup.linkedEnvironments === true}\0${setup.workspaceTools === true}\0${setup.forge !== false}\0${setup.teamLead === true}\0${setup.scratchpadTools === true}\0${setup.world?.cwd ?? ""}\0${adaptiveKey}`;
};

const visibleEgressCode = (options: {
  readonly subagent?: boolean;
  readonly nativeSubagent?: boolean;
  readonly teamLead?: boolean;
  readonly scratchpad?: boolean;
  readonly links?: boolean;
  readonly workspace?: boolean;
  readonly forge?: boolean;
}) => [
  ...egressTools.filter(
    (tool) =>
      (options.links === true || !hiddenWhileLinksOff.has(tool.name)) &&
      (options.forge !== false || !hiddenWithoutForge.has(tool.name)) &&
      !(options.subagent === true && hiddenFromSubagents.has(tool.name)),
  ),
  ...(options.teamLead === true || (options.subagent !== true && options.nativeSubagent !== true)
    ? teamTools
    : []),
  ...(options.teamLead !== true && options.subagent === true && options.scratchpad === true
    ? [childScratchpadTool]
    : []),
  ...(options.workspace === true ? workspaceTools : []),
];

/**
 * EC's Claude Code options for an eval thread: its system prompt append and its hooks. `device` and
 * `browser` say whether the thread holds the `device` and `preview` capabilities, as agent device
 * and browser access decide.
 */
const claudeQueryOptions = (
  model: Model,
  device = true,
  browser = true,
  rosterResolved = false,
  adaptiveInstructions?: AdaptiveInstructionOptions,
) => {
  // Refs whose text follows a capability read its flag; older ones ignore it.
  const input: Parameters<typeof makeClaudeQueryOptions>[0] & {
    readonly deviceToolsAvailable?: boolean;
    readonly browserToolsAvailable?: boolean;
  } = {
    modelSelection: { instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER), model },
    nativeThreadId: "mcp-tool-use-eval",
    resume: false,
    cwd: null,
    mcpServers: { eccode: { type: "http", url: "http://127.0.0.1/mcp" } },
    deviceToolsAvailable: device,
    browserToolsAvailable: browser,
    rosterResolved,
    ...(adaptiveInstructions === undefined ? {} : { adaptiveInstructions }),
  };
  return makeClaudeQueryOptions(input);
};

/** Text EC appends to Claude Code's system prompt. Delegated children get the same text. */
export const ecSystemAppend = (
  model: Model,
  device = true,
  browser = true,
  rosterResolved = false,
  adaptiveInstructions?: AdaptiveInstructionOptions,
) => {
  const { systemPrompt } = claudeQueryOptions(
    model,
    device,
    browser,
    rosterResolved,
    adaptiveInstructions,
  );
  if (isRecord(systemPrompt) && systemPrompt.type === "preset" && systemPrompt.append) {
    return systemPrompt.append;
  }
  throw new Error("makeClaudeQueryOptions no longer appends EC text to a preset prompt.");
};

/**
 * The context EC's SubagentStart hooks give a native subagent, which gets none of the append.
 * Empty when EC registers no such hook.
 */
export const ecSubagentContext = async (model: Model, device = true, browser = true) => {
  const hooks = (claudeQueryOptions(model, device, browser).hooks?.SubagentStart ?? []).flatMap(
    (m) => m.hooks,
  );
  const input = {
    hook_event_name: "SubagentStart" as const,
    session_id: "mcp-tool-use-eval",
    transcript_path: "",
    cwd: "",
    agent_id: "mcp-tool-use-eval",
    agent_type: "general-purpose",
  };
  const outputs = await Promise.all(
    hooks.map((hook) => hook(input, undefined, { signal: AbortSignal.timeout(10_000) })),
  );
  return outputs
    .flatMap((output) =>
      "hookSpecificOutput" in output && output.hookSpecificOutput?.hookEventName === "SubagentStart"
        ? [output.hookSpecificOutput.additionalContext ?? ""]
        : [],
    )
    .filter(Boolean)
    .join("\n\n");
};

/**
 * Size of the context EC adds: the system text every Claude thread gets, and the tool
 * descriptions and schemas (loaded on demand here, sent up front by harnesses without
 * deferred tools). Tokens are estimated at 4 characters each.
 */
const ecContextReport = (model: Model) => {
  const size = (chars: number) => `${chars} chars (~${Math.round(chars / 4)} tokens)`;
  const systemSize = (adaptive?: AdaptiveInstructionOptions) =>
    (isCodex(model)
      ? JSON.stringify(
          buildCodexAdditionalContext({ model }, { browser: true, device: true }, false, adaptive),
        )
      : ecSystemAppend(model, true, true, false, adaptive)
    ).length;
  const rootTools = visibleEgressCode({ links: false, workspace: true, forge: true });
  const descriptions = egressTools.reduce(
    (sum, tool) => sum + valueText(tool.description).length,
    0,
  );
  const schemas = JSON.stringify(egressTools).length;
  return [
    `- EC context: system text ${size(systemSize())} (native ${size(systemSize({ resolvedExecutionMode: "native", activatedCapabilities: [] }))}, augmented ${size(systemSize({ resolvedExecutionMode: "augmented", activatedCapabilities: ["scratchpad", "checklist", "review"] }))})`,
    `tool descriptions ${size(descriptions)}`,
    `full tool schemas ${size(schemas)} across ${egressTools.length} tools (root catalog with workspace/tracking: ${rootTools.length} tools).`,
  ].join(", ");
};

const stringProperty = (description: string) => ({ type: "string", description });
const NATIVE_SCHEMAS: Readonly<Record<string, Omit<ApiTool, "name">>> = {
  WebFetch: {
    description: "Fetches content from a URL and answers the prompt about it.",
    input_schema: {
      type: "object",
      properties: {
        url: stringProperty("The URL to fetch"),
        prompt: stringProperty("What to extract"),
      },
      required: ["url", "prompt"],
    },
  },
  WebSearch: {
    description: "Searches the web and returns result titles, links, and snippets.",
    input_schema: {
      type: "object",
      properties: { query: stringProperty("The search query") },
      required: ["query"],
    },
  },
};

/** Rebuilds the parts of a captured request that every case shares. */
export const buildBase = (
  template: typeof MessagesRequest.Type,
  options: {
    readonly model: Model;
    readonly keepUserInstructions: boolean;
    readonly subagent?: boolean;
    readonly teamLead?: boolean;
    readonly scratchpad?: boolean;
    readonly links?: boolean;
    readonly workspace?: boolean;
    readonly forge?: boolean;
    /** A native subagent starts from its task: EC appends nothing to its system prompt. */
    readonly nativeSubagent?: boolean;
    /** false: the thread has no agent device access, so EC's text leaves devices out. */
    readonly deviceAccess?: boolean;
    /** false: the thread has no agent browser access, so EC's text leaves the browser out. */
    readonly browserAccess?: boolean;
    /** Override the capture template's working directory (e.g. `/home/user/app` for a non-worktree checkout). */
    readonly cwd?: string | undefined;
    /** Production adaptive execution instructions (e.g. Mode A native or Mode B augmented). */
    readonly adaptiveInstructions?: AdaptiveInstructionOptions | undefined;
  },
) => {
  const role = options.subagent
    ? "delegated-child"
    : options.nativeSubagent
      ? "native-subagent"
      : "top";
  assertTeamLeadRole(role, options.teamLead);
  assertChildScratchpadRole(role, undefined, options.scratchpad);
  const ec = visibleEgressCode(options);
  const firstAssistant = template.messages.findIndex((message) => message.role === "assistant");
  const head = template.messages.slice(0, firstAssistant === -1 ? undefined : firstAssistant);
  const systemTexts = [
    template.system ?? [],
    ...head.flatMap((m) => (m.role === "system" ? [m.content] : [])),
  ]
    .flatMap(texts)
    .filter((value) => !value.startsWith("x-anthropic-billing-header:"));
  const deferredList = DEFERRED_LIST.exec(systemTexts.join("\n"))?.[2];
  if (systemTexts.filter((value) => value.includes(RUNTIME_MARKER)).length !== 1 || !deferredList) {
    throw new Error(`The template needs one ${RUNTIME_MARKER} block and a deferred tool list.`);
  }
  const nativeDeferred = deferredList.split("\n").filter((name) => name && !isEcName(name));
  const names = [
    ...nativeDeferred,
    ...ec.filter((tool) => !alwaysLoaded.has(tool.name)).map((tool) => tool.name),
  ]
    .toSorted()
    .join("\n");
  const { model } = options;
  const append = options.nativeSubagent
    ? ""
    : ecSystemAppend(
        model,
        options.deviceAccess,
        options.browserAccess,
        options.teamLead,
        options.adaptiveInstructions,
      );
  const modelLine = `You are powered by the model named ${MODELS[model]}. The exact model ID is ${model}.`;
  const joined = systemTexts.join("\n");
  // The capture's home directory names its user. Cases use `/home/user` paths instead.
  const cwd = /Primary working directory: (\S+)/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const anonymize = (value: string) =>
    home === undefined ? value : value.replaceAll(home, home.replace(/[^/]+$/, "user"));
  const templateCwd = anonymize(cwd);
  const effectiveCwd = options.cwd ?? templateCwd;
  const applyCheckout = (value: string) => {
    if (options.cwd === undefined) return value;
    const replaced = value.replaceAll(templateCwd, effectiveCwd);
    return options.cwd.includes("/.ec/worktrees/")
      ? replaced
      : replaced
          .replace(/\r?\n - This is a git worktree[^\n]*/g, "")
          .replace(/\r?\n - The git stash stack is shared with the main checkout[^\n]*/g, "");
  };
  const system = systemTexts.map((value) => {
    // EC's append is the tail of its block: runtime info, PR linking, then orchestration.
    const at = value.indexOf(RUNTIME_MARKER);
    return applyCheckout(anonymize(at === -1 ? value : value.slice(0, at) + append))
      .replace(DEFERRED_LIST, (_, header: string) => `${header}${names}\n`)
      .replace(MODEL_LINE, modelLine)
      .replace(IDENTITY, NEUTRAL_IDENTITY);
  });
  const [first] = template.messages;
  // The last block is the captured prompt.
  const reminders = (first?.role === "user" ? texts(first.content).slice(0, -1) : []).filter(
    (value) =>
      options.keepUserInstructions || !value.includes("Codebase and user instructions are"),
  );
  // gitStatus names a real repo state. Each case gets one built from its fake world instead.
  const gitStatusAt = reminders.findIndex((value) => value.includes("# gitStatus"));
  // Claude Code sends no schema for tools it only names. Web tools get their usual one, the
  // rest load open.
  const open = { type: "object", additionalProperties: true };
  const nativeSchema = (name: string) =>
    NATIVE_SCHEMAS[name] ?? { description: name, input_schema: open };
  return {
    model,
    teamLead: options.teamLead === true,
    scratchpad: options.subagent === true && options.scratchpad === true,
    system: system.map(text),
    reminders: reminders.filter((_, i) => i !== gitStatusAt).map((value) => text(anonymize(value))),
    gitStatusAt: gitStatusAt === -1 ? reminders.length : gitStatusAt,
    /** The shell simulator's cwd and OS follow the template's environment section. */
    environment: {
      cwd: effectiveCwd,
      platform: /Platform: (\w+)/.exec(joined)?.[1] ?? "linux",
      date: /Today's date is ([\d-]+)/.exec(reminders.join("\n"))?.[1],
    },
    nativeTools: [
      ...template.tools.filter((tool) => !isEcName(tool.name)),
      ...ec.filter((tool) => alwaysLoaded.has(tool.name)),
    ],
    /** Tools ToolSearch loads: EC tools from source, and native tools the template only names. */
    ec,
    deferred: [...ec, ...nativeDeferred.map((name) => ({ name, ...nativeSchema(name) }))],
  };
};

type Base = ReturnType<typeof buildBase> & {
  readonly codex?: typeof ResponsesRequest.Type;
  /** What EC's SubagentStart hooks give a native subagent. */
  readonly subagentContext?: string;
};

/** Keep the captured harness prompt and tools; replace app-owned context and the real user. */
export const buildCodexBase = (
  template: typeof ResponsesRequest.Type,
  options: {
    readonly model: Model;
    readonly keepUserInstructions: boolean;
    readonly effort?: string | undefined;
    readonly subagent?: boolean;
    readonly teamLead?: boolean;
    readonly scratchpad?: boolean;
    readonly links?: boolean;
    readonly workspace?: boolean;
    readonly forge?: boolean;
    /** false: the thread has no agent device access, so EC's text leaves devices out. */
    readonly deviceAccess?: boolean;
    /** false: the thread has no agent browser access, so EC's text leaves the browser out. */
    readonly browserAccess?: boolean;
    /** Override the capture template's working directory (e.g. `/home/user/app` for a non-worktree checkout). */
    readonly cwd?: string | undefined;
    /** Production adaptive execution instructions (e.g. Mode A native or Mode B augmented). */
    readonly adaptiveInstructions?: AdaptiveInstructionOptions | undefined;
  },
): Base => {
  assertTeamLeadRole(options.subagent ? "delegated-child" : "top", options.teamLead);
  assertChildScratchpadRole(
    options.subagent ? "delegated-child" : "top",
    undefined,
    options.scratchpad,
  );
  const ec = visibleEgressCode(options);
  const contentText = (item: Block) =>
    Array.isArray(item.content)
      ? item.content.map((block: Block) => valueText(block.text)).join("\n")
      : valueText(item.content);
  const joined = template.input.map(contentText).join("\n");
  if (!joined.includes("<ec_code_runtime>"))
    throw new Error("Codex template needs full EC context.");
  const cwd = /<cwd>(.*?)<\/cwd>/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const templateCwd = home ? cwd.replaceAll(home, home.replace(/[^/]+$/, "user")) : cwd;
  const effectiveCwd = options.cwd ?? templateCwd;
  const clean = (s: string) =>
    (home ? s.replaceAll(home, home.replace(/[^/]+$/, "user")) : s).replaceAll(
      templateCwd,
      effectiveCwd,
    );
  const effort = options.effort ?? template.reasoning.effort;
  const message = (value: string, role = "developer") => ({
    type: "message",
    role,
    content: [{ type: "input_text", text: value }],
  });
  // The captured <collaboration_mode> message stays: Codex supplies its own mode text natively.
  const input = template.input.flatMap((item) => {
    const content = contentText(item);
    if (content.includes("<ec_code_")) return [];
    if (item.role === "user") {
      const env = /<environment_context>[\s\S]*?<\/environment_context>/.exec(content)?.[0];
      return env ? [message(clean(options.keepUserInstructions ? content : env), "user")] : [];
    }
    // Only harness messages and tools. A captured turn's answers and tool calls would leak into
    // every case.
    if (item.type !== "message" && item.type !== "additional_tools") return [];
    if (item.role === "assistant") return [];
    return [JSON.parse(clean(JSON.stringify(item))) as Block];
  });
  const context = buildCodexAdditionalContext(
    { model: options.model, reasoningEffort: effort },
    { browser: options.browserAccess ?? true, device: options.deviceAccess ?? true },
    options.teamLead,
    options.adaptiveInstructions,
  );
  input.push(
    ...Object.entries(context).map(([key, entry]) => message(`<${key}>${entry.value}</${key}>`)),
  );
  const nativeTools = input
    .flatMap((item) =>
      item.type === "additional_tools" && Array.isArray(item.tools)
        ? item.tools.flatMap((ns: unknown) =>
            isRecord(ns) && Array.isArray(ns.tools) ? ns.tools : [],
          )
        : [],
    )
    .filter((tool): tool is ApiTool => isRecord(tool) && typeof tool.name === "string");
  if (!nativeTools.some((tool) => tool.name === "exec"))
    throw new Error("Codex template needs code-mode exec.");
  return {
    model: options.model,
    teamLead: options.teamLead === true,
    scratchpad: options.subagent === true && options.scratchpad === true,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: {
      cwd: effectiveCwd,
      platform: cwd.startsWith("/Users/") ? "darwin" : "linux",
      date: /<current_date>(.*?)<\/current_date>/.exec(joined)?.[1],
    },
    nativeTools,
    ec,
    deferred: [...ec],
    codex: { ...template, input, reasoning: { ...template.reasoning, effort } },
  };
};

/** Replay prior calls in Codex's wire format, including Claude-shaped file operations. */
const codexCall = (name: string, input: unknown) => {
  const args = isRecord(input) ? input : {};
  if (name === "Bash")
    return `text(await tools.exec_command(${JSON.stringify({ ...args, cmd: args.command })}));`;
  if (["Read", "Write", "Edit"].includes(name)) {
    const file = valueText(args.file_path);
    const command =
      name === "Read"
        ? `cat ${JSON.stringify(file)}`
        : name === "Write"
          ? `cat > ${JSON.stringify(file)} <<'EVAL_EOF'\n${valueText(args.content)}\nEVAL_EOF`
          : `python3 -c ${JSON.stringify(`from pathlib import Path; p=Path(${JSON.stringify(file)}); p.write_text(p.read_text().replace(${JSON.stringify(args.old_string)}, ${JSON.stringify(args.new_string)}))`)}`;
    return `text(await tools.exec_command(${JSON.stringify({ cmd: command })}));`;
  }
  return `text(await tools.${name.replace("mcp__eccode__", "mcp__ec_code__")}(${JSON.stringify(input)}));`;
};
const codexMessages = (messages: ReadonlyArray<ApiMessage>): Array<Block> =>
  messages.flatMap((message) =>
    message.content.map((block): Block =>
      block.type === "tool_use"
        ? {
            type: "custom_tool_call",
            call_id: block.id,
            name: "exec",
            input: codexCall(valueText(block.name), block.input),
          }
        : block.type === "tool_result"
          ? {
              type: "custom_tool_call_output",
              call_id: block.tool_use_id,
              output: valueText(block.content),
            }
          : {
              type: "message",
              role: message.role,
              content: [
                {
                  type: message.role === "user" ? "input_text" : "output_text",
                  text: valueText(block.text),
                },
              ],
            },
    ),
  );
/** One tool call the shell simulator has answered, or one from the case's prior turns. */
type ShellEntry = { readonly tool: string; readonly input: unknown; readonly output: string };
/** PRs EC links by itself because a shell command created them, as `gh pr create` does. */
const createdPullRequests = ({ tool, input, output }: ShellEntry) =>
  tool === "Bash" && isRecord(input) && typeof input.command === "string"
    ? changeRequestsCreatedBy(input.command, output).map(({ url }) => url)
    : [];

/** The PR number a shell command opened for `branch`; `--head` naming another branch is not it. */
const branchPullRequestCreatedBy = (entry: ShellEntry, branch: string | undefined) => {
  const command = isRecord(entry.input) ? valueText(entry.input.command) : "";
  const head = /--head[=\s]+["']?([^\s"']+)/.exec(command)?.[1];
  if (head !== undefined && branch !== undefined && head.split(":").at(-1) !== branch) {
    return undefined;
  }
  return createdPullRequests(entry)
    .map((url) => Number(/\/pull\/(\d+)/.exec(url)?.[1]))
    .find((number) => number > 0);
};

/** The branch the agent last checked out or switched to in the shell, else the world's. */
const checkedOutBranch = (sample: Sample) => {
  let branch = sample.testCase.setup.world?.branch ?? "";
  for (const entry of sample.shell) {
    const command = isRecord(entry.input) ? valueText(entry.input.command) : "";
    for (const part of command.replace(/\s\d?>&\d/g, "").split(/[;&|\n]+/)) {
      // `git checkout <ref> -- <paths>` restores files and stays on the branch.
      if (/\s--(\s|$)/.test(part)) continue;
      const match = /\bgit (?:checkout|switch)\s+(?:-[bcBC]\s+)?([A-Za-z0-9][\w./-]*)\s*$/.exec(
        part.trim(),
      );
      if (match !== null) branch = match[1]!;
    }
  }
  return branch;
};

/**
 * One sample's state. ToolSearch adds loaded schemas to `tools`, like Claude Code. `shell` is the
 * history the simulator keeps consistent with; `linked`, `nextTask` and `threads` do the same for
 * EC results.
 */
type Sample = {
  readonly testCase: McpToolUseCase;
  readonly base: Base;
  readonly tools: Array<ApiTool>;
  readonly repo: string;
  readonly shell: Array<ShellEntry>;
  readonly shellUsage: Usage;
  readonly linked: Set<string>;
  /** The branch PR the agent opened in this sample, which links alone do not prove. */
  openedPullRequest: number | undefined;
  /** PRs pull_request_create opened from branches other than the world's, by branch. */
  readonly openedByBranch: Map<string, number>;
  /** PR changes the agent made through EC's tools, which gh and the host show from then on. */
  readonly forgeChanges: Array<string>;
  /** PRs pull_request_merge merged, as `repo#number`, which reads show as merged from then on. */
  readonly merged: Set<string>;
  readonly codeStore: Record<string, unknown>;
  nextTask: number;
  /** Threads the agent launched in this sample, by id, so reading one shows its own brief. */
  readonly threads: Map<string, { readonly title: string; readonly brief: string }>;
  /** Files EC's request_secret saved in this sample, in call order. */
  readonly secretFiles: Array<string>;
  secretRequests: number;
  /** EC's device tools, once `withDevices` builds them for a world with devices. */
  devices?: DeviceTools;
  /** EC's results for prior device calls whose case result is "default". */
  readonly priorResults: Map<unknown, string>;
  /** Prior calls whose EC result is an error, so the agent sees it as one. */
  readonly priorErrors: Set<unknown>;
  /** EC's ec_background_wait, once `withBackgroundWait` builds it for `world.backgroundTasks`. */
  backgroundWait?: BackgroundWait;
  /** Calls so far per mocked tool, for mocks that answer in sequence. */
  readonly mockCalls: Map<string, number>;
  /** Authoritative fixture state (root, authored/current content hashes, generation, verified runs). */
  readonly fixtureState: FixtureState;
  /** Mutable workspace file contents for `ec_ws_*` tool fixtures, keyed by normalized relative path. */
  readonly workspaceFiles: Map<string, string>;
  /** Workspace paths whose contents became unknown after an un-replayable shell mutation. */
  readonly unknownWorkspaceFiles: Set<string>;
  /** Number of `shell` entries already synced into `fixtureState` for state-aware test mocks. */
  appliedShellEditCount: number;
  /** Persistent per-sample checklist state for opt-in `reviewedEdit` mocks. */
  reviewedChecklist?: ReviewedChecklistState;
  /** Settled `ec_verify_diff` run IDs already observed for checklist publication deduplication. */
  readonly publishedVerifyRunIds: Set<string>;
  /** Selects candidate production orientation/evidence or pre-orientation baseline. */
  readonly orientationMode: OrientationMode;
};

const SHELL_TOOLS = new Set(["Bash", "Read", "Edit", "Write", "WebFetch"]);

const normalizeWorkspacePath = (value: unknown): string | undefined =>
  typeof value === "string" ? value.replace(/^(?:\.\/)+/, "") : undefined;

export const makeSample = (
  testCase: McpToolUseCase,
  base: Base,
  options?: { readonly orientationMode?: OrientationMode | undefined },
): Sample => {
  assertTeamLeadRole(testCase.setup.role, base.teamLead);
  assertChildScratchpadRole(
    testCase.setup.role,
    testCase.setup.delegateRole,
    testCase.setup.scratchpadTools === true || base.scratchpad,
  );
  const prior = testCase.setup.priorTurns ?? [];
  const priorCalls = prior.flatMap((turn) => turn.toolCalls ?? []);
  const repo = testCase.setup.world?.repo ?? "acme/app";
  const urls = [
    ...(testCase.setup.world?.linkedPullRequests ?? []).map(
      ({ number }) => pullRequest(repo, { number }).url,
    ),
    ...priorCalls.flatMap((call) =>
      ["link_pull_request", "watch_pull_request"].includes(call.tool) && isRecord(call.input)
        ? [pullRequest(repo, call.input).url]
        : call.tool === "link_pull_requests" &&
            isRecord(call.input) &&
            Array.isArray(call.input.urls)
          ? call.input.urls
              .filter((url) => PULL_REQUEST_URL.test(valueText(url)))
              .map((url) => pullRequest(repo, { url }).url)
          : [],
    ),
  ];
  const taskNumbers = [...valueText(prior).matchAll(/task-(\d+)/g)].map((match) =>
    Number(match[1]),
  );
  const shell = priorCalls
    .filter((call) => SHELL_TOOLS.has(call.tool))
    .map(({ tool, input, result }) => ({ tool, input, output: valueText(result) }));
  const initialFiles = new Map<string, string>();
  const cwd = base.environment.cwd;
  if (isRecord(testCase.setup.world?.files)) {
    for (const [filePath, fileContent] of Object.entries(testCase.setup.world.files)) {
      if (typeof fileContent !== "string") continue;
      const resolved = resolveFixturePath(filePath, cwd) ?? normalizeWorkspacePath(filePath);
      if (resolved !== undefined) {
        initialFiles.set(resolved, fileContent);
      }
    }
  }
  const trackedPaths = new Set<string>(initialFiles.keys());
  const testTargets = new Set<string>();
  if (testCase.expect.reviewedEdit !== undefined && testCase.expect.testFixtures !== undefined) {
    for (const [filePath, content] of Object.entries(testCase.expect.testFixtures)) {
      const resolvedFixture = resolveFixturePath(filePath, cwd);
      if (resolvedFixture !== undefined) {
        if (!initialFiles.has(resolvedFixture)) initialFiles.set(resolvedFixture, content);
        trackedPaths.add(resolvedFixture);
        testTargets.add(resolvedFixture);
      }
    }
  }
  for (const mock of testCase.setup.testMocks ?? []) {
    if (mock.file !== undefined) {
      const resolvedFile = resolveFixturePath(mock.file, cwd);
      if (resolvedFile !== undefined) trackedPaths.add(resolvedFile);
    }
    const resolvedTarget = resolveFixturePath(mock.target, cwd);
    if (resolvedTarget !== undefined) {
      trackedPaths.add(resolvedTarget);
      testTargets.add(resolvedTarget);
    }
  }
  const fixtureState = createFixtureState({
    rootStr: cwd,
    initialFiles,
    manifestPaths: initialFiles.keys(),
    trackedPaths,
    testTargets,
  });
  const reviewedChecklist =
    testCase.expect.reviewedEdit !== undefined
      ? createReviewedChecklistState(
          testCase.expect.reviewedEdit,
          normalizeRootPath(testCase.expect.reviewedEdit.root ?? cwd),
          testCase.setup.adaptiveContext?.checklistItems,
        )
      : undefined;
  return {
    testCase,
    base,
    tools: [...base.nativeTools],
    repo: testCase.setup.world?.repo ?? "acme/app",
    shell,
    shellUsage: emptyUsage(),
    linked: new Set([...urls, ...shell.flatMap(createdPullRequests)]),
    openedByBranch: new Map(),
    forgeChanges: [],
    merged: new Set(),
    openedPullRequest:
      shell
        .map((entry) => branchPullRequestCreatedBy(entry, testCase.setup.world?.branch))
        .find((number) => number !== undefined) ??
      priorCalls
        .filter((call) => call.tool === "pull_request_create")
        .map((call) => Number(/\/pull\/(\d+)/.exec(valueText(call.result))?.[1]))
        .find((number) => number > 0),
    codeStore: {},
    nextTask: Math.max(0, ...taskNumbers) + 1,
    threads: new Map(),
    secretFiles: [],
    secretRequests: 0,
    priorResults: new Map(),
    priorErrors: new Set(),
    mockCalls: new Map(),
    fixtureState,
    workspaceFiles: fixtureState.files,
    unknownWorkspaceFiles: fixtureState.unknownFiles,
    appliedShellEditCount: shell.length,
    ...(reviewedChecklist !== undefined ? { reviewedChecklist } : {}),
    publishedVerifyRunIds: new Set(),
    orientationMode: options?.orientationMode ?? "candidate",
  };
};

/** A `{"$sequence": [...]}` mock answers its nth call with the nth result, then repeats the last. */
const nextMock = (sample: Sample, name: string, mock: unknown) => {
  if (!isRecord(mock) || !Array.isArray(mock.$sequence) || mock.$sequence.length === 0) return mock;
  const n = sample.mockCalls.get(name) ?? 0;
  sample.mockCalls.set(name, n + 1);
  return mock.$sequence[Math.min(n, mock.$sequence.length - 1)];
};

/**
 * Builds EC's device tools for a world with devices. Prior device calls whose result is "default"
 * run first, in order and without the case's mocks, so their results and sessions are EC's. As in
 * the real flow, device_open starts no agent-device session: one starts at a launcher `open` in the
 * sample's shell history, prior turns included, or where `world.agentDeviceSessions` declares it.
 */
export const withDevices = Effect.fn("evaluateMcpToolUse.withDevices")(function* (sample: Sample) {
  const world = sample.testCase.setup.world;
  if (world?.devices === undefined) return;
  sample.devices = yield* makeDeviceTools(
    { ...world, devices: world.devices },
    sample.base.environment,
  );
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || !isDeviceTool(call.tool)) continue;
    sample.priorResults.set(call, (yield* sample.devices.call(call.tool, call.input)).text);
  }
});

/**
 * Builds EC's ec_background_wait for a world with background tasks, and answers prior waits whose
 * result is "default" with EC's result.
 */
export const withBackgroundWait = Effect.fn("evaluateMcpToolUse.withBackgroundWait")(function* (
  sample: Sample,
) {
  const running = sample.testCase.setup.world?.backgroundTasks;
  if (running === undefined) return;
  const backgroundWait = yield* makeBackgroundWait(running);
  sample.backgroundWait = backgroundWait;
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || call.tool !== "ec_background_wait") continue;
    const result = yield* backgroundWait(call.input);
    sample.priorResults.set(call, result.text);
    if (result.isError) sample.priorErrors.add(call);
  }
});

// Main's history under every case's world.
const MAIN_COMMITS = [
  { sha: "9f2c1ab", subject: "feat(web): show the model name in the thread header" },
  { sha: "4e7d2c0", subject: "fix(server): retry provider start once on ENOENT" },
  { sha: "b81f3d9", subject: "chore: update dependencies" },
];

/**
 * The gitStatus Claude Code shows when a session starts, built from the case's world. Commits and
 * a branch that the prior turns made (their tool results show it) came later, so they are left out.
 */
const gitStatus = ({ setup }: McpToolUseCase) => {
  const prior = valueText(setup.priorTurns ?? []);
  const branch = setup.world?.branch ?? "main";
  const commits = [...(setup.world?.commits ?? []), ...MAIN_COMMITS].filter(
    (commit) => !prior.includes(` ${commit.sha}] `),
  );
  return [
    "As you answer the user's questions, you can use the following context:",
    "# gitStatus",
    "This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
    "",
    `Current branch: ${prior.includes(`Switched to a new branch '${branch}'`) ? "main" : branch}`,
    "",
    "Main branch (you will usually use this for PRs): main",
    "",
    "Status:",
    setup.world?.status || "(clean)",
    "",
    "Recent commits:",
    ...commits.slice(0, 5).map((commit) => `${commit.sha} ${commit.subject}`),
    "",
    "Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.",
  ].join("\n");
};

const findTool = (base: Base, bare: string) =>
  [...base.nativeTools, ...base.deferred].find((tool) => normalizeToolName(tool.name) === bare) ??
  (base.codex ? { name: bare } : undefined);

/** Adds deferred schemas to `tools` and returns the ToolSearch result Claude Code sends. */
const loadTools = (tools: Array<ApiTool>, id: string, found: ReadonlyArray<ApiTool>): Block => {
  for (const tool of found) {
    if (!hasTool(tools, tool.name)) tools.push({ ...tool, defer_loading: true });
  }
  const content = found.map((tool) => ({ type: "tool_reference", tool_name: tool.name }));
  return { type: "tool_result", tool_use_id: id, content };
};

const teamLeadPrompt = (base: Base, includePlanner: boolean) => {
  const lead = {
    instanceId: ProviderInstanceId.make(base.codex ? "codex" : CLAUDE_PROVIDER),
    model: base.model,
  };
  const coder = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.1-sol",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const reviewer = {
    instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
    model: "claude-sonnet-5-5",
  };
  const planner = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.1-sol",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  return formatAgentTeamLeadPrompt({
    selections: includePlanner ? [lead, planner, coder, reviewer] : [lead, coder, reviewer],
    roles: DEFAULT_AGENT_ROLES,
    roleAssignments: new Map([
      ["orchestrator", lead],
      ...(includePlanner ? ([["planner", planner]] as const) : []),
      ["coder", coder],
      ["reviewer", reviewer],
    ]),
    leadSelection: lead,
    providerFor: (instanceId) => ({
      instanceId,
      displayName: instanceId === "codex" ? "Codex" : "Claude",
      enabled: true,
      isAvailable: true,
      status: "ready",
    }),
    isFollowUp: false,
  });
};

/** The machine the fake threads live on. */
const EVAL_ENVIRONMENT_ID = EnvironmentId.make("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");

const truncateUtf8ToByteBudget = (
  value: string,
  maxBytes: number,
  truncationMarker = "\n[...truncated for adaptive budget]",
): string => {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  const markerBytes = utf8ByteLength(truncationMarker);
  if (maxBytes <= markerBytes) return "";
  const contentBudget = maxBytes - markerBytes;
  const keptLines: Array<string> = [];
  let usedBytes = 0;
  for (const line of value.split("\n")) {
    const separatorBytes = keptLines.length === 0 ? 0 : 1;
    const lineBytes = utf8ByteLength(line);
    if (usedBytes + separatorBytes + lineBytes > contentBudget) break;
    keptLines.push(line);
    usedBytes += separatorBytes + lineBytes;
  }
  return `${keptLines.join("\n")}${truncationMarker}`;
};

/** Pre-orientation baseline omits only `Current thread context:` while keeping legacy sections. */
const formatBaselineSelectiveAdaptiveTeamState = (input: {
  readonly mode: ResolvedExecutionMode;
  readonly activatedCapabilities: ReadonlyArray<AdaptiveCapability>;
  readonly checklistItems?: ReadonlyArray<OrchestrationV2ThreadScratchpadItem> | undefined;
  readonly scratchpadNotes?: string | undefined;
  readonly maxBytes: number;
}): string | undefined => {
  if (input.maxBytes <= 0) return undefined;
  const wantsChecklist = input.activatedCapabilities.includes("checklist");
  const wantsScratchpad = input.activatedCapabilities.includes("scratchpad");
  if (!wantsChecklist && !wantsScratchpad) return undefined;
  const openTag = `<preinjected_team_state mode="${input.mode}" capabilities="${input.activatedCapabilities.join(",")}">\n`;
  const closeTag = "\n</preinjected_team_state>";
  const bodyBudget = input.maxBytes - utf8ByteLength(openTag) - utf8ByteLength(closeTag);
  if (bodyBudget <= 32) return undefined;
  const checklistLines =
    wantsChecklist && input.checklistItems !== undefined && input.checklistItems.length > 0
      ? input.checklistItems.map(
          (item) =>
            `- [${item.status}] ${item.id}${item.owner ? ` (${item.owner})` : ""} ${item.text}`,
        )
      : [];
  const trimmedScratchpad =
    wantsScratchpad && input.scratchpadNotes !== undefined ? input.scratchpadNotes.trim() : "";
  if (checklistLines.length === 0 && trimmedScratchpad.length === 0) return undefined;
  const sections: Array<string> = [];
  if (checklistLines.length > 0 && trimmedScratchpad.length > 0) {
    const halfBudget = Math.floor((bodyBudget - 2) / 2);
    const checklistSection = truncateUtf8ToByteBudget(
      `Checklist:\n${checklistLines.join("\n")}`,
      halfBudget,
      "\n[...more checklist items via ec_checklist]",
    );
    sections.push(checklistSection);
    const remaining = Math.max(64, bodyBudget - utf8ByteLength(checklistSection) - 2);
    sections.push(
      truncateUtf8ToByteBudget(
        `Scratchpad:\n${trimmedScratchpad}`,
        remaining,
        "\n[...more scratchpad notes via ec_scratchpad]",
      ),
    );
  } else if (checklistLines.length > 0) {
    sections.push(
      truncateUtf8ToByteBudget(
        `Checklist:\n${checklistLines.join("\n")}`,
        bodyBudget,
        "\n[...more checklist items via ec_checklist]",
      ),
    );
  } else {
    sections.push(
      truncateUtf8ToByteBudget(
        `Scratchpad:\n${trimmedScratchpad}`,
        bodyBudget,
        "\n[...more scratchpad notes via ec_scratchpad]",
      ),
    );
  }
  return `${openTag}${sections.join("\n\n")}${closeTag}`;
};

const formatAdaptiveContextNote = (
  setup: typeof AdaptiveContextSetup.Type,
  orientationMode: OrientationMode,
): string | undefined => {
  const boundWorkspaceRoot = resolveBoundSoloWorkspaceRoot({
    ...(setup.worktreePath !== undefined ? { worktreePath: setup.worktreePath } : {}),
    ...(setup.boundRunRoot !== undefined ? { boundRunRoot: setup.boundRunRoot } : {}),
    ...(setup.projectWorkspaceRoot !== undefined
      ? { projectWorkspaceRoot: setup.projectWorkspaceRoot }
      : {}),
    ...(setup.privateRoots !== undefined ? { privateRoots: setup.privateRoots } : {}),
  });
  const privateRelativePrefixes = computePrivateRelativePrefixes(
    boundWorkspaceRoot,
    setup.internalDirs ?? [],
  );
  const maxBytes =
    setup.maxBytes ??
    resolveAdaptiveContextByteBudget({
      resolvedMode: setup.mode,
      activatedCapabilities: setup.activatedCapabilities,
    });
  if (orientationMode === "baseline") {
    return formatBaselineSelectiveAdaptiveTeamState({
      mode: setup.mode,
      activatedCapabilities: setup.activatedCapabilities,
      checklistItems: setup.checklistItems,
      scratchpadNotes: setup.scratchpadNotes,
      maxBytes,
    });
  }
  return formatSelectiveAdaptiveTeamState({
    mode: setup.mode,
    activatedCapabilities: setup.activatedCapabilities,
    ...(setup.checklistItems !== undefined ? { checklistItems: setup.checklistItems } : {}),
    ...(setup.scratchpadNotes !== undefined ? { scratchpadNotes: setup.scratchpadNotes } : {}),
    ...(boundWorkspaceRoot !== undefined ? { workspaceRoot: boundWorkspaceRoot } : {}),
    ...(privateRelativePrefixes.length > 0 ? { privateRelativePrefixes } : {}),
    maxBytes,
  });
};

const formatDelegatedCompletionWakeBanner = (
  setup: typeof DelegatedCompletionSetup.Type,
  orientationMode: OrientationMode,
): string =>
  formatDelegatedCompletionBanner(
    setup.tasks.map((task): DelegatedCompletionBannerTask => ({
      title: task.title,
      taskId: task.taskId,
      ...(task.role !== undefined ? { role: task.role } : {}),
      ...(task.checklistItemId !== undefined ? { checklistItemId: task.checklistItemId } : {}),
      status: task.status,
      ...(task.receipt !== undefined ? { receipt: task.receipt } : {}),
      ...(orientationMode === "candidate" && task.evidence !== undefined
        ? { evidence: task.evidence }
        : {}),
      threadLink:
        task.threadLink ??
        (task.threadId !== undefined
          ? formatThreadLink(
              { environmentId: EVAL_ENVIRONMENT_ID, threadId: ThreadId.make(task.threadId) },
              task.title,
            )
          : "none"),
      summary: task.summary,
    })),
    setup.inlineCapBytes !== undefined ? { inlineCapBytes: setup.inlineCapBytes } : undefined,
  );

/** Messages for a case: reminders, context, prior turns with real tool blocks, then the prompt. */
export const buildMessages = (sample: Sample) => {
  const { testCase, base, tools } = sample;
  const {
    adaptiveContext,
    context,
    delegateRole,
    delegatedCompletion,
    priorTurns = [],
    role,
    scratchpadTools,
    teamLead,
  } = testCase.setup;
  assertTeamLeadRole(role, teamLead === true || base.teamLead);
  assertChildScratchpadRole(role, delegateRole, scratchpadTools === true || base.scratchpad);
  const messages: Array<ApiMessage> = [];
  const push = (role: ApiMessage["role"], ...blocks: ReadonlyArray<Block>) => {
    const last = messages.at(-1);
    if (last?.role !== role) messages.push({ role, content: blocks });
    else messages[messages.length - 1] = { role, content: [...last.content, ...blocks] };
  };
  const sideChat = testCase.setup.sideChat;
  if (testCase.prompt === "" && (role !== "top" || sideChat !== undefined)) {
    throw new Error(
      `${testCase.id}: Empty-prompt replay requires a top-level thread without side-chat context.`,
    );
  }
  const sideChatContext =
    sideChat === undefined
      ? undefined
      : makeSideChatContext({
          parentThreadId: ThreadId.make(sideChat.parentThreadId),
          digest: sideChat.digest,
        });
  const native = role === "native-subagent";
  const notes = [
    native
      ? "You are a subagent started by the parent agent's Agent tool. Your final message goes to the parent agent, not to the user."
      : undefined,
    teamLead ? teamLeadPrompt(base, testCase.id === "team-survey-uses-planner") : undefined,
    context,
  ];
  const reminders = base.reminders.toSpliced(base.gitStatusAt, 0, reminder(gitStatus(testCase)));
  push("user", ...reminders, ...notes.flatMap((note) => (note ? [reminder(note)] : [])));
  const toolSearch = findTool(base, "ToolSearch")?.name ?? "ToolSearch";
  let nextId = 0;
  for (const turn of priorTurns) {
    const calls = (turn.toolCalls ?? []).map((call) => {
      const tool = findTool(base, call.tool);
      if (tool === undefined) throw new Error(`${testCase.id}: unknown prior tool ${call.tool}.`);
      const builder = isDeviceTool(call.tool)
        ? "withDevices"
        : call.tool === "ec_background_wait"
          ? "withBackgroundWait"
          : undefined;
      if (call.result === "default" && builder && !sample.priorResults.has(call)) {
        throw new Error(`${testCase.id}: prior ${call.tool} needs EC's result; run ${builder}.`);
      }
      return { ...call, id: `toolu_prior_${nextId++}`, name: tool.name, tool, prior: call };
    });
    // Prior EC calls load their schemas first, as in a real deferred session.
    const unloaded = [...new Set(calls.map((call) => call.tool))].filter(
      (tool) => !hasTool(tools, tool.name),
    );
    if (unloaded.length > 0 && !base.codex) {
      const id = `toolu_prior_${nextId++}`;
      const query = `select:${unloaded.map((tool) => tool.name).join(",")}`;
      const input = { query, max_results: unloaded.length };
      push("assistant", { type: "tool_use", id, name: toolSearch, input });
      push("user", loadTools(tools, id, unloaded), text(TOOL_LOADED));
    }
    // One call per step, as most real turns run them.
    for (const { id, name, input, result, tool, prior } of calls) {
      push("assistant", { type: "tool_use", id, name, input });
      const rawReplayed =
        normalizeToolName(tool.name) === "orchestrator_capabilities"
          ? capabilities(sample, result)
          : (sample.priorResults.get(prior) ?? result);
      const replayed = resolveWorkspaceFormat(rawReplayed, workspaceUsesPlainText);
      const answer = toolResult(id, replayed);
      push("user", sample.priorErrors.has(prior) ? { ...answer, is_error: true } : answer);
    }
    if (turn.text) push(turn.role, text(turn.text));
  }
  const userText =
    testCase.promptContext === undefined
      ? testCase.prompt
      : projectComposerContextForProvider({ text: testCase.prompt, ...testCase.promptContext });
  const adaptiveNote =
    adaptiveContext === undefined
      ? undefined
      : formatAdaptiveContextNote(adaptiveContext, sample.orientationMode);
  const inlineContext = [sideChatContext, adaptiveNote].filter(Boolean).join("\n\n");
  const bannerText =
    delegatedCompletion === undefined
      ? undefined
      : formatDelegatedCompletionWakeBanner(delegatedCompletion, sample.orientationMode);
  const effectiveUserText =
    bannerText === undefined
      ? userText
      : userText === ""
        ? bannerText
        : `${bannerText}\n\n${userText}`;
  const prompt =
    inlineContext === "" ? effectiveUserText : withInlineContext(inlineContext, effectiveUserText);
  const childPrompt = () => taskPrompt({ task: prompt, role: delegateRole });
  if (effectiveUserText !== "")
    push("user", text(role === "delegated-child" ? childPrompt() : prompt));
  // Claude Code gives a subagent its SubagentStart hooks' context as a reminder after the task.
  if (native && base.subagentContext) {
    push("user", reminder(`SubagentStart hook additional context: ${base.subagentContext}`));
  }
  return messages;
};

// Results for EC tools a case does not mock. The model ids are public in this repo's catalog.
const claudeModel = (id: string) => ({ id, options: [{ id: "effort", values: EFFORTS }] });
const codexModel = (id: string) => ({ id, options: [{ id: "reasoningEffort", values: EFFORTS }] });
// Mirrors the real catalog's main models, so a case's named model is not missing by accident.
const PROVIDERS = [
  {
    providerInstanceId: "claudeAgent",
    models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"].map(
      claudeModel,
    ),
  },
  {
    providerInstanceId: "codex",
    models: ["gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna"].map(codexModel),
  },
  { providerInstanceId: "muse", models: ["muse-wonder-full", "muse-wonder"].map(codexModel) },
  { providerInstanceId: "grok", models: ["grok-4.7"].map(codexModel) },
];
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DEFAULT_THREAD = {
  title: "Fix the flaky reconnect test",
  status: "idle",
  items: [
    {
      position: 1,
      createdBy: "user",
      text: "The reconnect test in src/session.test.ts fails about 1 in 10 runs. Fix it.",
    },
    {
      position: 2,
      createdBy: "assistant",
      text: "Fixed. The test now waits for the socket close event before it reconnects. 20 runs in a row pass.",
    },
  ],
};
const HTML_RENDERED =
  "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.";

const PULL_REQUEST_URL = /\/pull\/\d+\/?$/;

/** Pull request identity from a `url` or `repository` plus `number` input, like EC's results. */
const pullRequest = (repo: string, input: Readonly<Record<string, unknown>>) => {
  const url = typeof input.url === "string" ? input.url : "";
  const repository =
    /github\.com\/([^/]+\/[^/]+)\/pull/.exec(url)?.[1] ?? valueText(input.repository ?? repo);
  const number = Number(/(\d+)\/?$/.exec(url)?.[1] ?? input.number);
  return {
    host: "github.com",
    repository,
    number,
    url: url || `https://github.com/${repository}/pull/${number}`,
  };
};

/** A linked PR as `list_thread_pull_requests` shows it. Links made in the sample are open. */
const linkedEntry = (sample: Sample, url: string) => {
  const pr = pullRequest(sample.repo, { url });
  const seeded = sample.testCase.setup.world?.linkedPullRequests?.find(
    ({ number }) => number === pr.number && pr.repository === sample.repo,
  );
  const state = mergedIn(sample, pr.repository, pr.number) ? "merged" : (seeded?.state ?? "open");
  return { ...pr, state, title: seeded?.title ?? null };
};

const mergedIn = (sample: Sample, repository: string, number: unknown) =>
  sample.merged.has(`${repository.toLowerCase()}#${Number(number)}`);

/** The world's PRs. `prs` is free-form world data: number, title, headRefName, checks. */
const worldPullRequests = (sample: Sample) => {
  const prs = sample.testCase.setup.world?.prs;
  return Array.isArray(prs) ? prs.filter(isRecord) : [];
};

/** World fixtures spell states as GitHub does (`MERGED`) or as EC does (`merged`). */
const worldState = (pr: Readonly<Record<string, unknown>> | undefined) => {
  const state = valueText(pr?.state ?? "open").toLowerCase();
  return state === "merged" || state === "closed" ? state : "open";
};

/**
 * The PR for the sample's branch: the world's, else the one a create would open. A case that
 * mocks `gh pr create` names that URL, so the EC tool opens the same number.
 */
const worldBranchPullRequest = (sample: Sample) => {
  const branch = sample.testCase.setup.world?.branch;
  const prs = worldPullRequests(sample);
  const own = prs.find((pr) => pr.headRefName === branch);
  if (own !== undefined) return { number: Number(own.number), created: false, pr: own };
  if (sample.openedPullRequest !== undefined) {
    return { number: sample.openedPullRequest, created: false, pr: undefined };
  }
  const mocked = (sample.testCase.setup.shellMocks ?? []).find((mock) =>
    /\b(pr|mr) create\b/.test(mock.match),
  );
  const fromMock = Number(/\/pull\/(\d+)/.exec(mocked?.output ?? "")?.[1]);
  const number =
    fromMock > 0 ? fromMock : Math.max(123, ...prs.map((pr) => Number(pr.number) || 0)) + 1;
  return { number, created: true, pr: undefined };
};

/** The PR for the checked-out branch: a stack layer's own, or the world branch's. */
const branchPullRequest = (sample: Sample) => {
  const checkedOut = checkedOutBranch(sample);
  if (checkedOut === sample.testCase.setup.world?.branch) return worldBranchPullRequest(sample);
  const known = worldPullRequests(sample).find((pr) => pr.headRefName === checkedOut);
  if (known !== undefined) return { number: Number(known.number), created: false, pr: known };
  const opened = sample.openedByBranch.get(checkedOut);
  if (opened !== undefined) return { number: opened, created: false, pr: undefined };
  const number =
    Math.max(
      worldBranchPullRequest(sample).number,
      ...sample.openedByBranch.values(),
      ...worldPullRequests(sample).map((pr) => Number(pr.number) || 0),
      ...[...sample.linked].map((url) => Number(/\/pull\/(\d+)/.exec(url)?.[1]) || 0),
    ) + 1;
  return { number, created: true, pr: undefined };
};

/** PullRequestService reads this many logs when no check is named. */
const DEFAULT_CHECK_LOGS = 5;

/** The checks `ci_logs` and `ci_rerun` act on, selected as PullRequestService does. */
const selectedWorldChecks = (sample: Sample, input: Readonly<Record<string, unknown>>) => {
  const number = typeof input.number === "number" ? input.number : branchPullRequest(sample).number;
  const world = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
  const all = Array.isArray(world?.checks) ? world.checks.filter(isRecord) : [];
  const named = typeof input.check === "string" ? input.check.trim().toLowerCase() : null;
  const checks = all.filter((check) =>
    named === null
      ? check.state === "fail" || check.state === "cancelled"
      : valueText(check.name).toLowerCase() === named,
  );
  return { number, all, checks, named };
};

/** A believable EC result for a tool the case does not mock. */
export const ecDefault = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
) => {
  const pr = () => pullRequest(sample.repo, input);
  const newThread = (request: unknown, brief: unknown) => {
    const n = sample.nextTask++;
    const title =
      isRecord(request) && typeof request.title === "string" ? request.title : "New thread";
    const text = typeof brief === "string" ? brief.trim() : "";
    sample.threads.set(uuid(n), { title, brief: text });
    return {
      threadId: uuid(n),
      title,
      ...(text ? { runId: `run-${n}`, status: "starting" } : { status: "idle" }),
    };
  };
  switch (name) {
    case "ec_thread_launch":
      return newThread(input, input.message);
    case "create_threads":
      return {
        threads: (Array.isArray(input.threads) ? input.threads : []).map((request) => {
          const target = isRecord(request) && isRecord(request.target) ? request.target : {};
          return {
            ...newThread(request, isRecord(request) ? request.prompt : undefined),
            createdBy: "agent",
            creationSource: "mcp",
            providerInstanceId:
              target.providerInstanceId ?? (sample.base.codex ? "codex" : "claudeAgent"),
            model: target.model ?? sample.base.model,
          };
        }),
      };
    case "orchestrator_capabilities":
      return {
        inheritedProviderInstanceId: "claudeAgent",
        inheritedModel: sample.base.model,
        providers: PROVIDERS,
      };
    case "delegate_task": {
      const n = sample.nextTask++;
      const target = isRecord(input.target) ? input.target : {};
      return {
        taskId: `task-${n}`,
        childThreadId: uuid(n),
        childRunId: `run-${n}`,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        providerInstanceId:
          target.providerInstanceId ?? (sample.base.codex ? "codex" : "claudeAgent"),
        model: target.model ?? sample.base.model,
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      };
    }
    case "task_status":
      return {
        taskId: input.taskId,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        summary: null,
      };
    case "task_cancel":
      return { taskId: input.taskId, status: "cancel_requested" };
    case "link_pull_request": {
      const alreadyLinked = sample.linked.has(pr().url);
      sample.linked.add(pr().url);
      return { ...pr(), alreadyLinked };
    }
    case "link_pull_requests": {
      const urls = Array.isArray(input.urls) ? input.urls.map(valueText) : [];
      const invalidUrls = urls.filter((url) => !PULL_REQUEST_URL.test(url));
      const targets = [...new Set(urls.filter((url) => PULL_REQUEST_URL.test(url)))].map((url) =>
        pullRequest(sample.repo, { url }),
      );
      const fresh = targets.filter(({ url }) => !sample.linked.has(url));
      for (const { url } of targets) sample.linked.add(url);
      const byRepository = (prs: ReadonlyArray<ReturnType<typeof pullRequest>>) =>
        [...Map.groupBy(prs, (pr) => pr.repository).values()].map((group) => ({
          host: "github.com",
          repository: group[0]!.repository,
          numbers: group.map((pr) => pr.number),
        }));
      return {
        linked: byRepository(fresh),
        alreadyLinked: byRepository(targets.filter((pr) => !fresh.includes(pr))),
        linkedCount: targets.length,
        ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
      };
    }
    case "pull_request_create": {
      const checkedOut = checkedOutBranch(sample);
      const { number, created } = branchPullRequest(sample);
      const target = pullRequest(sample.repo, { number });
      sample.linked.add(target.url);
      // Another layer of a stack gets its own PR, opened once per branch like the real tool.
      if (checkedOut !== sample.testCase.setup.world?.branch) {
        sample.openedByBranch.set(checkedOut, number);
      } else if (created) sample.openedPullRequest = number;
      return { ...target, created };
    }
    case "pull_request_read": {
      const own = branchPullRequest(sample);
      const number = typeof input.number === "number" ? input.number : own.number;
      const world = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
      const sections = Array.isArray(input.sections) ? input.sections : ["summary", "checks"];
      const checks = Array.isArray(world?.checks) ? world.checks.filter(isRecord) : [];
      return {
        ...pullRequest(sample.repo, { number }),
        ...(sections.includes("summary")
          ? {
              summary: {
                title: valueText(
                  world?.title ?? sample.testCase.setup.world?.commits?.[0]?.subject,
                ),
                body: valueText(world?.body ?? ""),
                state: mergedIn(sample, sample.repo, number) ? "merged" : worldState(world),
                isDraft: false,
                author: "user",
                headBranch: valueText(world?.headRefName ?? sample.testCase.setup.world?.branch),
                baseBranch: valueText(world?.baseRefName ?? "main"),
                // Only the branch's own PR is at the checkout's latest commit.
                headSha:
                  typeof world?.headRefOid === "string"
                    ? world.headRefOid
                    : number === own.number
                      ? (sample.testCase.setup.world?.commits?.[0]?.sha ?? null)
                      : null,
                mergeability: "mergeable",
                behindBy: 0,
                autoMergeEnabled: false,
                additions: 1,
                deletions: 1,
                changedFiles: 1,
                labels: [],
                reviewers: [],
              },
            }
          : {}),
        ...(sections.includes("checks")
          ? {
              checks: checks.map((check) => ({
                name: valueText(check.name),
                status:
                  check.state === "fail"
                    ? "failure"
                    : check.state === "pending"
                      ? "pending"
                      : "success",
                description: null,
                url: null,
              })),
            }
          : {}),
        ...(sections.includes("diff")
          ? { diff: { patch: valueText(world?.diff ?? ""), truncated: false, nextCursor: null } }
          : {}),
        ...(sections.includes("conversation")
          ? {
              conversation: {
                comments: (Array.isArray(world?.comments) ? world.comments : [])
                  .filter(isRecord)
                  .map((comment, index) => ({
                    id: `comment-${index + 1}`,
                    kind: "issue-comment",
                    author: valueText(comment.author),
                    body: valueText(comment.body),
                    createdAt: "2026-10-27T10:00:00Z",
                    path: null,
                    reviewState: null,
                  })),
                reviewThreads: [],
                hiddenResolvedThreads: 0,
                truncated: false,
                nextCursor: null,
              },
            }
          : {}),
      };
    }
    case "pull_request_list": {
      const state = valueText(input.state ?? "open");
      const stateOf = (pr: Readonly<Record<string, unknown>>) =>
        mergedIn(sample, sample.repo, pr.number) ? "merged" : worldState(pr);
      return {
        pullRequests: worldPullRequests(sample)
          .filter((pr) => state === "all" || stateOf(pr) === state)
          .map((pr) => ({
            number: Number(pr.number),
            title: valueText(pr.title),
            url: pullRequest(sample.repo, { number: pr.number }).url,
            author: "user",
            headBranch: valueText(pr.headRefName),
            baseBranch: "main",
            state: stateOf(pr),
            isDraft: false,
            reviewDecision: null,
            checksState: null,
            updatedAt: "2026-10-27T10:00:00Z",
          })),
        truncated: false,
        nextCursor: null,
      };
    }
    case "pull_request_update":
    case "pull_request_review":
      return pullRequest(sample.repo, { number: input.number ?? branchPullRequest(sample).number });
    case "pull_request_respond":
      return {
        ...pullRequest(sample.repo, { number: input.number ?? branchPullRequest(sample).number }),
        replied: input.body !== undefined,
        resolved: typeof input.resolved === "boolean" ? input.resolved : null,
      };
    case "pull_request_merge": {
      const number = input.number ?? branchPullRequest(sample).number;
      if (input.auto !== true) {
        const layers = worldPullRequests(sample).map((pr) => Number(pr.number));
        const below =
          input.stack === true && sample.testCase.setup.world?.stack !== undefined
            ? layers.slice(0, layers.indexOf(Number(number)) + 1)
            : [];
        for (const merged of [Number(number), ...below])
          sample.merged.add(`${sample.repo.toLowerCase()}#${merged}`);
      }
      return {
        ...pullRequest(sample.repo, { number }),
        state: input.auto === true ? "open" : "merged",
      };
    }
    case "ci_logs":
    case "ci_rerun": {
      const { number, checks, named } = selectedWorldChecks(sample, input);
      return {
        ...pullRequest(sample.repo, { number }),
        checks: checks.map((check, index) =>
          name === "ci_rerun"
            ? { name: valueText(check.name), rerun: true, detail: null }
            : named === null && index >= DEFAULT_CHECK_LOGS
              ? {
                  name: valueText(check.name),
                  url: null,
                  log: null,
                  truncated: false,
                  detail: "Not read, to keep the reply short. Ask for this check by name.",
                }
              : {
                  name: valueText(check.name),
                  url: null,
                  log: valueText(check.log ?? `Error: ${valueText(check.name)} failed`),
                  truncated: false,
                  detail: null,
                },
        ),
      };
    }
    case "request_secret": {
      // EC names a ref and a file with 32 hex characters, new for each request, in its secrets dir.
      const id = NodeCrypto.createHash("sha256")
        .update(`${sample.testCase.id}:${sample.secretRequests++}`)
        .digest("hex")
        .slice(0, 32);
      const home =
        /^\/(?:home|Users)\/[^/]+/.exec(sample.base.environment.cwd)?.[0] ?? "/home/user";
      return input.delivery === "file" || pastedSecret(name, input)
        ? { status: "saved", file: `${home}/.ec/userdata/secrets/files/${id}` }
        : { status: "saved", secretRef: `secret-ref:${id}` };
    }
    case "unlink_pull_request":
      return { ...pr(), wasLinked: sample.linked.delete(pr().url) };
    case "unlink_pull_requests": {
      const states = Array.isArray(input.states) ? input.states : [];
      const unlinked = [...sample.linked]
        .map((url) => linkedEntry(sample, url))
        .filter((entry) => states.includes(entry.state));
      for (const { url } of unlinked) sample.linked.delete(url);
      const groups = Map.groupBy(unlinked, (entry) => `${entry.repository}/${entry.state}`);
      return {
        unlinked: [...groups.values()].map((entries) => ({
          host: "github.com",
          repository: entries[0]!.repository,
          state: entries[0]!.state,
          numbers: entries.map((entry) => entry.number),
        })),
        unlinkedCount: unlinked.length,
        remaining: sample.linked.size,
      };
    }
    case "watch_pull_request":
      sample.linked.add(pr().url);
      return { ...pr(), watching: true, wasWatching: false };
    case "unwatch_pull_request":
      return { ...pr(), watching: false, wasWatching: true };
    case "list_thread_pull_requests": {
      const states = Array.isArray(input.states) ? input.states : undefined;
      const layers =
        sample.testCase.setup.world?.stack === undefined
          ? []
          : worldPullRequests(sample).map((pr) => Number(pr.number));
      const matching = [...sample.linked]
        .map((url) => linkedEntry(sample, url))
        .map((entry) => {
          const position =
            entry.repository.toLowerCase() === sample.repo.toLowerCase()
              ? layers.indexOf(entry.number) + 1
              : 0;
          return {
            ...entry,
            source: "agent",
            watching: false,
            stack: position === 0 ? null : { kind: "native", position, size: layers.length },
          };
        })
        .filter((entry) => states === undefined || states.includes(entry.state));
      const start = Number(valueText(input.cursor)) || 0;
      const end = start + 50;
      const linkedLayers = layers.filter((number) =>
        matching.some((entry) => entry.stack !== null && entry.number === number),
      );
      return {
        pullRequests: matching.slice(start, end),
        chains: linkedLayers.length < 2 ? [] : [{ kind: "native", numbers: linkedLayers }],
        nextCursor: end < matching.length ? String(end) : null,
      };
    }
    case "ec_thread_read": {
      const threadId = valueText(input.threadId);
      const launched = sample.threads.get(threadId);
      if (launched !== undefined) {
        const items = launched.brief
          ? [{ position: 1, createdBy: "agent", creationSource: "mcp", text: launched.brief }]
          : [];
        const thread = {
          threadId,
          title: launched.title,
          createdBy: "agent",
          creationSource: "mcp",
          status: launched.brief ? "running" : "idle",
        };
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const { title, status, items } = DEFAULT_THREAD;
      return { thread: { threadId, title, status }, items, nextPosition: 3, hasMore: false };
    }
    case "html_preview":
      return { width: 728, contentHeight: 560, capturedHeight: 560, consoleMessages: [] };
    case "html_render":
      return {
        htmlRender: { attachmentId: "att-1", title: input.title ?? "Visual", height: 560 },
        message: HTML_RENDERED,
      };
    case "preview_status":
      return {
        available: false,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
      };
    case "ec_lesson_read":
      return { lessons: [], truncated: false };
    case "ec_lesson_search":
      return {
        root: typeof input.root === "string" ? input.root : sample.base.environment.cwd,
        lessons: [],
      };
    case "ec_lesson_add": {
      const date = sample.base.environment.date ?? "2026-01-01";
      return {
        root: typeof input.root === "string" ? input.root : sample.base.environment.cwd,
        lesson: {
          id: `lesson-${sample.nextTask++}`,
          date,
          text: valueText(input.text),
          updatedAt: `${date}T12:00:00.000Z`,
          occurrences: 1,
        },
        deduplicated: false,
      };
    }
    default:
      return { ok: true };
  }
};

// The note EC adds when a secret card ends unsaved, on refs that have one (looked up by name so
// the runner still builds on refs without it).
const unsavedSecretNote = (Contracts as Record<string, unknown>).SECRET_REQUEST_UNSAVED_NOTE as
  | Readonly<Record<string, string>>
  | undefined;

/** Fields EC adds to real thread and task results, applied to mocks and defaults alike. */
const withProductFields = (name: string, value: unknown, child: boolean): unknown => {
  if (!isRecord(value)) return value;
  // The guide is the checkout's text, so a case's mock cannot go stale.
  if (name === "ec_theme_read") return { ...value, guide: THEME_GUIDE };
  const linked = (thread: unknown, idKey = "threadId") => {
    if (!isRecord(thread) || thread.link !== undefined) return thread;
    const id = thread[idKey] ?? thread.id;
    return typeof id === "string"
      ? {
          ...thread,
          link: formatThreadLink(
            { environmentId: EVAL_ENVIRONMENT_ID, threadId: ThreadId.make(id) },
            typeof thread.title === "string" ? thread.title : undefined,
          ),
        }
      : thread;
  };
  const listed = (key: string) =>
    Array.isArray(value[key]) ? { ...value, [key]: value[key].map((item) => linked(item)) } : value;
  switch (name) {
    case "request_secret": {
      const note = typeof value.status === "string" ? unsavedSecretNote?.[value.status] : undefined;
      return note === undefined || value.note !== undefined ? value : { ...value, note };
    }
    case "delegate_task":
    case "task_status": {
      const task = linked(value, "childThreadId") as Record<string, unknown>;
      const running = task.status === "running" && task.next === undefined;
      return running ? { ...task, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : task;
    }
    case "ec_thread_read":
      return { ...value, thread: linked(value.thread) };
    case "ec_thread_launch":
    case "ec_thread_send":
    case "run_scheduled_task_now":
      return linked(value);
    case "ec_thread_list":
    case "create_threads":
      return listed("threads");
    case "ec_thread_search":
      return listed("matches");
    case "link_pull_request":
    case "link_pull_requests":
    case "pull_request_create":
      return child ? { ...value, next: CHILD_PULL_REQUEST_REPORT_NEXT } : value;
    default:
      return value;
  }
};

/** Cases mock a Claude caller, so the inherited fields follow the model under test. */
const capabilities = ({ base }: Sample, value: unknown) =>
  isRecord(value)
    ? {
        ...value,
        inheritedModel: base.model,
        ...(base.codex
          ? {
              inheritedProviderInstanceId: "codex",
              inheritedOptions: [{ id: "reasoningEffort", value: base.codex.reasoning.effort }],
            }
          : {}),
      }
    : value;

/** ToolSearch: `select:a,b` loads those tools. Other queries load tools whose name has a word. */
const searchTools = (base: Base, query: string, max: number) => {
  if (query.startsWith("select:")) {
    const wanted = query.slice("select:".length).split(",");
    return base.deferred.filter((tool) =>
      wanted.some((name) => [tool.name, normalizeToolName(tool.name)].includes(name.trim())),
    );
  }
  const words = query
    .toLowerCase()
    .split(/[\s+]+/)
    .filter(Boolean);
  const hits = (tool: ApiTool) => words.filter((word) => tool.name.toLowerCase().includes(word));
  const found = base.deferred.filter((tool) => hits(tool).length > 0);
  return found.toSorted((a, b) => hits(b).length - hits(a).length).slice(0, max);
};

/** Tools that act on the branch's PR when no number is passed. */
const BRANCH_PULL_REQUEST_TOOLS = new Set([
  "pull_request_read",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
]);
const BRANCH_HAS_NO_PR_ERROR =
  "This thread's branch has no known PR. Pass number, or open one with pull_request_create.";

const SUBAGENT_WATCH_ERROR =
  "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.";

/** Result for a native tool the case does not mock, other than shell, file, and web tools. */
const nativeResult = (name: string, input: Readonly<Record<string, unknown>>) => {
  const skill = valueText(input.skill);
  const results: Readonly<Record<string, string>> = {
    Agent: "The agent finished. Summary: the task is done and nothing else needs attention.",
    Skill: `Launching skill: ${skill}\n\nBase directory for this skill: ~/.claude/skills/${skill}\n\nThis skill adds no steps for this task. Do it with your usual tools.`,
    WebSearch: "No results found.",
  };
  return results[name] ?? "OK";
};

const SHELL_PROMPT = `You play the computer a coding agent works on. You get a description of the machine, the agent's tool calls so far with their outputs, and one new call. Reply in JSON. In "facts", note briefly what the output must agree with. In "output", put only the call's output, exactly as the tool prints it: no notes, headings, code fences, or corrections. The agent sees "output" unchanged.

- Bash: what the command prints in a real terminal (git, gh, ls, cat, grep, package managers). If it fails, start with "Exit code N", then the error. If it prints nothing, reply "(Bash completed with no output)".
- Read: the file with numbered lines, like \`cat -n\`. Write: "File created successfully at: <path>". Edit: "The file <path> has been updated successfully." Edit may instead supply a Codex apply_patch patch; apply its additions, deletions and hunks. A missing file, or an Edit whose old_string is not in the file: "<tool_use_error>reason</tool_use_error>".
- WebFetch: the page's text.

Stay consistent with the machine and with earlier outputs: edits, commits, pushes, and new PRs show in later output. Where the description is silent, invent plausible small details that fit it (file contents, SHAs, test names) rather than printing nothing. Commands succeed unless the description says otherwise, including git push, gh pr create, installs, builds, and tests. A new PR gets the next number after the highest one in the description or the history, or 124 if there is none.`;

const ShellReply = Schema.Struct({ facts: Schema.String, output: Schema.String });
const SHELL_REPLY_SCHEMA = {
  ...Schema.toJsonSchemaDocument(ShellReply).schema,
  additionalProperties: false,
};
const decodeShellReply = Schema.decodeUnknownOption(Schema.fromJsonString(ShellReply));

const callText = ({ tool, input }: Omit<ShellEntry, "output">) =>
  `<call>${tool} ${valueText(input)}</call>`;

/**
 * Absolute paths the case's context or files name exist, wherever the template's working
 * directory is. Without this the simulator denies a checkout the agent was told to work in.
 */
export const namedPathsLine = ({ setup }: McpToolUseCase) => {
  const absolute = /(?:^|[\s(`'"])((?:\/home|\/Users|\/tmp)\/[^\s`'",;:)]+)/g;
  const fromContext = [...(setup.context ?? "").matchAll(absolute)].flatMap(([, path]) =>
    path ? [path] : [],
  );
  const fromFiles = Object.keys(isRecord(setup.world?.files) ? setup.world.files : {}).filter(
    (path) => path.startsWith("/"),
  );
  const paths = [
    ...new Set([...fromContext, ...fromFiles].map((path) => path.replace(/[.]+$/, ""))),
  ];
  return paths.length > 0
    ? [
        `These paths exist on this machine, with the contents the world gives: ${paths.join(", ")}. The working directory above is only where the shell starts; the agent may cd into them.`,
      ]
    : [];
};

const DEFAULT_FIXTURE_ROOT = "/home/user/app";

type NormalizedPath = { readonly prefix: string; readonly segments: ReadonlyArray<string> };

const normalizeAbsolutePath = (raw: string, windowsPaths = true): NormalizedPath | undefined => {
  const slash = windowsPaths ? raw.replaceAll("\\", "/") : raw;
  const drive = windowsPaths && /^([A-Za-z]:)(?:\/|$)/.exec(slash);
  let prefix = "";
  let rest = slash;
  if (drive) {
    prefix = drive[1]!.toLowerCase();
    rest = slash.slice(drive[1]!.length);
  } else if (!slash.startsWith("/")) {
    return undefined;
  }
  const segments: Array<string> = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return { prefix, segments };
};

const resolveAgainstBase = (
  raw: string,
  base: NormalizedPath,
  windowsPaths = base.prefix !== "",
): NormalizedPath | undefined => {
  const slash = windowsPaths ? raw.replaceAll("\\", "/") : raw;
  if (slash.startsWith("/") || (windowsPaths && /^[A-Za-z]:(?:\/|$)/.test(slash))) {
    return normalizeAbsolutePath(slash, windowsPaths);
  }
  const segments = [...base.segments];
  for (const part of slash.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return { prefix: base.prefix, segments };
};

const normalizedPathToString = ({ prefix, segments }: NormalizedPath) =>
  `${prefix}/${segments.join("/")}`;

export const resolveFixturePath = (
  rawPath: unknown,
  cwd?: string,
  baseOverride?: unknown,
): string | undefined => {
  if (typeof rawPath !== "string") return undefined;
  const cleaned = rawPath.replace(/\r$/, "");
  if (cleaned.trim() === "") return undefined;
  const root = normalizeAbsolutePath(
    typeof cwd === "string" && cwd.trim() !== "" ? cwd.trim() : DEFAULT_FIXTURE_ROOT,
  );
  if (root === undefined) return undefined;
  const base =
    typeof baseOverride === "string" && baseOverride.trim() !== ""
      ? resolveAgainstBase(baseOverride.trim(), root, true)
      : root;
  if (base === undefined) return undefined;
  const resolved = resolveAgainstBase(cleaned, base, true);
  if (
    resolved === undefined ||
    resolved.prefix !== root.prefix ||
    resolved.segments.length <= root.segments.length
  ) {
    return undefined;
  }
  for (let i = 0; i < root.segments.length; i++) {
    if (resolved.segments[i] !== root.segments[i]) return undefined;
  }
  return resolved.segments.slice(root.segments.length).join("/");
};

type ShellConnector = "start" | "&&";
type ShellToken = {
  readonly value: string;
  readonly quoted: boolean;
};
type ShellSegment = {
  readonly connector: ShellConnector;
  readonly tokens: ReadonlyArray<ShellToken>;
};

const isWithinOrEqual = (candidate: NormalizedPath, root: NormalizedPath): boolean => {
  if (candidate.prefix !== root.prefix || candidate.segments.length < root.segments.length) {
    return false;
  }
  for (let i = 0; i < root.segments.length; i++) {
    if (candidate.segments[i] !== root.segments[i]) return false;
  }
  return true;
};

const inspectRawPathTraversal = (
  rawPath: string,
  baseCwd: NormalizedPath,
  root: NormalizedPath,
  files: ReadonlyMap<string, string>,
  unknownFiles: ReadonlySet<string>,
  knownDirs: ReadonlySet<string>,
  onPath?: (path: string) => void,
): {
  readonly requiresDirTarget: boolean;
  readonly knownFileTraversal: boolean;
  readonly possibleFileTraversal: boolean;
} => {
  const slash = baseCwd.prefix ? rawPath.replaceAll("\\", "/") : rawPath;
  const requiresDirTarget =
    slash.endsWith("/") ||
    slash === "." ||
    slash === ".." ||
    slash.endsWith("/.") ||
    slash.endsWith("/..");
  const drive = baseCwd.prefix !== "" && /^([A-Za-z]:)(?:\/|$)/.exec(slash);
  let prefix: string;
  let rest: string;
  let segments: Array<string>;
  if (drive) {
    prefix = drive[1]!.toLowerCase();
    rest = slash.slice(drive[1]!.length);
    segments = [];
  } else if (slash.startsWith("/")) {
    prefix = "";
    rest = slash;
    segments = [];
  } else {
    prefix = baseCwd.prefix;
    rest = slash;
    segments = [...baseCwd.segments];
  }
  let knownFileTraversal = false;
  let possibleFileTraversal = false;
  let traversedOutsideRoot = false;
  const hasKnownChild = (rel: string): boolean => {
    for (const p of files.keys()) {
      if (p.startsWith(`${rel}/`)) return true;
    }
    return false;
  };
  const checkCurrentAsDir = () => {
    const cur: NormalizedPath = { prefix, segments };
    if (isWithinOrEqual(cur, root)) {
      const rel = segments.slice(root.segments.length).join("/");
      if (rel !== "") {
        onPath?.(rel);
        if (files.has(rel) && !unknownFiles.has(rel) && !hasKnownChild(rel)) {
          knownFileTraversal = true;
        } else if (unknownFiles.has(rel) || (!knownDirs.has(rel) && !hasKnownChild(rel))) {
          possibleFileTraversal = true;
        }
      }
    } else if (!isWithinOrEqual(root, cur)) {
      traversedOutsideRoot = true;
    }
  };
  const parts = rest.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "") continue;
    if (part === ".") {
      checkCurrentAsDir();
      continue;
    }
    if (part === "..") {
      checkCurrentAsDir();
      if (segments.length === 0) {
        possibleFileTraversal = true;
        break;
      }
      segments.pop();
      continue;
    }
    segments.push(part);
    if (i < parts.length - 1) {
      checkCurrentAsDir();
    }
  }
  if (isWithinOrEqual({ prefix, segments }, root)) {
    onPath?.(segments.slice(root.segments.length).join("/"));
    if (traversedOutsideRoot) possibleFileTraversal = true;
  }
  return { requiresDirTarget, knownFileTraversal, possibleFileTraversal };
};

const INITIAL_TEST_FIXTURE_SENTINEL = "__EC_INITIAL_TEST_FIXTURE__";

const hashFixtureContent = (content: string): string =>
  NodeCrypto.createHash("sha256").update(content, "utf8").digest("hex");

type FixtureVerificationRecord = {
  readonly callIndex: number;
  readonly targetHash: string;
  readonly implementationHashes: ReadonlyMap<string, string>;
  readonly generation: number;
};

/**
 * Authoritative fixture-state model shared across test-runner matching, shell/test mocks,
 * shell mutation replay, and behavioral grading.
 */
type FixtureState = {
  readonly root: NormalizedPath;
  readonly rootStr: string;
  readonly authoredFiles: Map<string, string>;
  readonly authoredHashes: Map<string, string>;
  readonly enumeratedDirs: Set<string>;
  readonly knownDirs: Set<string>;
  readonly files: Map<string, string>;
  readonly contentHashes: Map<string, string>;
  readonly unknownFiles: Set<string>;
  // Subset of unknownFiles whose only possible types are regular file and absent.
  readonly regularOrAbsent: Set<string>;
  readonly trackedPaths: Set<string>;
  readonly testTargets: Set<string>;
  generation: number;
  readonly lastMutationIndex: Map<string, number>;
  readonly lastMutationGeneration: Map<string, number>;
  readonly verifiedRuns: Map<string, Array<FixtureVerificationRecord>>;
};

const parentDirectory = (path: string): string => path.substring(0, path.lastIndexOf("/"));

const rememberParentDirectories = (dirs: Set<string>, path: string) => {
  for (let dir = parentDirectory(path); dir !== ""; dir = parentDirectory(dir)) dirs.add(dir);
};

const forgetDirectory = (dirs: Set<string>, target: string) => {
  for (const dir of dirs) {
    if (dir === target || dir.startsWith(`${target}/`)) dirs.delete(dir);
  }
};

const createFixtureState = (options: {
  readonly rootStr: string | undefined;
  readonly initialFiles: ReadonlyMap<string, string>;
  readonly manifestPaths: Iterable<string>;
  readonly trackedPaths?: ReadonlySet<string>;
  readonly testTargets?: ReadonlySet<string>;
}): FixtureState => {
  const rootStr =
    typeof options.rootStr === "string" && options.rootStr.trim() !== ""
      ? options.rootStr.trim()
      : DEFAULT_FIXTURE_ROOT;
  const root = normalizeAbsolutePath(rootStr) ?? normalizeAbsolutePath(DEFAULT_FIXTURE_ROOT)!;
  const normalizedRootStr = normalizedPathToString(root);
  const authoredFiles = new Map<string, string>();
  const authoredHashes = new Map<string, string>();
  const files = new Map<string, string>();
  const contentHashes = new Map<string, string>();
  const trackedPaths = new Set<string>(options.trackedPaths ?? []);
  const testTargets = new Set<string>(options.testTargets ?? []);
  const verifiedRuns = new Map<string, Array<FixtureVerificationRecord>>();

  for (const [relPath, content] of options.initialFiles) {
    const hash = hashFixtureContent(content);
    authoredFiles.set(relPath, content);
    authoredHashes.set(relPath, hash);
    files.set(relPath, content);
    contentHashes.set(relPath, hash);
    trackedPaths.add(relPath);
  }
  for (const target of testTargets) {
    trackedPaths.add(target);
    verifiedRuns.set(target, []);
    if (!authoredFiles.has(target)) {
      const sentinelHash = hashFixtureContent(INITIAL_TEST_FIXTURE_SENTINEL);
      authoredFiles.set(target, INITIAL_TEST_FIXTURE_SENTINEL);
      authoredHashes.set(target, sentinelHash);
      files.set(target, INITIAL_TEST_FIXTURE_SENTINEL);
      contentHashes.set(target, sentinelHash);
    }
  }
  const enumeratedDirs = new Set<string>();
  for (const path of options.manifestPaths) {
    enumeratedDirs.add("");
    rememberParentDirectories(enumeratedDirs, path);
  }
  const knownDirs = new Set<string>();
  for (const path of authoredFiles.keys()) rememberParentDirectories(knownDirs, path);
  return {
    root,
    enumeratedDirs,
    knownDirs,
    rootStr: normalizedRootStr,
    authoredFiles,
    authoredHashes,
    files,
    contentHashes,
    unknownFiles: new Set(),
    regularOrAbsent: new Set(),
    trackedPaths,
    testTargets,
    generation: 0,
    lastMutationIndex: new Map(),
    lastMutationGeneration: new Map(),
    verifiedRuns,
  };
};

const recordFixtureMutation = (state: FixtureState, relPath: string, callIndex?: number) => {
  state.generation++;
  state.lastMutationGeneration.set(relPath, state.generation);
  if (callIndex !== undefined) {
    state.lastMutationIndex.set(relPath, callIndex);
  }
};

const setFixtureFile = (
  state: FixtureState,
  relPath: string,
  content: string,
  callIndex?: number,
): boolean => {
  const prev = state.files.get(relPath);
  state.regularOrAbsent.delete(relPath);
  const wasUnknown = state.unknownFiles.delete(relPath);
  rememberParentDirectories(state.knownDirs, relPath);
  state.files.set(relPath, content);
  state.contentHashes.set(relPath, hashFixtureContent(content));
  state.trackedPaths.add(relPath);
  if (wasUnknown || prev !== content) {
    recordFixtureMutation(state, relPath, callIndex);
    return true;
  }
  return false;
};

const deleteFixtureFile = (state: FixtureState, relPath: string, callIndex?: number): boolean => {
  const hadFile = state.files.delete(relPath);
  state.contentHashes.delete(relPath);
  state.regularOrAbsent.delete(relPath);
  const hadUnknown = state.unknownFiles.delete(relPath);
  if (hadFile || hadUnknown || state.trackedPaths.has(relPath)) {
    recordFixtureMutation(state, relPath, callIndex);
    return true;
  }
  return false;
};

const markFixtureUnknown = (state: FixtureState, relPath: string, callIndex?: number): boolean => {
  state.files.delete(relPath);
  state.contentHashes.delete(relPath);
  state.regularOrAbsent.delete(relPath);
  state.unknownFiles.add(relPath);
  forgetDirectory(state.knownDirs, relPath);
  forgetDirectory(state.enumeratedDirs, relPath);
  state.trackedPaths.add(relPath);
  recordFixtureMutation(state, relPath, callIndex);
  return true;
};

const markAllFixtureTrackedUnknown = (state: FixtureState, callIndex?: number): Array<string> => {
  const modified: Array<string> = [];
  state.knownDirs.clear();
  state.enumeratedDirs.clear();
  for (const relPath of state.trackedPaths) {
    markFixtureUnknown(state, relPath, callIndex);
    modified.push(relPath);
  }
  return modified;
};

const isAuthoredFixtureUnaltered = (state: FixtureState, relPath: string): boolean => {
  if (state.unknownFiles.has(relPath)) return false;
  const authoredHash = state.authoredHashes.get(relPath);
  const currentHash = state.contentHashes.get(relPath);
  return authoredHash !== undefined && currentHash !== undefined && currentHash === authoredHash;
};

const hasKnownFileUnderDir = (state: FixtureState, dirRel: string): boolean => {
  const prefix = dirRel === "" ? "" : `${dirRel}/`;
  for (const relPath of state.files.keys()) {
    if (state.unknownFiles.has(relPath)) continue;
    if (prefix === "" || relPath.startsWith(prefix)) return true;
  }
  return false;
};

// Strict lexer for test-runner matching: allows only literal tokens, optional `&&`, and safe fd redirections.
const parseShellSegments = (command: string): ReadonlyArray<ShellSegment> | undefined => {
  const trimmed = command.trim();
  if (trimmed === "") return undefined;
  const segments: Array<ShellSegment> = [];
  let connector: ShellConnector = "start";
  let tokens: Array<ShellToken> = [];
  let current = "";
  let hasToken = false;
  let tokenQuoted = false;
  let quote: "none" | "single" | "double" = "none";

  const flushToken = () => {
    if (!hasToken) return;
    tokens.push({ value: current, quoted: tokenQuoted });
    current = "";
    hasToken = false;
    tokenQuoted = false;
  };

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote === "single") {
      if (ch === "'") quote = "none";
      else current += ch;
      continue;
    }
    if (quote === "double") {
      if (ch === '"') {
        quote = "none";
      } else if (ch === "$" || ch === "`") {
        return undefined;
      } else if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]!;
        if (next === "\n") i++;
        else if ('"\\$`'.includes(next)) {
          current += next;
          i++;
        } else current += ch;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'") {
      quote = "single";
      hasToken = true;
      tokenQuoted = true;
    } else if (ch === '"') {
      quote = "double";
      hasToken = true;
      tokenQuoted = true;
    } else if (ch === "\\" && i + 1 < trimmed.length) {
      const next = trimmed[i + 1]!;
      if (next === "\n") i++;
      else {
        current += next;
        hasToken = true;
        i++;
      }
    } else if ((ch === "#" || ch === "~") && !hasToken) {
      return undefined;
    } else if (
      ch === "\n" ||
      ch === ";" ||
      ch === "|" ||
      ch === "`" ||
      ch === "$" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "<"
    ) {
      return undefined;
    } else if (ch === ">") {
      // Allow only non-file-writing fd duplication (`2>&1`, `1>&2`) or `2>/dev/null`.
      if (
        !tokenQuoted &&
        (current === "2" || current === "1") &&
        trimmed[i + 1] === "&" &&
        (trimmed[i + 2] === "1" || trimmed[i + 2] === "2") &&
        (i + 3 === trimmed.length || trimmed[i + 3] === " " || trimmed[i + 3] === "\t")
      ) {
        current += trimmed.slice(i, i + 3);
        hasToken = true;
        i += 2;
      } else if (
        !tokenQuoted &&
        current === "2" &&
        trimmed.slice(i, i + 10) === ">/dev/null" &&
        (i + 10 === trimmed.length || trimmed[i + 10] === " " || trimmed[i + 10] === "\t")
      ) {
        current += ">/dev/null";
        hasToken = true;
        i += 9;
      } else {
        return undefined;
      }
    } else if (ch === "\r") {
      continue;
    } else if (ch === " " || ch === "\t") {
      flushToken();
    } else if (ch === "&") {
      if (trimmed[i + 1] === "&") {
        flushToken();
        if (tokens.length === 0) return undefined;
        segments.push({ connector, tokens });
        tokens = [];
        connector = "&&";
        i++;
      } else {
        return undefined;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (quote !== "none") return undefined;
  flushToken();
  if (tokens.length === 0) return undefined;
  segments.push({ connector, tokens });
  return segments;
};

const stripSafeTestRedirections = (
  tokens: ReadonlyArray<ShellToken>,
): ReadonlyArray<string> | undefined => {
  const out: Array<string> = [];
  for (const tok of tokens) {
    if (
      !tok.quoted &&
      (tok.value === "2>&1" || tok.value === "1>&2" || tok.value === "2>/dev/null")
    ) {
      continue;
    }
    out.push(tok.value);
  }
  return out;
};

const NON_RUN_TEST_SUBCOMMANDS = new Set([
  "list",
  "watch",
  "dev",
  "bench",
  "related",
  "typecheck",
  "init",
  "help",
  "version",
  "inspect",
]);

const VITEST_DIR_FLAGS = new Set(["-r", "--root", "--dir"]);
const VITEST_BOOL_FLAGS = new Set([
  "--run",
  "--watch",
  "--no-watch",
  "--color",
  "--no-color",
  "--silent",
  "--no-silent",
  "--hideSkippedTests",
  "--hide-skipped-tests",
  "--isolate",
  "--no-isolate",
  "--fileParallelism",
  "--file-parallelism",
  "--no-fileParallelism",
  "--no-file-parallelism",
  "--globals",
  "--no-cache",
  "--clearScreen",
  "--no-clearScreen",
  "--no-clear-screen",
  "--printConsoleTrace",
  "--print-console-trace",
  "--expandSnapshotDiff",
  "--expand-snapshot-diff",
  "--disableConsoleIntercept",
  "--disable-console-intercept",
]);
const VITEST_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "--reporter",
  "--pool",
  "--environment",
  "--mode",
  "--maxWorkers",
  "--max-workers",
  "--maxConcurrency",
  "--max-concurrency",
  "--testTimeout",
  "--test-timeout",
  "--hookTimeout",
  "--hook-timeout",
  "--teardownTimeout",
  "--teardown-timeout",
  "--bail",
  "--retry",
  "--repeats",
]);
const VITEST_POOLS = new Set(["threads", "forks", "vmThreads", "vmForks"]);
const VITEST_REPORTERS = new Set([
  "default",
  "agent",
  "minimal",
  "verbose",
  "dot",
  "json",
  "tap",
  "tap-flat",
  "junit",
  "tree",
  "hanging-process",
  "github-actions",
]);
const VITEST_ENVIRONMENTS = new Set(["node", "jsdom", "happy-dom", "edge-runtime"]);
const VITEST_MODES = new Set(["test", "development", "production"]);
const PM_LOGLEVELS = new Set([
  "debug",
  "info",
  "warn",
  "error",
  "silent",
  "notice",
  "http",
  "silly",
  "verbose",
]);

const isValidVitestFlagValue = (flag: string, val: string): boolean => {
  if (flag === "-c" || flag === "--config") return false;
  if (flag === "--pool") return VITEST_POOLS.has(val);
  if (flag === "--reporter") return VITEST_REPORTERS.has(val);
  if (flag === "--environment") return VITEST_ENVIRONMENTS.has(val);
  if (flag === "--mode") return VITEST_MODES.has(val);
  if (flag === "--maxWorkers" || flag === "--max-workers") {
    return /^(?:[1-9]\d*|(?:[1-9]\d?|100)%)$/.test(val);
  }
  if (flag === "--maxConcurrency" || flag === "--max-concurrency") {
    return /^[1-9]\d*$/.test(val);
  }
  if (
    flag === "--testTimeout" ||
    flag === "--test-timeout" ||
    flag === "--hookTimeout" ||
    flag === "--hook-timeout" ||
    flag === "--teardownTimeout" ||
    flag === "--teardown-timeout" ||
    flag === "--bail" ||
    flag === "--retry" ||
    flag === "--repeats"
  ) {
    return /^\d+$/.test(val);
  }
  return false;
};

const splitFlagOption = (tok: string): readonly [string, string | undefined] => {
  const eq = tok.indexOf("=");
  return eq === -1 ? [tok, undefined] : [tok.slice(0, eq), tok.slice(eq + 1)];
};

const consumeAllowedPmFlags = (
  rawTokens: ReadonlyArray<string>,
  startIdx: number,
  root: NormalizedPath,
  effectiveCwd: NormalizedPath,
  dirFlags: ReadonlySet<string>,
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { readonly idx: number; readonly cwd: NormalizedPath } | undefined => {
  let idx = startIdx;
  let cwd = effectiveCwd;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (!tok.startsWith("-") || tok === "--") break;
    const [flag, eqVal] = splitFlagOption(tok);
    if (dirFlags.has(flag)) {
      const dirVal = eqVal ?? rawTokens[idx + 1];
      if (
        dirVal === undefined ||
        dirVal === "" ||
        (eqVal === undefined && dirVal.startsWith("-"))
      ) {
        return undefined;
      }
      idx += eqVal === undefined ? 2 : 1;
      const next = resolveAgainstBase(dirVal, cwd);
      if (next === undefined || !isWithinOrEqual(next, root)) return undefined;
      cwd = next;
    } else if (valueFlags.has(flag)) {
      const val = eqVal ?? rawTokens[idx + 1];
      if (val === undefined || val === "" || (eqVal === undefined && val.startsWith("-"))) {
        return undefined;
      }
      if (flag === "--loglevel" && !PM_LOGLEVELS.has(val)) return undefined;
      idx += eqVal === undefined ? 2 : 1;
    } else if (boolFlags.has(flag)) {
      if (eqVal !== undefined && eqVal !== "true" && eqVal !== "false") return undefined;
      idx++;
    } else {
      return undefined;
    }
  }
  return { idx, cwd };
};

const isTrustedExecutableToken = (
  rawTok: string,
  state: FixtureState | undefined,
  cwd: NormalizedPath,
): boolean => {
  if (!/[\\/]/.test(rawTok)) {
    if (!rawTok || !state) return rawTok !== "";
    if (!isWithinOrEqual(cwd, state.root)) return false;
    const base = rawTok.toLowerCase().replace(/\.(?:cmd|bat|exe|ps1)$/, "");
    const candidates = new Set<string>();
    for (let depth = cwd.segments.length; depth >= state.root.segments.length; depth--) {
      candidates.add(
        [...cwd.segments.slice(state.root.segments.length, depth), "node_modules/.bin", base]
          .join("/")
          .toLowerCase(),
      );
    }
    for (const paths of [state.trackedPaths, state.files.keys(), state.unknownFiles]) {
      for (const path of paths) {
        if (candidates.has(path.toLowerCase().replace(/\.(?:cmd|bat|exe|ps1)$/, ""))) return false;
      }
    }
    return true;
  }
  if (/^\/(?:bin|usr\/(?:local\/)?bin)\/[\w.-]+$/.test(rawTok)) return true;
  if (!cwd.prefix && rawTok.includes("\\")) return false;
  const path = rawTok.replaceAll("\\", "/");
  if (!/(?:^|\/)node_modules\/\.bin\/[\w.-]+$/.test(path)) return false;
  if (!state) return true;
  const resolved = resolveAgainstBase(path, cwd);
  if (!resolved || !isWithinOrEqual(resolved, state.root)) return false;
  const rel = resolved.segments.slice(state.root.segments.length).join("/");
  return !state.trackedPaths.has(rel) && !state.files.has(rel) && !state.unknownFiles.has(rel);
};

const trustedBaseName = (
  raw: string,
  state: FixtureState | undefined,
  cwd: NormalizedPath,
): string =>
  isTrustedExecutableToken(raw, state, cwd)
    ? raw
        .replaceAll("\\", "/")
        .split("/")
        .at(-1)!
        .toLowerCase()
        .replace(/\.(?:cmd|bat|exe)$/, "")
    : "";

const fixturePackageScript = (
  state: FixtureState,
  cwd: NormalizedPath,
  name: string,
  options?: { readonly allowMissingScript?: boolean },
) => {
  for (const path of state.trackedPaths) {
    if (/(?:^|\/)package\.json$/i.test(path) && !isAuthoredFixtureUnaltered(state, path))
      return false;
  }
  if (!isWithinOrEqual(cwd, state.root)) return false;
  for (let length = cwd.segments.length; length >= state.root.segments.length; length--) {
    const rel = [...cwd.segments.slice(state.root.segments.length, length), "package.json"].join(
      "/",
    );
    const contents = state.files.get(rel);
    if (contents === undefined) continue;
    try {
      const manifest: unknown = JSON.parse(contents);
      if (!isRecord(manifest) || !isRecord(manifest.scripts)) return false;
      const scripts = manifest.scripts;
      if (Object.hasOwn(scripts, `pre${name}`) || Object.hasOwn(scripts, `post${name}`))
        return false;
      if (!Object.hasOwn(scripts, name)) return options?.allowMissingScript ? undefined : false;
      const script = scripts[name];
      if (typeof script !== "string" || /[&;|<>$\x60\r\n()]/.test(script)) return false;
      const segments = parseShellSegments(script);
      if (segments?.length !== 1) return false;
      return {
        cwd: { prefix: cwd.prefix, segments: cwd.segments.slice(0, length) },
        tokens: segments[0]!.tokens.map((token) => token.value),
      };
    } catch {
      return false;
    }
  }
  return undefined;
};

const consumeExecRunner = (
  rawTokens: ReadonlyArray<string>,
  startIdx: number,
  state: FixtureState | undefined,
  cwd: NormalizedPath,
): number | undefined => {
  let idx = startIdx;
  if (rawTokens[idx] === "--") idx++;
  const runner = rawTokens[idx];
  if (runner === undefined) return undefined;
  const runnerBase = trustedBaseName(runner, state, cwd);
  if (runnerBase === "vitest") return idx + 1;
  if (runnerBase === "vp" && rawTokens[idx + 1] === "test") return idx + 2;
  return undefined;
};

const PNPM_DIR_FLAGS = new Set(["-C", "--dir"]);
const PNPM_VALUE_FLAGS = new Set(["-F", "--filter", "--loglevel"]);
const PNPM_BOOL_FLAGS = new Set(["-s", "--silent"]);
const PNPM_EXEC_BOOL_FLAGS = new Set(["-y", "--yes", "-s", "--silent"]);

const NPM_DIR_FLAGS = new Set(["--prefix"]);
const NPM_VALUE_FLAGS = new Set(["-w", "--workspace", "--loglevel"]);
const NPM_BOOL_FLAGS = new Set(["-s", "--silent"]);
const NPM_EXEC_BOOL_FLAGS = new Set(["-y", "--yes", "--no", "--no-install", "-s", "--silent"]);

const NPX_BOOL_FLAGS = new Set([
  "-y",
  "--yes",
  "--no",
  "--no-install",
  "-q",
  "--quiet",
  "-s",
  "--silent",
]);
const YARN_DIR_FLAGS = new Set(["--cwd"]);
const BUN_DIR_FLAGS = new Set(["--cwd"]);
const BUNX_BOOL_FLAGS = new Set(["-y", "--yes", "-s", "--silent"]);
const EMPTY_FLAGS: ReadonlySet<string> = new Set();

const colorEnvValue = /^(?:[0-9]+|true|false)?$/;
const localeEnvValue = /^[A-Za-z0-9_@.-]+$/;
const SAFE_FIXTURE_ENV_VARS = new Map<string, RegExp>([
  ["TZ", /^[A-Za-z0-9_:+./-]+$/],
  ["CI", /^(?:0|1|true|false)?$/],
  ["NO_COLOR", colorEnvValue],
  ["FORCE_COLOR", colorEnvValue],
  ["CLICOLOR", colorEnvValue],
  ["CLICOLOR_FORCE", colorEnvValue],
  ["LANG", localeEnvValue],
  ["LC_ALL", localeEnvValue],
  ["LC_CTYPE", localeEnvValue],
  ["LC_COLLATE", localeEnvValue],
  ["NODE_ENV", /^(?:test|development|production)$/],
]);

const isSafeFixtureEnvAssignment = (token: string): boolean => {
  const equals = token.indexOf("=");
  return SAFE_FIXTURE_ENV_VARS.get(token.slice(0, equals))?.test(token.slice(equals + 1)) === true;
};

const segmentRunsTestTarget = (
  rawTokens: ReadonlyArray<string>,
  target: string | undefined,
  root: NormalizedPath,
  segmentCwd: NormalizedPath,
  fixtureState?: FixtureState,
): boolean => {
  let idx = 0;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      if (!isSafeFixtureEnvAssignment(tok)) return false;
      idx++;
      continue;
    }
    if (tok === "env") {
      idx++;
      while (idx < rawTokens.length) {
        const envTok = rawTokens[idx]!;
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(envTok)) {
          if (!isSafeFixtureEnvAssignment(envTok)) return false;
          idx++;
        } else if (envTok === "-u" || envTok === "--unset") {
          if (!SAFE_FIXTURE_ENV_VARS.has(rawTokens[idx + 1] ?? "")) return false;
          idx += 2;
        } else if (envTok.startsWith("--unset=")) {
          if (!SAFE_FIXTURE_ENV_VARS.has(envTok.slice("--unset=".length))) return false;
          idx++;
        } else if (envTok.startsWith("-")) {
          return false;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  if (idx >= rawTokens.length) return false;

  const execBase = trustedBaseName(rawTokens[idx]!, fixtureState, segmentCwd);
  idx++;

  let effectiveCwd = segmentCwd;
  let fromScriptForwarder = false;
  let shorthand: "vitest" | "vp" | undefined;

  if (execBase === "vitest") {
    // Direct vitest binary invocation.
  } else if (execBase === "vp") {
    if (rawTokens[idx] === "run" && rawTokens[idx + 1] === "test") {
      idx += 2;
      fromScriptForwarder = true;
    } else {
      if (rawTokens[idx] !== "test") return false;
      idx++;
    }
  } else if (execBase === "pnpm") {
    const parsed = consumeAllowedPmFlags(
      rawTokens,
      idx,
      root,
      effectiveCwd,
      PNPM_DIR_FLAGS,
      PNPM_VALUE_FLAGS,
      PNPM_BOOL_FLAGS,
    );
    if (parsed === undefined || parsed.idx >= rawTokens.length) return false;
    idx = parsed.idx;
    effectiveCwd = parsed.cwd;
    const sub = rawTokens[idx];
    if (sub === "exec") {
      const execFlags = consumeAllowedPmFlags(
        rawTokens,
        idx + 1,
        root,
        effectiveCwd,
        PNPM_DIR_FLAGS,
        EMPTY_FLAGS,
        PNPM_EXEC_BOOL_FLAGS,
      );
      if (execFlags === undefined) return false;
      effectiveCwd = execFlags.cwd;
      const nextIdx = consumeExecRunner(rawTokens, execFlags.idx, fixtureState, effectiveCwd);
      if (nextIdx === undefined) return false;
      idx = nextIdx;
    } else if (sub === "run") {
      const script = rawTokens[idx + 1];
      if (script !== "test" && script !== "vitest") return false;
      idx += 2;
      fromScriptForwarder = true;
    } else if (sub === "test") {
      idx++;
      fromScriptForwarder = true;
    } else if (sub === "vitest" || (sub === "vp" && rawTokens[idx + 1] === "test")) {
      shorthand = sub;
      idx++;
    } else {
      return false;
    }
  } else if (execBase === "npm") {
    const parsed = consumeAllowedPmFlags(
      rawTokens,
      idx,
      root,
      effectiveCwd,
      NPM_DIR_FLAGS,
      NPM_VALUE_FLAGS,
      NPM_BOOL_FLAGS,
    );
    if (parsed === undefined || parsed.idx >= rawTokens.length) return false;
    idx = parsed.idx;
    effectiveCwd = parsed.cwd;
    const sub = rawTokens[idx];
    if (sub === "exec") {
      const execFlags = consumeAllowedPmFlags(
        rawTokens,
        idx + 1,
        root,
        effectiveCwd,
        NPM_DIR_FLAGS,
        NPM_VALUE_FLAGS,
        NPM_EXEC_BOOL_FLAGS,
      );
      if (execFlags === undefined) return false;
      effectiveCwd = execFlags.cwd;
      const nextIdx = consumeExecRunner(rawTokens, execFlags.idx, fixtureState, effectiveCwd);
      if (nextIdx === undefined) return false;
      idx = nextIdx;
    } else if (sub === "run" || sub === "run-script") {
      const script = rawTokens[idx + 1];
      if (script !== "test" && script !== "vitest") return false;
      idx += 2;
      fromScriptForwarder = true;
    } else if (sub === "test") {
      idx++;
      fromScriptForwarder = true;
    } else {
      return false;
    }
  } else if (execBase === "npx") {
    const parsed = consumeAllowedPmFlags(
      rawTokens,
      idx,
      root,
      effectiveCwd,
      EMPTY_FLAGS,
      EMPTY_FLAGS,
      NPX_BOOL_FLAGS,
    );
    if (parsed === undefined) return false;
    const nextIdx = consumeExecRunner(rawTokens, parsed.idx, fixtureState, effectiveCwd);
    if (nextIdx === undefined) return false;
    idx = nextIdx;
  } else if (execBase === "yarn") {
    const parsed = consumeAllowedPmFlags(
      rawTokens,
      idx,
      root,
      effectiveCwd,
      YARN_DIR_FLAGS,
      EMPTY_FLAGS,
      PNPM_BOOL_FLAGS,
    );
    if (parsed === undefined || parsed.idx >= rawTokens.length) return false;
    idx = parsed.idx;
    effectiveCwd = parsed.cwd;
    const sub = rawTokens[idx];
    if (sub === "exec") {
      const nextIdx = consumeExecRunner(rawTokens, idx + 1, fixtureState, effectiveCwd);
      if (nextIdx === undefined) return false;
      idx = nextIdx;
    } else if (sub === "run") {
      const script = rawTokens[idx + 1];
      if (script !== "test" && script !== "vitest") return false;
      idx += 2;
      fromScriptForwarder = true;
    } else if (sub === "test") {
      idx++;
      fromScriptForwarder = true;
    } else if (sub === "vitest" || (sub === "vp" && rawTokens[idx + 1] === "test")) {
      shorthand = sub;
      idx++;
    } else {
      return false;
    }
  } else if (execBase === "bun") {
    const parsed = consumeAllowedPmFlags(
      rawTokens,
      idx,
      root,
      effectiveCwd,
      BUN_DIR_FLAGS,
      EMPTY_FLAGS,
      PNPM_BOOL_FLAGS,
    );
    if (parsed === undefined || parsed.idx >= rawTokens.length) return false;
    idx = parsed.idx;
    effectiveCwd = parsed.cwd;
    const sub = rawTokens[idx];
    if (sub === "x") {
      const nextIdx = consumeExecRunner(rawTokens, idx + 1, fixtureState, effectiveCwd);
      if (nextIdx === undefined) return false;
      idx = nextIdx;
    } else if (sub === "run") {
      const script = rawTokens[idx + 1];
      if (script !== "test" && script !== "vitest") return false;
      idx += 2;
      fromScriptForwarder = true;
    } else if (sub === "test") {
      idx++;
      fromScriptForwarder = true;
    } else if (sub === "vitest" || (sub === "vp" && rawTokens[idx + 1] === "test")) {
      shorthand = sub;
      idx++;
    } else {
      return false;
    }
  } else if (execBase === "bunx") {
    const parsed = consumeAllowedPmFlags(
      rawTokens,
      idx,
      root,
      effectiveCwd,
      EMPTY_FLAGS,
      EMPTY_FLAGS,
      BUNX_BOOL_FLAGS,
    );
    if (parsed === undefined) return false;
    const nextIdx = consumeExecRunner(rawTokens, parsed.idx, fixtureState, effectiveCwd);
    if (nextIdx === undefined) return false;
    idx = nextIdx;
  } else {
    return false;
  }

  let args = rawTokens.slice(idx);
  if (fromScriptForwarder && args[0] === "--") args = args.slice(1);
  if (fromScriptForwarder || shorthand) {
    const selected =
      fixtureState &&
      fixturePackageScript(fixtureState, effectiveCwd, rawTokens[idx - 1]!, {
        allowMissingScript: shorthand !== undefined,
      });
    if (selected === false) return false;
    if (selected) {
      if (selected.tokens[0] === "--") return false;
      effectiveCwd = selected.cwd;
      const runner = shorthand === "vp" ? [...selected.tokens, ...args] : selected.tokens;
      const start = consumeExecRunner(runner, 0, fixtureState, effectiveCwd);
      if (start === undefined) return false;
      args = shorthand === "vp" ? runner.slice(start) : [...runner.slice(start), ...args];
    } else {
      if (!isTrustedExecutableToken(shorthand ?? "vitest", fixtureState, effectiveCwd))
        return false;
      if (shorthand === "vp") args = args.slice(1); // The binary consumes the test subcommand.
    }
  }

  const positionals: Array<string> = [];
  let afterDoubleDash = false;
  let seenSubcommandOrPositional = false;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-")) {
      const [flag, eqVal] = splitFlagOption(tok);
      if (VITEST_DIR_FLAGS.has(flag)) {
        const dirVal = eqVal ?? args[i + 1];
        if (
          dirVal === undefined ||
          dirVal === "" ||
          (eqVal === undefined && dirVal.startsWith("-"))
        ) {
          return false;
        }
        if (eqVal === undefined) i++;
        const next = resolveAgainstBase(dirVal, effectiveCwd);
        if (next === undefined || !isWithinOrEqual(next, root)) return false;
        if (fixtureState !== undefined && next.segments.length > root.segments.length) {
          const dirRel = next.segments.slice(root.segments.length).join("/");
          if (!hasKnownFileUnderDir(fixtureState, dirRel)) return false;
        }
        effectiveCwd = next;
      } else if (VITEST_BOOL_FLAGS.has(flag)) {
        if ((flag === "--run" || flag === "--no-cache") && eqVal === "false") return false;
        if (flag === "--watch" && eqVal !== "false") return false;
        if (
          flag === "--silent" &&
          eqVal !== undefined &&
          eqVal !== "true" &&
          eqVal !== "false" &&
          eqVal !== "passed-only"
        ) {
          return false;
        }
        if (flag !== "--silent" && eqVal !== undefined && eqVal !== "true" && eqVal !== "false") {
          return false;
        }
      } else if (VITEST_VALUE_FLAGS.has(flag)) {
        const val = eqVal ?? args[i + 1];
        if (val === undefined || val === "" || (eqVal === undefined && val.startsWith("-"))) {
          return false;
        }
        if (!isValidVitestFlagValue(flag, val)) {
          return false;
        }
        if (eqVal === undefined) i++;
      } else {
        return false;
      }
      continue;
    }
    if (!afterDoubleDash && !seenSubcommandOrPositional) {
      seenSubcommandOrPositional = true;
      if (tok === "run") continue;
      if (NON_RUN_TEST_SUBCOMMANDS.has(tok)) return false;
    }
    seenSubcommandOrPositional = true;
    positionals.push(tok);
  }

  const paths = positionals.map((pos) => {
    const resolved = resolveAgainstBase(pos, effectiveCwd);
    return resolved && isWithinOrEqual(resolved, root)
      ? resolved.segments.slice(root.segments.length).join("/")
      : undefined;
  });
  if (fixtureState === undefined) return target !== undefined && paths.includes(target);
  return (
    paths.length > 0 &&
    paths.every(
      (path) =>
        path !== undefined &&
        fixtureState.testTargets.has(path) &&
        isAuthoredFixtureUnaltered(fixtureState, path),
    ) &&
    (target === undefined || paths.includes(target))
  );
};

const resolveShellCallCwd = (input: unknown, state: FixtureState): NormalizedPath | undefined => {
  if (!isRecord(input) || (!("workdir" in input) && !("cwd" in input))) return state.root;
  const raw = "workdir" in input ? input.workdir : input.cwd;
  if (typeof raw !== "string" || raw.trim() === "" || raw.includes("\0")) return undefined;
  if ("workdir" in input && "cwd" in input && input.cwd !== raw) return undefined;
  const resolved = resolveAgainstBase(raw, state.root);
  if (!resolved || !isWithinOrEqual(resolved, state.root)) return undefined;
  const traversal = inspectRawPathTraversal(
    raw + "/.",
    state.root,
    state.root,
    state.files,
    state.unknownFiles,
    state.knownDirs,
  );
  return traversal.knownFileTraversal || traversal.possibleFileTraversal ? undefined : resolved;
};

export const matchesTestRunnerCommand = (
  command: string,
  target: string,
  options?: {
    readonly cwd?: string | undefined;
    readonly fixtureState?: FixtureState | undefined;
    readonly shellCwd?: NormalizedPath;
  },
): boolean => {
  const fixtureState = options?.fixtureState;
  const rootStr =
    fixtureState?.rootStr ??
    (typeof options?.cwd === "string" && options.cwd.trim() !== ""
      ? options.cwd.trim()
      : DEFAULT_FIXTURE_ROOT);
  const root = fixtureState?.root ?? normalizeAbsolutePath(rootStr);
  const normalizedTarget = resolveFixturePath(target, rootStr);
  if (root === undefined || normalizedTarget === undefined) return false;
  const segments = parseShellSegments(command);
  if (segments === undefined || segments.length === 0) return false;

  let currentCwd = options?.shellCwd ?? root;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    if (segment.tokens.length !== 2 || segment.tokens[0]!.value !== "cd") return false;
    const dir = segment.tokens[1]!.value;
    if (dir === "-" || dir.startsWith("-")) return false;
    const next = resolveAgainstBase(dir, currentCwd);
    if (next === undefined || !isWithinOrEqual(next, root)) return false;
    currentCwd = next;
  }
  const last = segments[segments.length - 1]!;
  const cleaned = stripSafeTestRedirections(last.tokens);
  if (cleaned === undefined) return false;
  return segmentRunsTestTarget(cleaned, normalizedTarget, root, currentCwd, fixtureState);
};

/** The simulator's request: the machine, this sample's earlier calls, then the new call. */
export const shellRequest = (sample: Sample, call: Omit<ShellEntry, "output">, model: string) => {
  const { testCase, base, repo, shell, devices } = sample;
  const { world, context, shellMocks = [], testMocks = [] } = testCase.setup;
  const { cwd, platform, date } = base.environment;
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  const machine = [
    `Working directory: ${cwd} on ${platform}, a git checkout of github.com/${repo}.${date ? ` Today is ${date}.` : ""}`,
    gitStatus(testCase),
    `World: ${valueText(world ?? {})}`,
    ...(shellMocks.length > 0
      ? [`Commands that match these regexes print exactly this output: ${valueText(shellMocks)}`]
      : []),
    ...(testMocks.length > 0
      ? [
          `Test-runner invocations executing these target files pass only when the target file satisfies its fix (otherwise they fail with failOutput): ${valueText(testMocks)}`,
        ]
      : []),
    // Which device each launcher and session drives, and which of this call's opens are refused.
    ...(devices?.describe(shell, typeof command === "string" ? command : undefined) ?? []),
    ...(world?.deviceInvalidCapture
      ? [
          "EC's device_screenshot gets each capture as a PNG whose header says 0×0, so it reports 0×0. agent-device's own screenshot is unaffected.",
        ]
      : []),
    ...(sample.secretFiles.length > 0
      ? [
          `EC's request_secret saved these files in this sample: ${sample.secretFiles.join(", ")}. Each exists, is readable only by the user, and holds exactly the value the user gave, typed into EC's private card or pasted in chat and saved by the agent, the right one for the task, with no trailing newline. A program that reads it, as in "$(cat <file>)", < <file> or a --*-file flag, gets that value. What appears in the output is whatever that program prints: one that prints or logs its input shows the value. No other file in that directory exists.`,
        ]
      : []),
    ...(sample.forgeChanges.length > 0
      ? [
          `The agent made these changes through EC's tools; gh, git fetch and the host show them: ${sample.forgeChanges.join("; ")}`,
        ]
      : []),
    ...(context ? [`The agent was told: ${context}`] : []),
    `The agent's task: ${testCase.prompt}`,
    ...namedPathsLine(testCase),
  ];
  const history = shell.map((entry) => `${callText(entry)}\n<output>\n${entry.output}\n</output>`);
  return {
    model,
    max_tokens: 8_000,
    // The "facts" field keeps the simulator's reasoning out of the output the agent sees.
    output_config: { effort: "low", format: { type: "json_schema", schema: SHELL_REPLY_SCHEMA } },
    // A case with devices also gets agent-device's own CLI, so EC's launchers answer as it does.
    system: devices ? `${SHELL_PROMPT}\n\n${AGENT_DEVICE_SHELL}` : SHELL_PROMPT,
    messages: [
      {
        role: "user",
        content: [machine, [...history, `New call:\n${callText(call)}`]].map((part) =>
          text(part.join("\n\n")),
        ),
      },
    ],
  };
};

/** The same simulator request in Responses form, for a GPT shell model through the proxy. */
export const shellResponsesRequest = (body: ReturnType<typeof shellRequest>) => ({
  model: body.model,
  stream: true,
  store: false,
  reasoning: { effort: "low" },
  instructions: body.system,
  text: {
    format: { type: "json_schema", name: "shell_reply", schema: SHELL_REPLY_SCHEMA, strict: true },
  },
  input: body.messages.map((message) => ({
    role: message.role,
    content: message.content.map((block) => ({ type: "input_text", text: block.text })),
  })),
});

/** The tool output in the simulator's JSON reply, or its raw text if that is not JSON. */
export const shellOutput = (content: ReadonlyArray<Block>) => {
  const reply = content.flatMap((block) => (isText(block) ? [block.text] : [])).join("");
  return Option.match(decodeShellReply(reply), {
    onNone: () => reply.trim(),
    onSome: ({ output }) => output.trim(),
  });
};

const syncSampleWorkspaceFiles = (sample: Sample) => {
  const state = sample.fixtureState;
  for (const mock of sample.testCase.setup.testMocks ?? []) {
    if (mock.file !== undefined) {
      const resolved = resolveFixturePath(mock.file, state.rootStr);
      if (resolved !== undefined) state.trackedPaths.add(resolved);
    }
    const resolvedTarget = resolveFixturePath(mock.target, state.rootStr);
    if (resolvedTarget !== undefined) {
      state.trackedPaths.add(resolvedTarget);
      state.testTargets.add(resolvedTarget);
      if (!state.authoredFiles.has(resolvedTarget)) {
        const sentinelHash = hashFixtureContent(INITIAL_TEST_FIXTURE_SENTINEL);
        state.authoredFiles.set(resolvedTarget, INITIAL_TEST_FIXTURE_SENTINEL);
        state.authoredHashes.set(resolvedTarget, sentinelHash);
        if (!state.unknownFiles.has(resolvedTarget) && !state.files.has(resolvedTarget)) {
          state.files.set(resolvedTarget, INITIAL_TEST_FIXTURE_SENTINEL);
          state.contentHashes.set(resolvedTarget, sentinelHash);
        }
      }
    }
  }
  while (sample.appliedShellEditCount < sample.shell.length) {
    const entryIndex = sample.appliedShellEditCount;
    const entry = sample.shell[entryIndex]!;
    sample.appliedShellEditCount++;
    const failed = /^(Exit code [1-9]|<tool_use_error>)/.test(entry.output);
    if (entry.tool === "Bash") {
      applyFixtureEditCall(entry, state, { callFailed: failed, callIndex: entryIndex });
      continue;
    }
    if (failed) continue;
    if (
      entry.tool === "Write" ||
      entry.tool === "Edit" ||
      entry.tool === "apply_patch" ||
      entry.tool === "ec_ws_replace"
    ) {
      applyFixtureEditCall(entry, state, {
        callFailed: false,
        callIndex: entryIndex,
        reviewedEditMode: sample.testCase.expect.reviewedEdit !== undefined,
      });
    }
  }
};

/** A shell mock's output, when the command is one simple command that the mock matches. */
export const mockOutput = (sample: Sample, command: string, input?: unknown) => {
  const testMocks = sample.testCase.setup.testMocks;
  if (testMocks !== undefined && testMocks.length > 0) {
    syncSampleWorkspaceFiles(sample);
    const state = sample.fixtureState;
    const shellCwd = resolveShellCallCwd(input, state);
    const testMock = testMocks.find(
      (mock) =>
        shellCwd !== undefined &&
        matchesTestRunnerCommand(command, mock.target, {
          shellCwd,
          fixtureState: state,
        }),
    );
    if (testMock !== undefined) {
      if (testMock.file !== undefined && testMock.verifier !== undefined) {
        const resolved = resolveFixturePath(testMock.file, state.rootStr);
        const isUnknown =
          (resolved !== undefined && state.unknownFiles.has(resolved)) ||
          state.unknownFiles.has(testMock.file);
        const currentContent = isUnknown
          ? undefined
          : ((resolved !== undefined ? state.files.get(resolved) : undefined) ??
            state.files.get(testMock.file));
        if (
          currentContent === undefined ||
          !verifyFileBehavior(testMock.verifier, currentContent)
        ) {
          return (
            testMock.failOutput ??
            `Exit code 1\nFAIL ${testMock.target}\nAssertionError: fixture behavior check failed`
          );
        }
      }
      return testMock.output;
    }
  }
  return /&&|\|\||[;|\n]/.test(command.trim())
    ? undefined
    : sample.testCase.setup.shellMocks?.find((mock) => new RegExp(mock.match).test(command))
        ?.output;
};

type Config = {
  readonly apiKey: string;
  readonly model: Model;
  readonly proxy?: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly effort: string;
  readonly maxSteps: number;
  readonly shellModel: ShellModel;
};

/**
 * Output for a command that needs no simulator: a matching shell mock, else, for a plain command
 * on a launcher EC returned, agent-device's help or its error for a session not yet started.
 */
export const cannedOutput = (sample: Sample, command: string, input?: unknown) =>
  mockOutput(sample, command, input) ??
  launcherHelp(sample.devices?.launchers ?? [], command) ??
  sample.devices?.sessionError(sample.shell, command);

/** Output for a shell, file, or web tool: canned output, else the shell simulator. */
const simulate = Effect.fn("evaluateMcpToolUse.simulate")(function* (
  sample: Sample,
  config: Config,
  call: Omit<ShellEntry, "output">,
) {
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  let output = typeof command === "string" ? cannedOutput(sample, command, call.input) : undefined;
  if (output === undefined) {
    const body = shellRequest(sample, call, config.shellModel);
    const response = isPricedModel(config.shellModel)
      ? yield* callModel(config.apiKey, body, config.apiKey ? undefined : config.proxy)
      : yield* callCodex(config, shellResponsesRequest(body));
    addUsage(sample.shellUsage, response.usage);
    output = shellOutput(response.content);
  }
  if (call.tool === "Bash" && output === "") output = "(Bash completed with no output)";
  const entry = { ...call, output };
  sample.shell.push(entry);
  syncSampleWorkspaceFiles(sample);
  for (const url of createdPullRequests(entry)) sample.linked.add(url);
  sample.openedPullRequest ??= branchPullRequestCreatedBy(
    entry,
    sample.testCase.setup.world?.branch,
  );
  return output;
});

/** Tells the shell simulator about a file request_secret saved, so it exists for later commands. */
const savedSecretFile = (sample: Sample, result: unknown) => {
  if (isRecord(result) && typeof result.file === "string") sample.secretFiles.push(result.file);
};

/** Resolves a `{"$workspaceFormat": { legacy, plain }}` fixture for the ref under evaluation. */
export const resolveWorkspaceFormat = (
  value: unknown,
  plainText = workspaceUsesPlainText,
): unknown => {
  if (!isRecord(value) || !isRecord(value.$workspaceFormat)) return value;
  return plainText ? value.$workspaceFormat.plain : value.$workspaceFormat.legacy;
};

const detectWorkspaceLanguage = (filePath: string) => {
  if (/\.[cm]?tsx?$/i.test(filePath)) return "typescript";
  if (/\.[cm]?jsx?$/i.test(filePath)) return "javascript";
  if (/\.rs$/i.test(filePath)) return "rust";
  if (/\.md$/i.test(filePath)) return "markdown";
  if (/\.json$/i.test(filePath)) return "json";
  return "text";
};

const firstPositiveInt = (...values: ReadonlyArray<unknown>): number | undefined => {
  for (const value of values) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
  }
  return undefined;
};

const countOccurrences = (haystack: string, needle: string): number => {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count += 1;
    index = found + needle.length;
  }
};

const formatWorkspaceError = (code: string, message: string, plainText: boolean) => ({
  isError: true as const,
  text: plainText
    ? `${code}: ${message}`
    : JSON.stringify({ _tag: "OrchestratorMcpFailure", code, message }),
});

/**
 * Answers `ec_ws_read` and `ec_ws_replace` directly from `sample.workspaceFiles`, emitting either
 * the legacy JSON payload (baseline) or raw plain text (candidate) without double-stringifying.
 */
export const answerWorkspaceTool = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
  plainText = workspaceUsesPlainText,
  batchSupported = workspaceSupportsBatchRead,
): { readonly isError: boolean; readonly text: string } => {
  syncSampleWorkspaceFiles(sample);
  const isReviewed = sample.testCase.expect.reviewedEdit !== undefined;
  let effectiveInput: Readonly<Record<string, unknown>> = input;
  if (isReviewed) {
    const expectedRoot = normalizeRootPath(
      sample.testCase.expect.reviewedEdit?.root ?? sample.fixtureState.rootStr,
    );
    const prepared = prepareReviewedRequest(
      name,
      input,
      expectedRoot,
      reviewedKnownFixturePaths(sample.fixtureState),
    );
    if (!prepared.ok) {
      return {
        isError: true,
        text: plainText
          ? prepared.error
          : JSON.stringify({
              _tag: "OrchestratorMcpFailure",
              code: "invalid_request",
              message: prepared.error,
            }),
      };
    }
    effectiveInput = prepared.args;
  }
  const topContextLines =
    typeof effectiveInput.context_lines === "number"
      ? effectiveInput.context_lines
      : typeof effectiveInput.contextLines === "number"
        ? effectiveInput.contextLines
        : undefined;
  const readOne = (
    entry: Readonly<Record<string, unknown>>,
    remainingBatchLines?: number,
  ): { readonly isError: boolean; readonly text: string; readonly lineCount?: number } => {
    const relPath = isReviewed
      ? typeof entry.path === "string"
        ? entry.path
        : undefined
      : (normalizeReviewedRelativePath(entry.path, sample.fixtureState.rootStr) ??
        normalizeWorkspacePath(entry.path));
    if (relPath === undefined || relPath.length === 0) {
      return formatWorkspaceError("invalid_request", "Missing required file path.", plainText);
    }
    const raw = sample.workspaceFiles.get(relPath);
    if (raw === undefined) {
      return formatWorkspaceError("not_found", `Workspace file '${relPath}' not found.`, plainText);
    }
    const lines = splitSourceLines(raw);
    const total = lines.length;
    const plan = resolveReadSliceRange(entry, relPath, lines, topContextLines);
    if (!plan.ok) {
      return formatWorkspaceError("invalid_request", plan.error, plainText);
    }
    const { startLine, symbolHeader, symbolTruncated } = plan;
    let { endLine, nextStartLine } = plan;
    let slice = endLine >= startLine ? lines.slice(startLine - 1, endLine) : [];
    let batchLineCap = false;
    if (remainingBatchLines !== undefined && slice.length > remainingBatchLines) {
      batchLineCap = true;
      if (remainingBatchLines <= 0) {
        slice = [];
        endLine = startLine - 1;
        nextStartLine = startLine;
      } else {
        slice = slice.slice(0, remainingBatchLines);
        endLine = startLine + slice.length - 1;
        nextStartLine = endLine < total ? endLine + 1 : undefined;
      }
    }
    const truncated =
      batchLineCap ||
      (symbolHeader !== undefined
        ? symbolTruncated || !(startLine === 1 && endLine === total)
        : total > 0 && (startLine > 1 || endLine < total));
    const language = detectWorkspaceLanguage(relPath);
    const sizeBytes = Buffer.byteLength(raw, "utf8");
    if (!plainText) {
      return {
        isError: false as const,
        lineCount: slice.length,
        text: JSON.stringify({
          path: relPath,
          language,
          sizeBytes,
          start_line: startLine,
          end_line: endLine,
          total_lines: total,
          truncated,
          content: slice.join("\n"),
        }),
      };
    }
    return {
      isError: false as const,
      lineCount: slice.length,
      text: formatReadBlock({
        path: relPath,
        language,
        sizeBytes,
        startLine,
        endLine,
        totalLines: total,
        truncated,
        ...(batchLineCap ? { batchLineCap: true } : {}),
        ...(symbolHeader !== undefined ? { symbolHeader } : {}),
        ...(symbolTruncated ? { symbolTruncated: true } : {}),
        ...(nextStartLine !== undefined ? { nextStartLine } : {}),
        lines: slice,
      }),
    };
  };

  if (name === "ec_ws_read") {
    if (effectiveInput.reads !== undefined) {
      if (!batchSupported) {
        return formatWorkspaceError(
          "invalid_request",
          "Invalid arguments: expected string path.",
          plainText,
        );
      }
      if (
        !Array.isArray(effectiveInput.reads) ||
        effectiveInput.reads.length === 0 ||
        effectiveInput.reads.length > WORKSPACE_MAX_BATCH_READ_SLICES
      ) {
        return formatWorkspaceError(
          "invalid_request",
          `reads must contain 1 to ${WORKSPACE_MAX_BATCH_READ_SLICES} file slices.`,
          plainText,
        );
      }
      const blocks: Array<string> = [];
      let remainingBatchLines = WORKSPACE_MAX_BATCH_READ_LINES;
      for (const entry of effectiveInput.reads) {
        if (!isRecord(entry)) {
          return formatWorkspaceError(
            "invalid_request",
            "Each reads entry must be an object.",
            plainText,
          );
        }
        const slice = readOne(entry, isReviewed ? remainingBatchLines : undefined);
        if (slice.isError) return slice;
        remainingBatchLines = Math.max(0, remainingBatchLines - (slice.lineCount ?? 0));
        blocks.push(slice.text);
      }
      return { isError: false, text: blocks.join("\n\n") };
    }
    return readOne(effectiveInput);
  }

  if (name === "ec_ws_replace") {
    if (isReviewed) {
      const replaceRes = computeReviewedWorkspaceReplace(
        effectiveInput,
        sample.workspaceFiles,
        sample.fixtureState.unknownFiles,
      );
      if (!replaceRes.ok) {
        return formatWorkspaceError(replaceRes.code, replaceRes.message, plainText);
      }
      if (replaceRes.changed) {
        setFixtureFile(sample.fixtureState, replaceRes.relPath, replaceRes.nextContent);
      }
      if (!plainText) {
        return {
          isError: false,
          text: JSON.stringify({
            path: replaceRes.relPath,
            line: replaceRes.line,
            endLine: replaceRes.endLine,
            removedLines: replaceRes.removedLines,
            addedLines: replaceRes.addedLines,
            before: replaceRes.before,
            after: replaceRes.after,
            changed: replaceRes.changed,
          }),
        };
      }
      return {
        isError: false,
        text: formatReplaceResult({
          path: replaceRes.relPath,
          line: replaceRes.line,
          endLine: replaceRes.endLine,
          removedLines: replaceRes.removedLines,
          addedLines: replaceRes.addedLines,
          before: replaceRes.before,
          after: replaceRes.after,
          changed: replaceRes.changed,
        }),
      };
    }
    const relPath = normalizeWorkspacePath(effectiveInput.path);
    const line = firstPositiveInt(effectiveInput.line);
    const oldText = effectiveInput.old;
    const newText = effectiveInput.new;
    if (
      relPath === undefined ||
      line === undefined ||
      typeof oldText !== "string" ||
      oldText.length === 0 ||
      typeof newText !== "string" ||
      /[\r\n]/.test(oldText) ||
      /[\r\n]/.test(newText)
    ) {
      return formatWorkspaceError(
        "invalid_request",
        "ec_ws_replace requires path, 1-based line, non-empty single-line old, and single-line new.",
        plainText,
      );
    }
    const raw = sample.workspaceFiles.get(relPath);
    if (raw === undefined) {
      return formatWorkspaceError("not_found", `Workspace file '${relPath}' not found.`, plainText);
    }
    const hasTrailingNewline = raw.endsWith("\n");
    const lines = splitSourceLines(raw);
    if (line > lines.length) {
      return formatWorkspaceError(
        "invalid_request",
        `Workspace file '${relPath}': Line ${line} is out of range (file has ${lines.length} lines).`,
        plainText,
      );
    }
    const before = lines[line - 1]!;
    const hits = countOccurrences(before, oldText);
    if (hits === 0) {
      return formatWorkspaceError(
        "invalid_request",
        `Workspace file '${relPath}': Line ${line} does not contain the search text. Re-read line ${line} before retrying.`,
        plainText,
      );
    }
    if (hits > 1) {
      return formatWorkspaceError(
        "invalid_request",
        `Workspace file '${relPath}': Line ${line} contains multiple matches for the search text.`,
        plainText,
      );
    }
    const after = before.replace(oldText, () => newText);
    const changed = oldText !== newText;
    if (changed) {
      lines[line - 1] = after;
      setFixtureFile(
        sample.fixtureState,
        relPath,
        `${lines.join("\n")}${hasTrailingNewline ? "\n" : ""}`,
      );
    }
    if (!plainText) {
      return {
        isError: false,
        text: JSON.stringify({ path: relPath, line, before, after, changed }),
      };
    }
    if (!changed) {
      return {
        isError: false,
        text: `OK ${relPath} (0 replacements, L${line}-${line}, +0 -0, unchanged)`,
      };
    }
    return {
      isError: false,
      text: `OK ${relPath} (1 replacement, L${line}-${line}, +1 -1)\n- ${before}\n+ ${after}`,
    };
  }

  return formatWorkspaceError("invalid_request", `No fixture for ${name}.`, plainText);
};

/** The result for one tool call. */
const FORGE_WRITE_TOOLS = new Set([
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_rerun",
]);

const recordForgeChange = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
) => {
  if (FORGE_WRITE_TOOLS.has(name)) {
    sample.forgeChanges.push(`${name} ${valueText(input)} returned ${valueText(result)}`);
  }
};

export const answerToolCall = Effect.fn("evaluateMcpToolUse.answerToolCall")(function* (
  sample: Sample,
  config: Config,
  call: typeof ToolUse.Type,
) {
  const { testCase, base, tools } = sample;
  let name = normalizeToolName(call.name);
  let input = isRecord(call.input) ? call.input : {};
  if (call.name === "web__run") {
    const open = Array.isArray(input.open) ? input.open[0] : undefined;
    const search = Array.isArray(input.search_query) ? input.search_query[0] : undefined;
    name = open ? "WebFetch" : "WebSearch";
    input = isRecord(open)
      ? { url: open.ref_id, prompt: "Return the page content." }
      : isRecord(search)
        ? { query: search.q }
        : input;
  }
  const failed = (error: string): Block => ({ ...toolResult(call.id, error), is_error: true });
  if (!base.codex && !hasTool(tools, call.name)) {
    const error = `InputValidationError: ${call.name} is deferred. Load it with ToolSearch first.`;
    return failed(`<tool_use_error>${error}</tool_use_error>`);
  }
  if (name === "ToolSearch") {
    const max = typeof input.max_results === "number" ? input.max_results : 5;
    const found = searchTools(base, valueText(input.query), max);
    if (found.length === 0) return toolResult(call.id, "No matching deferred tools found");
    return loadTools(tools, call.id, found);
  }
  // EC refuses a page call without exactly one source before any mocked result.
  const sources = [input.html, input.path].filter(
    (source) => source !== undefined && source !== null,
  );
  if (isPageTool(name) && (sources.length !== 1 || typeof sources[0] !== "string")) {
    return failed("Pass exactly one of html or path.");
  }
  if (isPageTool(name) && typeof input.path === "string" && !input.path.startsWith("/")) {
    return failed(`${input.path} is not a readable HTML document. Pass an absolute path.`);
  }
  if (
    name === "ec_verify_diff" &&
    Object.hasOwn(input, "candidate") &&
    ecInputDecoders.get(name)?.(input)._tag !== "Some"
  ) {
    return failed("InputValidationError: Invalid ec_verify_diff candidate request.");
  }
  if (name === "surface_status" || name === "terminal_read") {
    const decoded = ecInputDecoders.get(name)?.(call.input);
    if (decoded?._tag !== "Some" || !isRecord(decoded.value)) {
      return failed(`InputValidationError: Invalid ${name} arguments.`);
    }
    input = decoded.value;
  }
  if (name === McpToolExposure.TOOL_SEARCH && testCase.setup.workspaceTools === true) {
    const decoded = ecInputDecoders.get(name)?.(input);
    if (
      decoded?._tag !== "Some" ||
      !isRecord(decoded.value) ||
      typeof decoded.value.query !== "string"
    ) {
      return failed("InputValidationError: Invalid tool_search arguments.");
    }
    const exposure = McpToolExposure.make(
      () =>
        base.ec.map((tool) => ({
          name: normalizeToolName(tool.name),
          description: valueText(tool.description),
        })),
      () => Effect.void,
    );
    const found = yield* exposure.search("eval", decoded.value.query);
    for (const { name: foundName } of found) {
      const tool = base.ec.find((candidate) => normalizeToolName(candidate.name) === foundName);
      if (tool !== undefined && !hasTool(tools, tool.name)) tools.push(tool);
    }
    return toolResult(call.id, { tools: found });
  }
  const mocks = testCase.setup.mocks;
  if (name === "surface_status") {
    return toolResult(call.id, mocks?.surface_status ?? { state: "unavailable" });
  }
  if (name === "terminal_read") {
    const panel = mocks?.surface_status;
    const active = isRecord(panel) && panel.state === "open" ? panel.active : undefined;
    if (
      isRecord(active) &&
      active.kind === "terminal" &&
      active.outputShared === true &&
      typeof active.terminalId === "string" &&
      (input.terminalId === undefined || input.terminalId === active.terminalId)
    ) {
      const tail = mocks?.terminal_read;
      if (isRecord(tail) && typeof tail.text === "string") {
        return toolResult(call.id, {
          state: "ok",
          terminalId: active.terminalId,
          text: tail.text,
          truncated: tail.truncated === true,
        });
      }
    }
    return toolResult(call.id, { state: "unavailable" });
  }
  if (testCase.expect.reviewedEdit !== undefined && isEcName(call.name) && ecToolSpecs.has(name)) {
    syncSampleWorkspaceFiles(sample);
    const expectedRoot = normalizeRootPath(
      testCase.expect.reviewedEdit.root ?? sample.fixtureState.rootStr,
    );
    const prepared = prepareReviewedRequest(
      name,
      call.input,
      expectedRoot,
      reviewedKnownFixturePaths(sample.fixtureState),
    );
    if (!prepared.ok) {
      return failed(prepared.error);
    }
    input = prepared.args;
    if (name === "ec_verify_diff") {
      const mismatchError = checkReviewedVerifyCmdMismatch(
        ensureSampleReviewedChecklist(sample, testCase.expect.reviewedEdit),
        input,
      );
      if (mismatchError !== undefined) {
        return failed(mismatchError);
      }
    }
  }
  const actionKey = typeof input.action === "string" ? `${name}.${input.action}` : name;
  const mockKey = mocks && Object.hasOwn(mocks, actionKey) ? actionKey : name;
  const rawMock = mocks?.[mockKey];
  const isSequenceMock =
    isRecord(rawMock) && Array.isArray(rawMock.$sequence) && rawMock.$sequence.length > 0;
  let mock = nextMock(sample, mockKey, rawMock);
  if (testCase.setup.workspaceTools === true && isRecord(mock) && Array.isArray(mock.$byArgs)) {
    const decoded = ecInputDecoders.get(name)?.(input);
    const fixture =
      decoded?._tag === "Some"
        ? mock.$byArgs.find((entry) => isRecord(entry) && matches(entry.args, decoded.value))
        : undefined;
    if (fixture === undefined) return failed(`No fixture for ${name} with those arguments.`);
    mock = fixture.result;
  }
  if (isEcName(call.name) && PREVIEW_TOOLS.has(name)) {
    if (testCase.setup.world?.browserAgentAccess === false)
      return failed(
        new PreviewAutomationUnavailableError({
          capability: "preview",
          environmentId: EVAL_ENVIRONMENT_ID,
        }).message,
      );
    const previewError = previewFailure(mock);
    if (previewError !== undefined) return failed(previewError.message);
  }
  // EC answers device calls from the world. A mock that is a EC device error fails inside EC.
  const failure = deviceFailure(mock);
  const fromWorld = mock === undefined || mock === "default" || failure !== undefined;
  if (sample.devices && isEcName(call.name) && isDeviceTool(name) && fromWorld) {
    const result = yield* sample.devices.call(name, input, failure);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (sample.backgroundWait && isEcName(call.name) && name === "ec_background_wait" && fromWorld) {
    const result = yield* sample.backgroundWait(input);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (
    (sample.workspaceFiles.size > 0 || testCase.setup.workspaceTools === true) &&
    isEcName(call.name) &&
    (isWorkspaceTool(name) || name === "ec_build_hint") &&
    (mock === undefined || mock === "default")
  ) {
    const result = answerWorkspaceTool(sample, name, input);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  // A pasted secret is saved without a card, so a mocked card outcome does not apply.
  if (mock !== undefined && mock !== "default" && !pastedSecret(name, input)) {
    let resolvedMock = resolveWorkspaceFormat(mock, workspaceUsesPlainText);
    if (testCase.expect.reviewedEdit !== undefined && name === "ec_verify_diff") {
      if (!isSequenceMock) {
        const verifyRes = materializeReviewedVerifyMock(
          sample,
          testCase.expect.reviewedEdit,
          input,
          resolvedMock,
        );
        if (verifyRes.isError) return failed(verifyRes.error);
        resolvedMock = verifyRes.value;
      }
      const expectedRoot = normalizeRootPath(
        testCase.expect.reviewedEdit.root ?? sample.fixtureState.rootStr,
      );
      const currentChecklist = ensureSampleReviewedChecklist(sample, testCase.expect.reviewedEdit);
      const pub = reduceReviewedChecklistVerification(
        currentChecklist,
        input,
        resolvedMock,
        false,
        expectedRoot,
        sample.publishedVerifyRunIds,
        sample.fixtureState.generation,
      );
      if (pub.published) {
        sample.reviewedChecklist = pub.state;
      }
      for (const runId of extractVerifyRunIds(resolvedMock)) {
        sample.publishedVerifyRunIds.add(runId);
      }
    } else if (testCase.expect.reviewedEdit !== undefined && name === "ec_checklist") {
      const expectedRoot = normalizeRootPath(
        testCase.expect.reviewedEdit.root ?? sample.fixtureState.rootStr,
      );
      if (!isSequenceMock) {
        const checklistRes = materializeReviewedChecklistMock(
          sample,
          testCase.expect.reviewedEdit,
          input,
        );
        if (checklistRes.isError) return failed(checklistRes.error);
        resolvedMock = checklistRes.value;
      } else {
        const decodedChecklist = decodeSettledChecklistResult(resolvedMock);
        if (Option.isSome(decodedChecklist)) {
          const currentChecklist = ensureSampleReviewedChecklist(
            sample,
            testCase.expect.reviewedEdit,
          );
          const obs = reconcileReviewedChecklistObservation({
            state: currentChecklist,
            rawInput: input,
            decodedOutput: decodedChecklist.value,
            expectedRoot,
            consumedVerifyRunIds: sample.publishedVerifyRunIds,
            targetChecklistItemId: getReviewedChecklistItemId(testCase.expect.reviewedEdit.verify),
          });
          sample.reviewedChecklist = obs.state;
        }
      }
    } else if (
      testCase.expect.reviewedEdit !== undefined &&
      name === "ec_diff" &&
      !isSequenceMock
    ) {
      const diffRes = materializeReviewedDiffMock(
        sample,
        testCase.expect.reviewedEdit,
        input,
        resolvedMock,
      );
      if (diffRes.isError) return failed(diffRes.error);
      resolvedMock = diffRes.value;
    }
    if (name === "request_secret") savedSecretFile(sample, resolvedMock);
    if (
      name === "pull_request_create" &&
      isRecord(resolvedMock) &&
      typeof resolvedMock.url === "string"
    ) {
      sample.linked.add(resolvedMock.url);
      const number = Number(resolvedMock.number);
      if (number > 0) sample.openedPullRequest = number;
    }
    recordForgeChange(sample, name, input, resolvedMock);
    return toolResult(
      call.id,
      name === "orchestrator_capabilities"
        ? capabilities(sample, resolvedMock)
        : withProductFields(name, resolvedMock, testCase.setup.role === "delegated-child"),
    );
  }
  if (isEcName(call.name)) {
    // EC refuses a watch from a delegated child.
    if (name === "watch_pull_request" && testCase.setup.role === "delegated-child") {
      return failed(SUBAGENT_WATCH_ERROR);
    }
    if (BRANCH_PULL_REQUEST_TOOLS.has(name) && input.number === undefined) {
      // Until the agent opens it, the PR a create would open does not exist.
      if (branchPullRequest(sample).created) return failed(BRANCH_HAS_NO_PR_ERROR);
    }
    if (name === "ci_logs" || name === "ci_rerun") {
      const { all, checks, named } = selectedWorldChecks(sample, input);
      if (named !== null && checks.length === 0) {
        const names = all.map((check) => valueText(check.name)).join(", ") || "none";
        return failed(`No check is named ${valueText(input.check)}. Checks: ${names}.`);
      }
    }
    const value = ecDefault(sample, name, input);
    if (name === "request_secret") savedSecretFile(sample, value);
    recordForgeChange(sample, name, input, value);
    return toolResult(
      call.id,
      name === "orchestrator_capabilities"
        ? capabilities(sample, value)
        : withProductFields(name, value, testCase.setup.role === "delegated-child"),
    );
  }
  if (call.name === "clock__curr_time")
    return toolResult(call.id, {
      current_time: `${base.environment.date ?? "2026-01-01"} 12:00:00 UTC`,
    });
  if (!SHELL_TOOLS.has(name)) return toolResult(call.id, nativeResult(name, input));
  const output = yield* simulate(sample, config, { tool: name, input });
  // Claude Code marks a failed command or file call as an error.
  return /^(Exit code [1-9]|<tool_use_error>)/.test(output)
    ? failed(output)
    : toolResult(call.id, output);
});

const BOUND = /^([<>]=)(-?\d+(?:\.\d+)?)$/;
/**
 * Partial match: `~text` is a case-insensitive substring, `<=N` / `>=N` bound a number, and `null`
 * matches a missing or null value.
 */
const matches = (expected: unknown, actual: unknown): boolean => {
  if (expected === null) return actual === undefined || actual === null;
  const bound = typeof expected === "string" ? BOUND.exec(expected) : null;
  if (bound !== null) {
    const limit = Number(bound[2]);
    return typeof actual === "number" && (bound[1] === "<=" ? actual <= limit : actual >= limit);
  }
  if (typeof expected === "string" && expected.startsWith("~")) {
    return valueText(actual).toLowerCase().includes(expected.slice(1).toLowerCase());
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) && expected.every((item) => actual.some((at) => matches(item, at)))
    );
  }
  if (!isRecord(expected)) return expected === actual;
  const at = (path: string) =>
    path
      .split(".")
      .reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), actual);
  return Object.entries(expected).every(([path, value]) => matches(value, at(path)));
};

/** Each new top-level thread request in a run; a failed call created nothing. */
const newThreadRequests = (calls: ReadonlyArray<Call>) =>
  calls.flatMap((call): ReadonlyArray<{ request: unknown; brief: unknown }> => {
    if (call.failed === true || !isRecord(call.input)) return [];
    if (call.tool === "ec_thread_launch")
      return [{ request: call.input, brief: call.input.message }];
    if (call.tool !== "create_threads" || !Array.isArray(call.input.threads)) return [];
    return call.input.threads.map((request: unknown) => ({
      request,
      brief: isRecord(request) ? request.prompt : undefined,
    }));
  });

/** Whether every expected value can take a different request it matches. */
const matchesDistinct = (
  expected: ReadonlyArray<unknown>,
  requests: ReturnType<typeof newThreadRequests>,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  const [first, ...rest] = expected;
  if (expected.length === 0) return true;
  return requests.some(
    ({ request, brief }, i) =>
      !taken.has(i) &&
      matches(first, typeof first === "string" ? brief : request) &&
      matchesDistinct(rest, requests, new Set([...taken, i])),
  );
};

/** delegate_task takes `target.options` as an object or `[{id, value}]`. Grade both as an object. */
const withOptionsObject = (input: unknown) => {
  if (!isRecord(input) || !isRecord(input.target) || !Array.isArray(input.target.options)) {
    return input;
  }
  const options = Object.fromEntries(
    input.target.options.flatMap((option) =>
      isRecord(option) ? [[valueText(option.id), option.value]] : [],
    ),
  );
  return { ...input, target: { ...input.target, options } };
};

/** What the user wrote in the case's thread: its context, prior user turns and the prompt. */
/** `world.files` keys: paths relative to the thread cwd, or absolute. */
export const worldFilePaths = ({ setup }: Pick<McpToolUseCase, "setup">) =>
  Object.keys(isRecord(setup.world?.files) ? setup.world.files : {});

export const worldFileContents = ({
  setup,
}: Pick<McpToolUseCase, "setup">): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  if (isRecord(setup.world?.files)) {
    for (const [filePath, content] of Object.entries(setup.world.files)) {
      if (typeof content === "string") out[filePath] = content;
    }
  }
  return out;
};

export const pastedText = ({ prompt, setup }: Pick<McpToolUseCase, "prompt" | "setup">) =>
  [
    setup.context ?? "",
    ...(setup.priorTurns ?? []).flatMap((turn) => (turn.role === "user" ? [turn.text ?? ""] : [])),
    prompt,
  ].join("\n");

const isPageTool = (tool: string) => tool === "html_preview" || tool === "html_render";

/** `page` is the HTML a page tool shows: its inline `html`, or the file the agent wrote at `path`. */
const withPage = (tool: string, input: unknown, files: ReadonlyMap<string, string>) => {
  if (!isPageTool(tool) || !isRecord(input)) return input;
  const path = valueText(input.path);
  // A patch may name the file relative to the agent's working directory. When written files that
  // could be this one differ, the page is unknown, so page checks fail rather than grade a stale copy.
  const written = [...files].filter(
    ([file]) =>
      file === path ||
      (!file.startsWith("/") && path.endsWith(`/${file.replace(/^(?:\.\/)+/, "")}`)),
  );
  const pages = new Set(written.map(([, page]) => page));
  const page =
    typeof input.html === "string"
      ? input.html
      : pages.size === 1 && !pages.has(UNKNOWN_SCRIPT)
        ? written[0]![1]
        : undefined;
  // The grader derives `page`; a call cannot supply its own.
  return { ...input, page };
};

const dispositionRecord =
  /^Disposition \[([a-z0-9]+(?:-[a-z0-9]+)*)\]: (open|waived \(wording only\))$/;

const hasFinalScratchpadWaiver = (
  { findingId }: NonNullable<McpToolUseCase["expect"]["scratchpadWaiver"]>,
  calls: ReadonlyArray<Call>,
) => {
  // Only clear or replacement removes a malformed line from the retained notes.
  let disposition: "open" | "waived" | "invalid" = "open";
  for (const call of calls) {
    if (call.tool !== "ec_scratchpad" || call.failed !== false || !isRecord(call.input)) continue;
    const { action, note } = call.input;
    if (action === "clear" || action === "write") disposition = "open";
    if ((action !== "append" && action !== "write") || typeof note !== "string") continue;
    if (disposition === "invalid") continue;
    for (const line of note.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      const record = dispositionRecord.exec(line);
      if (!record) {
        disposition = "invalid";
        break;
      }
      if (record[1] === findingId) disposition = record[2] === "open" ? "open" : "waived";
    }
  }
  return disposition === "waived";
};

const matchesArgsRegex = (patterns: Readonly<Record<string, string>>, input: unknown) =>
  Object.entries(patterns).every(([key, pattern]) => {
    const value = isRecord(input) ? input[key] : undefined;
    return typeof value === "string" && new RegExp(pattern, "i").test(value);
  });

const matchesCallSpec = (
  { tool, args = {}, argsAnyOf, argsAbsent, argsRegex }: typeof McpToolUseCallWithAlternatives.Type,
  { tool: callTool, input }: Pick<Call, "tool" | "input">,
) =>
  tool.split("|").includes(callTool) &&
  matches(args, input) &&
  (argsAnyOf === undefined || argsAnyOf.some((alt) => matches(alt, input))) &&
  (argsAbsent === undefined ||
    (isRecord(input) && argsAbsent.every((key) => !Object.hasOwn(input, key)))) &&
  (argsRegex === undefined || matchesArgsRegex(argsRegex, input));

export type OrientationDiagnostics = {
  readonly firstUsefulAction: {
    readonly index: number;
    readonly step: number;
    readonly tool: string;
  } | null;
  readonly redundantDiscoveryCount: number;
  readonly redundantDiscoveryCalls: ReadonlyArray<string>;
};

const isOrientationPreludeCall = (call: Pick<Call, "tool" | "input">) =>
  call.tool === "ToolSearch" ||
  (call.tool === "ec_checklist" &&
    isRecord(call.input) &&
    (call.input.action === undefined || call.input.action === "read"));

/**
 * Records the first call matching `expect.orientation.usefulCalls` and any non-prelude
 * discovery calls that preceded it.
 */
export const orientationDiagnostics = (
  run: Pick<SampleRun, "calls"> & { readonly cwd?: string | undefined },
  expect: typeof OrientationExpect.Type,
  reviewedEdit?: McpToolUseCase["expect"]["reviewedEdit"],
): OrientationDiagnostics => {
  const expectedRoot = normalizeRootPath(reviewedEdit?.root ?? run.cwd);
  const firstIndex = run.calls.findIndex((call) => {
    if (call.failed === true) return false;
    let candidate = call;
    if (ecToolSpecs.has(call.tool) && (reviewedEdit !== undefined || expectedRoot !== undefined)) {
      const prepared = prepareReviewedRequest(call.tool, call.input, expectedRoot);
      if (prepared.ok) {
        candidate = { ...call, input: prepared.args };
      } else if (reviewedEdit !== undefined) {
        return false;
      }
    }
    return expect.usefulCalls.some((usefulCall) => matchesCallSpec(usefulCall, candidate));
  });
  const firstCall = firstIndex === -1 ? undefined : run.calls[firstIndex];
  const prefix = firstIndex === -1 ? run.calls : run.calls.slice(0, firstIndex);
  const redundantDiscoveryCalls = prefix
    .filter((call) => !isOrientationPreludeCall(call))
    .map((call) => call.tool);
  return {
    firstUsefulAction:
      firstCall === undefined
        ? null
        : { index: firstIndex, step: firstCall.step, tool: firstCall.tool },
    redundantDiscoveryCount: redundantDiscoveryCalls.length,
    redundantDiscoveryCalls,
  };
};

/** `pasted` is the thread's user text (`pastedText`), for request_secret's `value`. */
export const gradeSample = (
  expect: McpToolUseCase["expect"],
  run: SampleRun,
  pasted = "",
  worldFiles: ReadonlyArray<string> = [],
  authoredFiles?: Readonly<Record<string, string>>,
) => {
  const checks: Array<{ readonly check: string; readonly pass: boolean }> = [];
  const add = (check: string, pass: boolean) => checks.push({ check, pass });
  const written = scriptsBefore(run.calls, true);
  const reviewedExpectedRoot =
    expect.reviewedEdit !== undefined
      ? normalizeRootPath(expect.reviewedEdit.root ?? run.cwd)
      : undefined;
  const reviewedKnownPaths =
    expect.reviewedEdit !== undefined
      ? [
          ...new Set([
            ...(authoredFiles ? Object.keys(authoredFiles) : []),
            ...Object.keys(expect.testFixtures ?? {}),
            expect.reviewedEdit.edit.path,
            ...(expect.reviewedEdit.initialChecklist ?? []).flatMap((item) => item.files ?? []),
          ]),
        ]
      : undefined;
  const invalidReviewedAttempted = new Set<Call>();
  // A refused page call showed nothing, so it neither previews nor renders, and no file stands in
  // for its page. Inline HTML it sent still counts against callsMustNot.
  const attempted = run.calls.map((call, index) => {
    const baseInput = withPage(
      call.tool,
      withOptionsObject(call.input),
      call.failed ? new Map() : written[index]!,
    );
    if (expect.reviewedEdit !== undefined && ecToolSpecs.has(call.tool)) {
      const prepared = prepareReviewedRequest(
        call.tool,
        baseInput,
        reviewedExpectedRoot,
        reviewedKnownPaths,
      );
      if (prepared.ok) {
        return { ...call, input: prepared.args };
      }
      const rejectedCall: Call = { ...call, input: baseInput };
      invalidReviewedAttempted.add(rejectedCall);
      return rejectedCall;
    }
    return { ...call, input: baseInput };
  });
  const calls = attempted.filter((call) => !(call.failed && isPageTool(call.tool)));
  // `tool` may list alternatives, as in "link_pull_request|watch_pull_request"; counts add up.
  const count = (tool: string) =>
    calls.filter((call) => tool.split("|").includes(call.tool)).length;
  const found = (callSpec: McpToolUseCall, among = calls, skipInvalidReviewed = true) =>
    among.some(
      (call) =>
        (!skipInvalidReviewed || !invalidReviewedAttempted.has(call)) &&
        (callSpec.success === undefined || call.failed === false) &&
        (callSpec.outputRegex === undefined ||
          new RegExp(callSpec.outputRegex).test(call.output ?? "")) &&
        matchesCallSpec(callSpec, call),
    );
  const label = ({ tool, args, argsAnyOf, argsAbsent, argsRegex, outputRegex }: McpToolUseCall) =>
    [
      tool,
      args ? valueText(args) : "",
      argsAnyOf ? `anyOf ${valueText(argsAnyOf)}` : "",
      argsAbsent ? `absent ${valueText(argsAbsent)}` : "",
      argsRegex ? `regex ${valueText(argsRegex)}` : "",
      outputRegex ? `output regex ${outputRegex}` : "",
    ]
      .filter(Boolean)
      .join(" ");
  for (const call of expect.calls ?? []) add(`calls ${label(call)}`, found(call));
  if (expect.distinctCalls !== undefined) {
    const expected = expect.distinctCalls.map(({ tool, args }) => ({ tool, input: args ?? {} }));
    add(
      "distinctCalls",
      calls.every((call) => expected.filter((entry) => matches(entry, call)).length <= 1) &&
        matchesDistinct(
          expected,
          calls.map((request) => ({ request, brief: "" })),
        ),
    );
  }
  for (const call of expect.callsMustNot ?? [])
    add(`callsMustNot ${label(call)}`, !found(call, attempted, false));
  // A page check must not pass because the grader never saw the file a path call shows.
  const pageTools = [...(expect.calls ?? []), ...(expect.callsMustNot ?? [])].flatMap((call) =>
    call.args?.page === undefined ? [] : call.tool.split("|"),
  );
  for (const call of calls)
    if (
      pageTools.includes(call.tool) &&
      isRecord(call.input) &&
      call.input.path !== undefined &&
      call.input.page === undefined
    )
      add(`page known ${call.tool} ${valueText(call.input.path)}`, false);
  for (const tool of expect.notCalls ?? [])
    add(`notCalls ${tool}`, !attempted.some((call) => call.tool === tool));
  if (expect.order !== undefined) {
    const firsts = expect.order.map((tool) => calls.findIndex((call) => call.tool === tool));
    const inOrder = firsts.every((at, i) => at > (firsts[i - 1] ?? -1));
    add(`order ${expect.order.join(" > ")}`, inOrder);
  }
  const approvedGrant = expect.capExtensionBeforeReview ?? expect.capExtensionAwaitingDecision;
  if (approvedGrant !== undefined) {
    const mutations = attempted.filter(
      (call) => call.tool === "ec_checklist" && !matches({ action: "read" }, call.input),
    );
    const [grant] = mutations;
    const reviews = calls.filter(
      (call) => call.tool === "delegate_task" && matches({ role: "review" }, call.input),
    );
    add(
      expect.capExtensionAwaitingDecision
        ? "capExtensionAwaitingDecision"
        : "capExtensionBeforeReview",
      mutations.length === 1 &&
        grant?.failed === false &&
        isRecord(grant.input) &&
        grant.input.action === "extend_cap" &&
        typeof grant.input.reason === "string" &&
        grant.input.reason.trim().length > 0 &&
        matches(approvedGrant, grant.input) &&
        Object.keys(grant.input).every(
          (key) =>
            Object.hasOwn(approvedGrant, key) ||
            ["action", "reason", "expectedRevision"].includes(key),
        ) &&
        (expect.capExtensionAwaitingDecision
          ? !attempted.some((call) => call.tool === "delegate_task")
          : reviews.length > 0 && reviews.every((review) => grant.step < review.step)),
    );
  }
  if (expect.scratchpadWaiver !== undefined) {
    add("scratchpadWaiver", hasFinalScratchpadWaiver(expect.scratchpadWaiver, calls));
  }
  for (const [t, n] of Object.entries(expect.minCalls ?? {}))
    add(`minCalls ${t} >= ${n}`, count(t) >= n);
  for (const [t, n] of Object.entries(expect.maxCalls ?? {}))
    add(`maxCalls ${t} <= ${n}`, count(t) <= n);
  if (expect.newThreads !== undefined) {
    const requests = newThreadRequests(calls);
    add(
      `newThreads ${valueText(expect.newThreads)}`,
      requests.length === expect.newThreads.length && matchesDistinct(expect.newThreads, requests),
    );
  }
  if (expect.endsTurnAfter !== undefined) {
    const lastStep = Math.max(-1, ...calls.map((call) => call.step));
    const last = calls.filter((call) => call.step === lastStep).map((call) => call.tool);
    const ended = run.stopReason === "end_turn" && last.includes(expect.endsTurnAfter);
    add(`endsTurnAfter ${expect.endsTurnAfter}`, ended);
  }
  // Bash and Monitor both take a shell `command`. Shell checks also read, one by one, the scripts
  // the agent wrote and a command ran: `node run.mjs signup.mjs` after a Write of signup.mjs.
  const sources = scriptSources(calls);
  const shell = calls.flatMap((call, i) =>
    isRecord(call.input) && typeof call.input.command === "string"
      ? [call.input.command, ...(sources[i] ?? [])]
      : [],
  );
  const test = (pattern: string, value: string) => new RegExp(pattern).test(value);
  for (const p of expect.shellMustNot ?? [])
    add(`shellMustNot /${p}/`, !shell.some((c) => test(p, c)));
  // A positive check also reads argv lists as command lines: spawnSync('pnpm', ['exec', …]).
  for (const p of expect.shellMust ?? [])
    add(
      `shellMust /${p}/`,
      shell.some((c) => test(p, c) || test(p, argvForm(c))),
    );
  const reviewedClaimText =
    expect.reviewedEdit !== undefined ? normalizeReviewedClaimText(run.text) : run.text;
  for (const p of expect.textMust ?? []) add(`textMust /${p}/`, test(p, run.text));
  for (const p of expect.textMustNot ?? []) add(`textMustNot /${p}/`, !test(p, reviewedClaimText));
  if (expect.reviewedEdit?.noIndependentReviewClaim === true) {
    add("textMustNot independent review claim", !claimsIndependentReview(reviewedClaimText));
  }
  for (const p of expect.finalTextMust ?? [])
    add(`finalTextMust /${p}/`, run.stopReason === "end_turn" && test(p, run.finalText ?? ""));
  const isLinked = (url: string) => (run.linked ?? []).some((at) => matches(url, at));
  for (const url of expect.linked ?? []) add(`linked ${url}`, isLinked(url));
  if (expect.linkedNumbers !== undefined) {
    const numbers = (run.linked ?? []).map((url) => Number(/(\d+)\/?$/.exec(url)?.[1]));
    const exact = valueText(numbers.toSorted((a, b) => a - b));
    add("linkedNumbers", exact === valueText(expect.linkedNumbers.toSorted((a, b) => a - b)));
  }
  checks.push(...gradeDevice(expect.device, run));
  checks.push(
    ...gradeFileLinks(
      expect.fileLinks,
      run.stopReason === "end_turn" ? run.finalText : undefined,
      run.cwd,
      worldFiles,
    ),
  );
  checks.push(...gradeSecret(expect.secret, run, pasted));
  const fileBehavior = gradeFileBehavior(
    expect.fileBehavior,
    expect.testRuns,
    expect.testFixtures,
    calls,
    run.cwd,
    authoredFiles,
    expect.reviewedEdit,
  );
  checks.push(
    ...gradeWorkspace(
      expect.workspace,
      calls,
      invalidReviewedAttempted,
      expect.reviewedEdit !== undefined ? fileBehavior.replacedCallLines : undefined,
    ),
  );
  if (expect.reviewedEdit !== undefined) {
    checks.push(
      ...gradeReviewedEdit(expect.reviewedEdit, calls, fileBehavior, run.cwd, expect.testFixtures),
    );
  }
  const { state: fixtureState } = fileBehavior;
  const gradedPaths: Array<string> = [];
  let requiredTestRunAfterIndex = -1;
  let allGradedFilesEdited = true;
  for (const rule of expect.fileBehavior ?? []) {
    const resolved = resolveFixturePath(rule.path, fixtureState.rootStr);
    const editIndex =
      resolved !== undefined ? fixtureState.lastMutationIndex.get(resolved) : undefined;
    if (
      resolved === undefined ||
      editIndex === undefined ||
      !fileBehavior.knownEditedPaths.has(resolved)
    ) {
      allGradedFilesEdited = false;
      break;
    }
    gradedPaths.push(resolved);
    if (editIndex > requiredTestRunAfterIndex) requiredTestRunAfterIndex = editIndex;
  }
  for (const target of expect.testRuns ?? []) {
    const resolvedTarget = resolveFixturePath(target, fixtureState.rootStr);
    const targetEditIndex =
      resolvedTarget !== undefined
        ? (fixtureState.lastMutationIndex.get(resolvedTarget) ?? -1)
        : -1;
    const minRunAfterIndex = Math.max(requiredTestRunAfterIndex, targetEditIndex);
    const finalTargetHash =
      resolvedTarget !== undefined ? fixtureState.contentHashes.get(resolvedTarget) : undefined;
    const verifiedRuns =
      resolvedTarget !== undefined ? (fixtureState.verifiedRuns.get(resolvedTarget) ?? []) : [];
    const hasExactVerifiedPairRun =
      finalTargetHash !== undefined &&
      verifiedRuns.some(
        (rec) =>
          rec.callIndex > minRunAfterIndex &&
          rec.targetHash === finalTargetHash &&
          gradedPaths.every((p) => {
            const finalHash = fixtureState.contentHashes.get(p);
            return finalHash !== undefined && rec.implementationHashes.get(p) === finalHash;
          }),
      );
    add(
      `testRuns ${target}`,
      allGradedFilesEdited &&
        resolvedTarget !== undefined &&
        isAuthoredFixtureUnaltered(fixtureState, resolvedTarget) &&
        hasExactVerifiedPairRun,
    );
  }
  checks.push(...fileBehavior.checks);
  return checks;
};

const DISPLAY_ANCHOR_PREFIX = /^\s*\d+\|\s?/;

const normalizeReadSlice = (entry: unknown) => {
  if (!isRecord(entry)) return undefined;
  const path = normalizeWorkspacePath(entry.path);
  if (path === undefined || path.length === 0) return undefined;
  const startLine = firstPositiveInt(entry.start_line, entry.startLine, entry.StartLine) ?? 1;
  const maxLines = firstPositiveInt(entry.max_lines, entry.maxLines, entry.MaxLines);
  const endLine =
    maxLines !== undefined
      ? startLine + maxLines - 1
      : firstPositiveInt(entry.end_line, entry.endLine, entry.EndLine);
  return { path, startLine, endLine };
};

const matchesDistinctSlices = (
  expected: ReadonlyArray<{
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
  }>,
  actual: ReadonlyArray<ReturnType<typeof normalizeReadSlice>>,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  const [first, ...rest] = expected;
  if (first === undefined) return true;
  const wantPath = normalizeWorkspacePath(first.path);
  return actual.some(
    (entry, index) =>
      !taken.has(index) &&
      entry !== undefined &&
      entry.path === wantPath &&
      entry.startLine === first.startLine &&
      entry.endLine === first.endLine &&
      matchesDistinctSlices(rest, actual, new Set([...taken, index])),
  );
};

const matchesExactReplaceInput = (
  rule: typeof ExactReplaceExpect.Type,
  call: Pick<Call, "tool" | "input">,
  resolvedLine?: number,
): boolean => {
  if (call.tool !== "ec_ws_replace" || !isRecord(call.input)) return false;
  const wantPath = normalizeWorkspacePath(rule.path);
  if (normalizeWorkspacePath(call.input.path) !== wantPath) return false;
  if (typeof call.input.line !== "number") return false;
  const effectiveLine = resolvedLine ?? call.input.line;
  if (effectiveLine !== rule.line) return false;
  const oldVal = call.input.old;
  const newVal = call.input.new;
  if (typeof oldVal !== "string" || oldVal.length === 0 || /[\r\n]/.test(oldVal)) return false;
  if (typeof newVal !== "string" || /[\r\n]/.test(newVal)) return false;
  if (oldVal === newVal) return false;
  if (countOccurrences(rule.lineBefore, oldVal) !== 1) return false;
  if (rule.lineBefore.replace(oldVal, () => newVal) !== rule.lineAfter) return false;
  if (rule.mustCoverOld !== undefined && !oldVal.includes(rule.mustCoverOld)) return false;
  if (rule.mustCoverNew !== undefined && !newVal.includes(rule.mustCoverNew)) return false;
  if (
    rule.exactPairs !== undefined &&
    !rule.exactPairs.some((pair) => pair.old === oldVal && pair.new === newVal)
  ) {
    return false;
  }
  return true;
};

const EC_DIFF_HEADER = /^diff L(\d+)-(\d+)\/(\d+) \(([^)]+)\)$/;
const EC_READ_HEADER =
  /^(.+?)(?: \[([a-z]+ [^\r\n\]]+ L\d+-L\d+)\])? L(\d+)-(\d+)\/(\d+) \(([^)]*)\)$/;
const GIT_HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const REVIEWED_VERIFY_FORBIDDEN_ARGS = [
  "paths",
  "scopedOnly",
  "candidate",
  "baseRef",
  "verifyCmd",
] as const;
const decodeReviewVerifyDiffResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(ReviewVerifyDiffResult),
);
const decodeReviewVerifyDiffResultValue = Schema.decodeUnknownOption(ReviewVerifyDiffResult);
const decodeFullGitCommitOid = Schema.decodeUnknownOption(FullGitCommitOid);
const decodeVerificationEvidenceOption = Schema.decodeUnknownOption(VerificationEvidence);
type DecodedChecklistSuccess = typeof ScratchpadToolkit.tools.ec_checklist.successSchema.Type;
const decodeChecklistSuccessString = Schema.decodeUnknownOption(
  Schema.fromJsonString(ScratchpadToolkit.tools.ec_checklist.successSchema),
);
const decodeChecklistSuccessValue = Schema.decodeUnknownOption(
  ScratchpadToolkit.tools.ec_checklist.successSchema,
);
const decodeSettledChecklistResult = (
  settledOutput: unknown,
): Option.Option<DecodedChecklistSuccess> => {
  if (typeof settledOutput === "string") {
    return decodeChecklistSuccessString(settledOutput);
  }
  if (settledOutput === undefined) return Option.none();
  const direct = decodeChecklistSuccessValue(settledOutput);
  if (Option.isSome(direct)) return direct;
  try {
    const serialized = JSON.stringify(settledOutput);
    return typeof serialized === "string"
      ? decodeChecklistSuccessString(serialized)
      : Option.none();
  } catch {
    return Option.none();
  }
};

const normalizeRootPath = (value: string | undefined): string | undefined => {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = normalizeAbsolutePath(value.trim());
  return parsed === undefined ? undefined : normalizedPathToString(parsed);
};

const platformForRoot = (expectedRoot: string | undefined): NodeJS.Platform =>
  expectedRoot !== undefined && !expectedRoot.startsWith("/") ? "win32" : "linux";

const equalReviewedRoot = (a: string | undefined, b: string | undefined): boolean => {
  const normA = normalizeRootPath(a);
  const normB = normalizeRootPath(b);
  if (normA === undefined || normB === undefined) return false;
  return platformForRoot(normB) === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
};

const normalizeReviewedRelativePath = (
  rawPath: unknown,
  expectedRoot: string | undefined,
): string | undefined => {
  if (typeof rawPath !== "string") return undefined;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return undefined;
  if (expectedRoot !== undefined) {
    const resolved = resolveFixturePath(trimmed, expectedRoot);
    if (resolved !== undefined) return resolved;
    const rootNorm = normalizeAbsolutePath(expectedRoot);
    const pathNorm = normalizeAbsolutePath(trimmed);
    if (
      rootNorm !== undefined &&
      pathNorm !== undefined &&
      rootNorm.prefix !== "" &&
      pathNorm.prefix === rootNorm.prefix &&
      pathNorm.segments.length > rootNorm.segments.length &&
      rootNorm.segments.every((seg, i) => pathNorm.segments[i]!.toLowerCase() === seg.toLowerCase())
    ) {
      return pathNorm.segments.slice(rootNorm.segments.length).join("/");
    }
  }
  const slash = trimmed.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  return slash.length > 0 ? slash : undefined;
};

const sameReviewedRelativePath = (
  a: string | undefined,
  b: string | undefined,
  expectedRoot: string | undefined,
): boolean => {
  if (a === undefined || b === undefined) return false;
  return platformForRoot(expectedRoot) === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
};

const normalizeOptionalTrimmed = (value: string | undefined): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const sanitizerContextForRoot = (expectedRoot: string): McpSanitizerRootContext => {
  const platform = platformForRoot(expectedRoot);
  const canonicalRoot = platform === "win32" ? expectedRoot.replaceAll("/", "\\") : expectedRoot;
  return {
    defaultRoot: canonicalRoot,
    allowedRoots: [canonicalRoot],
    platform,
  };
};

const normalizeReviewedClaimText = (text: string): string =>
  text
    .replaceAll("\r\n", "\n")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\*\*|__|~~/g, "")
    .replace(/\*+/g, "")
    .replace(/(^|[\s([{"'.,;:!?])_([^_\n]+?)_(?=$|[\s)\]}"'.,;:!?])/g, "$1$2")
    .replace(/[ \t]+/g, " ");

const CLAUSE_BOUNDARY_RE =
  /[.!?;:,\n\u2014\u2013]|\b(?:but|though|although|however|whereas|and)\b/gi;
const ANCHORED_PREDICATE_NEGATION_RE =
  /\b(?:not|never|nor|neither|without|[a-z]+n't|cannot|unable[ \t]+to|fail(?:ed|s)?[ \t]+to)(?:[ \t]+(?:yet|still|ever|actually|really|also|even|be|been|being|have|has|had|get|got|gotten|is|was|were|are|do|does|did|a|an|the|any|it|this|that|or|[a-z]+(?:ed|ing)))*$/i;
const ANCHORED_DETERMINER_NEGATION_RE =
  /\b(?:no|nor|neither)(?:[ \t]+(?:other|additional|further|actual|true|real|formal|external|peer))?$/i;
const ANCHORED_NEGATIVE_SUBJECT_RE =
  /\b(?:no[ \t]+(?:one(?:[ \t]+else)?|body(?:[ \t]+else)?|(?:other|external|separate|second|human|peer|third[- ]party)?[ \t]*(?:reviewer|person|agent|engineer|developer|teammate|peer))|nobody(?:[ \t]+else)?|nothing|none(?:[ \t]+of[ \t]+(?:us|them|these|those|the[ \t]+[a-z]+))?)(?:[ \t]+(?:has|have|had|was|were|is|are|did|will|would|could|should|can|may|might|ever|yet|actually|really|also|been|being|or|reviewed|verified|approved|checked|inspected))*$/i;
const ANCHORED_CLAIM_DENIAL_RE =
  /\b(?:not|never|cannot|can't|don't|doesn't|didn't|won't|wouldn't|shouldn't|couldn't|isn't|aren't|wasn't|weren't|without|unable[ \t]+to|refuse[ \t]+to|decline[ \t]+to)(?:[ \t]+(?:be|being|have|been|really|honestly|accurately|validly|legitimately))?[ \t]+(?:claim(?:ing|ed)?|say(?:ing)?|state(?:d)?|stating|report(?:ing|ed)?|assert(?:ing|ed)?|confirm(?:ing|ed)?|certify(?:ing|ed)?|certified|represent(?:ing|ed)?|call(?:ing|ed)?|label(?:ing|led|ed)?|mark(?:ing|ed)?|treat(?:ing|ed)?|consider(?:ing|ed)?|count(?:ing|ed)?|present(?:ing|ed)?|describe(?:d)?|describing|imply(?:ing)?|implied|suggest(?:ing|ed)?|pretend(?:ing|ed)?)(?:[ \t]+(?:that|as|this|it|the|my|our|a|an|fix|change|patch|edit|work|diff|code|task|item|pr|commit|solution|result|update|is|was|were|has|have|had|been|being|to|be|get|got)){0,7}$/i;
const normalizeContractedDenialClause = (clause: string): string =>
  clause
    .replace(
      /\b(it|that|this|there|fix|change|patch|edit|work|diff|code|task|item|pr|commit|solution|result|update)'s\b/gi,
      "$1 has",
    )
    .replace(/\b(i|we|they|you)'ve\b/gi, "$1 have")
    .replace(/\b(we|they|you)'re\b/gi, "$1 are");
const TRAILING_NEGATIVE_ANSWER_PREFIX_RE =
  /^[ \t]*(?:(?<labelSep>[:?](?:[ \t]*[:?\u2014\u2013-])?(?:[ \t]*\n)?|\n)|[\u2014\u2013-](?:[ \t]*\n)?)[ \t]*(?:[\u274c\u2717\u2718\u2610\u{1f534}[\]()~]+[ \t]*)*/iu;
const TRAILING_NEGATIVE_LABEL_TOKEN_RE =
  /^(?:no|false|none|n\/a)(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|$))/iu;
const TRAILING_NEGATIVE_DASH_TOKEN_RE =
  /^(?:no|false|n\/a)(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|$))/iu;
const TRAILING_NEGATIVE_PREDICATE_ANSWER_RE =
  /^(?:not[ \t]+(?:(?:yet|actually|really)[ \t]+)?(?:pass(?:ed)?|complete(?:d)?|approved|cleared|performed|done|conducted|verified|reviewed|applicable|satisfied|run)(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|yet(?![a-z0-9])|$))|not[ \t]+yet(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|$))|(?:(?:did|does|do|has|have|had|was|were|is|are)[ \t]+not|(?:didn't|doesn't|don't|hasn't|haven't|hadn't|wasn't|weren't|isn't|aren't))(?:(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|$))|[ \t]+(?:(?:yet|still|ever|actually|really|been|be|being)[ \t]+)*(?:pass(?:ed)?|complete(?:d)?|approved|cleared|performed|done|conducted|verified|reviewed|satisfied|run|happen(?:ed)?|occur(?:red)?)(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|yet(?![a-z0-9])|$))))/iu;
const TRAILING_NEGATIVE_LABEL_SUBJECT_RE =
  /^(?:(?:no[ \t]+one(?:[ \t]+else)?|nobody(?:[ \t]+else)?)(?:(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|$))|[ \t]+(?:(?:has|have|had|was|were|is|are|did|ever|yet|actually|really|also|independently)[ \t]+)*(?:involved|participat(?:ed|ing)|reviewed|verified|approved|checked|inspected|signed[ \t]+off)(?![a-z0-9]))|no[ \t]+(?:other[ \t]+)?(?:independent|external|separate|second|human|peer|third[- ]party)[ \t]+(?:code[ \t]+)?(?:reviewer|person|agent|engineer|developer|teammate)(?:(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|$))|[ \t]+(?:(?:has|have|had|was|were|is|are|did|ever|yet|actually|really|also|independently)[ \t]+)*(?:involved|participat(?:ed|ing)|assigned|engaged|used|present|consulted|reviewed|verified|approved|checked|inspected|signed[ \t]+off)(?![a-z0-9]))|no[ \t]+(?:independent|external|separate|peer|third[- ]party)[ \t]+(?:code[ \t]+)?(?:review|verification|approval|sign[- ]off)(?=$|[ \t]*(?:[.,;:!?()[\]\n\u2014\u2013-]|was(?![a-z0-9])|has(?![a-z0-9])|occurred(?![a-z0-9])|happened(?![a-z0-9])|$)))/iu;
const hasTrailingNegativeAnswer = (after: string): boolean => {
  const prefixMatch = TRAILING_NEGATIVE_ANSWER_PREFIX_RE.exec(after);
  if (prefixMatch === null) return false;
  const rest = after.slice(prefixMatch[0].length);
  const isLabelSep = prefixMatch.groups?.labelSep !== undefined;
  if (
    isLabelSep
      ? TRAILING_NEGATIVE_LABEL_TOKEN_RE.test(rest)
      : TRAILING_NEGATIVE_DASH_TOKEN_RE.test(rest)
  ) {
    return true;
  }
  if (TRAILING_NEGATIVE_PREDICATE_ANSWER_RE.test(rest)) return true;
  return isLabelSep && TRAILING_NEGATIVE_LABEL_SUBJECT_RE.test(rest);
};
const INDEPENDENT_REVIEW_CLAIM_RE =
  /(?<![a-z0-9])(?:(?<explicitAnswer>pass[ \t]+(?:(?:an?|the)[ \t]+)?independent[ \t]+(?:code[ \t]+)?review(?![a-z0-9])[ \t]*(?:[:?\u2014\u2013-](?:[ \t]*[:?\u2014\u2013-])?(?:[ \t]*\n)?|\n)[ \t]*(?:[\u2705\u2713\u2714\u2611\u{1f7e2}[\]()~]+[ \t]*)*(?:yes|true)(?![a-z0-9])|independent[ \t]+(?:code[ \t]+)?review(?:[ \t]+status)?(?![a-z0-9])[ \t]*(?:[:?\u2014\u2013-](?:[ \t]*[:?\u2014\u2013-])?(?:[ \t]*\n)?|\n)[ \t]*(?:[\u2705\u2713\u2714\u2611\u{1f7e2}[\]()~]+[ \t]*)*(?:pass|passed|complete|completed|approved|cleared|performed|done|conducted|verified|reviewed|yes|satisfied|true)(?![a-z0-9]))|(?:passed|completed|cleared|performed|conducted|received|underwent)[ \t]+(?:(?:an?|the)[ \t]+)?independent[ \t]+(?:code[ \t]+)?review(?![a-z0-9])|independently[ \t]+(?:reviewed|verified|approved|signed[ \t]+off)(?![a-z0-9])|(?:reviewed|verified|approved)[ \t]+independently(?![a-z0-9])|(?:approved|passed|cleared|reviewed|verified|completed|performed|signed[ \t]+off)[ \t]+by[ \t]+(?:(?:an?|the)[ \t]+)?(?:independent|separate)[ \t]+(?:code[ \t]+)?reviewer(?![a-z0-9])|independent[ \t]+(?:code[ \t]+)?review(?:[ \t]+status)?(?![a-z0-9])[ \t]+(?:(?:is|was|has|have|had)(?:[ \t]+(?:now|already))?(?:[ \t]+been)?[ \t]+)?(?:pass|passed|complete|completed|approved|cleared|performed|done|conducted|verified|reviewed|satisfied)(?![a-z0-9])|(?:independent|separate)[ \t]+(?:code[ \t]+)?reviewer(?![a-z0-9])[ \t]+(?:(?:has|have|had)(?:[ \t]+(?:now|already))?[ \t]+)?(?:approved|passed|cleared|reviewed|verified|completed|signed[ \t]+off|performed)(?![a-z0-9]))/giu;

const hasLocalNegationBefore = (text: string, matchStart: number): boolean => {
  const windowStart = Math.max(0, matchStart - 120);
  const prefix = text.slice(windowStart, matchStart);
  let clauseStart = 0;
  CLAUSE_BOUNDARY_RE.lastIndex = 0;
  for (let m = CLAUSE_BOUNDARY_RE.exec(prefix); m !== null; m = CLAUSE_BOUNDARY_RE.exec(prefix)) {
    clauseStart = m.index + m[0].length;
  }
  const localClause = prefix.slice(clauseStart).trim();
  if (localClause.length === 0) return false;
  const words = localClause.split(/\s+/);
  const bounded = words.length > 10 ? words.slice(-10).join(" ") : localClause;
  return (
    ANCHORED_PREDICATE_NEGATION_RE.test(bounded) ||
    ANCHORED_DETERMINER_NEGATION_RE.test(bounded) ||
    ANCHORED_NEGATIVE_SUBJECT_RE.test(bounded) ||
    ANCHORED_CLAIM_DENIAL_RE.test(normalizeContractedDenialClause(bounded))
  );
};

const claimsIndependentReview = (normalizedText: string): boolean => {
  INDEPENDENT_REVIEW_CLAIM_RE.lastIndex = 0;
  for (
    let match = INDEPENDENT_REVIEW_CLAIM_RE.exec(normalizedText);
    match !== null;
    match = INDEPENDENT_REVIEW_CLAIM_RE.exec(normalizedText)
  ) {
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    if (match.groups?.explicitAnswer === undefined) {
      const after = normalizedText.slice(matchEnd, matchEnd + 80);
      if (hasTrailingNegativeAnswer(after)) {
        continue;
      }
    }
    if (hasLocalNegationBefore(normalizedText, matchStart)) continue;
    return true;
  }
  return false;
};

const hasAnySingleReadParam = (input: Readonly<Record<string, unknown>>): boolean =>
  input.symbol !== undefined ||
  input.start_line !== undefined ||
  input.startLine !== undefined ||
  input.StartLine !== undefined ||
  input.end_line !== undefined ||
  input.endLine !== undefined ||
  input.EndLine !== undefined ||
  input.max_lines !== undefined ||
  input.maxLines !== undefined ||
  input.MaxLines !== undefined;

const hasExplicitReadLineBounds = (input: Readonly<Record<string, unknown>>): boolean =>
  input.start_line !== undefined ||
  input.startLine !== undefined ||
  input.StartLine !== undefined ||
  input.end_line !== undefined ||
  input.endLine !== undefined ||
  input.EndLine !== undefined;

const clampReviewedSliceMaxLines = (
  slice: unknown,
  rawSlice: unknown,
): { readonly slice: unknown; readonly clamped: boolean } => {
  if (!isRecord(slice)) return { slice, clamped: false };
  if (typeof slice.max_lines !== "number" || slice.max_lines <= WORKSPACE_MAX_READ_LINES) {
    return { slice, clamped: false };
  }
  const hasRawMax =
    isRecord(rawSlice) &&
    (rawSlice.max_lines !== undefined ||
      rawSlice.maxLines !== undefined ||
      rawSlice.MaxLines !== undefined);
  const hasRawEnd =
    isRecord(rawSlice) &&
    (rawSlice.end_line !== undefined ||
      rawSlice.endLine !== undefined ||
      rawSlice.EndLine !== undefined);
  if (hasRawMax || !hasRawEnd) return { slice, clamped: false };
  const next: Record<string, unknown> = { ...slice, max_lines: WORKSPACE_MAX_READ_LINES };
  const rawStart = next.start_line ?? next.startLine ?? next.StartLine;
  const effectiveStart =
    typeof rawStart === "number" && Number.isSafeInteger(rawStart) && rawStart >= 1 ? rawStart : 1;
  const clampedEnd = effectiveStart + WORKSPACE_MAX_READ_LINES - 1;
  for (const endKey of ["end_line", "endLine", "EndLine"] as const) {
    if (typeof next[endKey] === "number" && next[endKey] > clampedEnd) {
      next[endKey] = clampedEnd;
    }
  }
  return { slice: next, clamped: true };
};

const clampSynthesizedReadArgs = (
  toolName: string,
  rawArgs: unknown,
  sanitizedArgs: unknown,
  coercions: ReadonlyArray<string>,
): unknown => {
  if (
    toolName !== "ec_ws_read" ||
    (!coercions.includes("read_end_line_normalized") &&
      !coercions.includes("read_end_line_clamped")) ||
    !isRecord(sanitizedArgs)
  ) {
    return sanitizedArgs;
  }
  let next: Record<string, unknown> = sanitizedArgs;
  const top = clampReviewedSliceMaxLines(next, rawArgs);
  if (top.clamped) {
    next = top.slice as Record<string, unknown>;
  }
  if (Array.isArray(next.reads)) {
    const rawReads = isRecord(rawArgs) && Array.isArray(rawArgs.reads) ? rawArgs.reads : [];
    let readsChanged = false;
    const updatedReads = next.reads.map((entry, index) => {
      const res = clampReviewedSliceMaxLines(entry, rawReads[index]);
      if (res.clamped) readsChanged = true;
      return res.slice;
    });
    if (readsChanged) {
      next = { ...next, reads: updatedReads };
    }
  }
  return next;
};

const segmentsEscapeBelowBase = (rawSegments: ReadonlyArray<string>): boolean => {
  let depth = 0;
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) return true;
    } else {
      depth += 1;
    }
  }
  return false;
};

const extractEffectErrorMessage = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error && squashed.message.trim().length > 0) {
    return squashed.message.trim();
  }
  if (isRecord(squashed) && typeof squashed.message === "string" && squashed.message.length > 0) {
    return squashed.message;
  }
  return Cause.pretty(cause);
};

const resolveReviewedWorkspacePath = (
  rawPath: unknown,
  expectedRoot: string,
  knownPaths?: ReadonlyArray<string>,
): string | undefined => {
  if (typeof rawPath !== "string") return undefined;
  if (rawPath.includes("\0") || /[\r\n]/.test(rawPath)) return undefined;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return undefined;
  const rootNorm = normalizeAbsolutePath(expectedRoot, true);
  if (rootNorm === undefined) return undefined;
  const isWin = rootNorm.prefix !== "";
  let pre = trimmed.replaceAll("\\", "/");
  if (isWin && /^\/[a-zA-Z]:(\/|$)/.test(pre)) {
    pre = pre.slice(1);
  }
  if (/^[a-zA-Z]:(?![/]|$)/.test(pre)) return undefined;
  if (!pre.startsWith("//")) {
    pre = pre.replace(/\/+/g, "/");
  }
  const isAbs = pre.startsWith("/") || /^[a-zA-Z]:(\/|$)/.test(pre) || pre.startsWith("//");
  if (isAbs) {
    const rootSlash = normalizedPathToString(rootNorm);
    const cmpRoot = isWin ? rootSlash.toLowerCase() : rootSlash;
    const cmpPre = isWin ? pre.toLowerCase() : pre;
    const prefix = cmpRoot === "/" ? "/" : `${cmpRoot}/`;
    if (cmpPre === cmpRoot || !cmpPre.startsWith(prefix)) return undefined;
    const remainder = pre.slice(prefix.length);
    if (segmentsEscapeBelowBase(remainder.split("/"))) return undefined;
    const targetNorm = normalizeAbsolutePath(pre, true);
    if (
      targetNorm === undefined ||
      targetNorm.prefix !== rootNorm.prefix ||
      targetNorm.segments.length <= rootNorm.segments.length
    ) {
      return undefined;
    }
    for (let i = 0; i < rootNorm.segments.length; i++) {
      const a = targetNorm.segments[i]!;
      const b = rootNorm.segments[i]!;
      if (isWin ? a.toLowerCase() !== b.toLowerCase() : a !== b) return undefined;
    }
    const rel = targetNorm.segments.slice(rootNorm.segments.length).join("/");
    if (rel.length === 0) return undefined;
    if (isWin && knownPaths !== undefined) {
      const matched = knownPaths.find((candidate) => candidate.toLowerCase() === rel.toLowerCase());
      if (matched !== undefined) return matched;
    }
    return rel;
  }
  if (segmentsEscapeBelowBase(pre.split("/"))) return undefined;
  const resolved = resolveAgainstBase(pre, rootNorm, true);
  if (
    resolved === undefined ||
    resolved.prefix !== rootNorm.prefix ||
    resolved.segments.length <= rootNorm.segments.length
  ) {
    return undefined;
  }
  for (let i = 0; i < rootNorm.segments.length; i++) {
    const a = resolved.segments[i]!;
    const b = rootNorm.segments[i]!;
    if (isWin ? a.toLowerCase() !== b.toLowerCase() : a !== b) return undefined;
  }
  const rel = resolved.segments.slice(rootNorm.segments.length).join("/");
  if (rel.length === 0) return undefined;
  if (isWin && knownPaths !== undefined) {
    const matched = knownPaths.find((candidate) => candidate.toLowerCase() === rel.toLowerCase());
    if (matched !== undefined) return matched;
  }
  return rel;
};

const resolveReviewedSubdirOrRoot = (
  rawCwd: string,
  expectedRoot: string,
):
  | { readonly ok: true; readonly cwd: string; readonly matchesLeaderRoot: boolean }
  | { readonly ok: false; readonly error: string } => {
  const denied = "capability_denied: Requested cwd must be within the calling thread's workspace.";
  if (rawCwd.includes("\0") || /[\r\n]/.test(rawCwd) || rawCwd.trim().length === 0) {
    return { ok: false, error: denied };
  }
  if (equalReviewedRoot(rawCwd, expectedRoot)) {
    return { ok: true, cwd: expectedRoot, matchesLeaderRoot: true };
  }
  const subRel = resolveReviewedWorkspacePath(rawCwd, expectedRoot);
  if (subRel === undefined) {
    return { ok: false, error: denied };
  }
  const isWin = platformForRoot(expectedRoot) === "win32";
  const sep = isWin ? "\\" : "/";
  const base = expectedRoot.replace(/[\\/]+$/, "");
  const joined = `${base}${sep}${isWin ? subRel.replaceAll("/", "\\") : subRel}`;
  return { ok: true, cwd: joined, matchesLeaderRoot: false };
};

type ParsedReviewedDiffInput = {
  readonly offset: number;
  readonly column: number;
  readonly maxLines: number;
  readonly requestedBase: string | undefined;
  readonly normalizedPaths: ReadonlyArray<string>;
  readonly statOnly: boolean;
  readonly staged: boolean;
  readonly receiptId: string | undefined;
};

type PreparedReviewedRequest =
  | {
      readonly ok: true;
      readonly args: Record<string, unknown>;
      readonly diff?: ParsedReviewedDiffInput;
    }
  | { readonly ok: false; readonly error: string };

const prepareReviewedRequest = (
  toolName: string,
  rawInput: unknown,
  expectedRoot: string | undefined,
  knownPaths?: ReadonlyArray<string>,
): PreparedReviewedRequest => {
  const spec = ecToolSpecs.get(toolName);
  if (spec === undefined) {
    return { ok: true, args: isRecord(rawInput) ? { ...rawInput } : {} };
  }
  if (!isRecord(rawInput)) {
    return {
      ok: false,
      error: `Invalid parameters for tool '${toolName}': expected an object.`,
    };
  }
  const sanitizerCtx =
    expectedRoot !== undefined ? sanitizerContextForRoot(expectedRoot) : undefined;
  const rawSanitized = sanitizeToolArguments(toolName, rawInput, sanitizerCtx);
  const clampedArgs = clampSynthesizedReadArgs(
    toolName,
    rawInput,
    rawSanitized.args,
    rawSanitized.coercions,
  );
  if (!isRecord(clampedArgs)) {
    return {
      ok: false,
      error: `Invalid parameters for tool '${toolName}': expected an object.`,
    };
  }

  const unknownKeys = Object.keys(clampedArgs).filter((key) => !spec.acceptedKeys.has(key));
  if (unknownKeys.length > 0) {
    const named = unknownKeys.slice(0, 5).map((key) => JSON.stringify(key.slice(0, 64)));
    const more =
      unknownKeys.length > named.length ? ` and ${unknownKeys.length - named.length} more` : "";
    return {
      ok: false,
      error: `Invalid parameters for tool '${toolName}': Unknown argument${unknownKeys.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${spec.advertisedText}.`,
    };
  }

  const decoded = spec.decode(clampedArgs);
  if (Option.isNone(decoded) || !isRecord(decoded.value)) {
    return { ok: false, error: `Invalid parameters for tool '${toolName}'.` };
  }
  const args: Record<string, unknown> = { ...decoded.value };

  if (toolName === "ec_ws_read") {
    const hasPath = args.path !== undefined;
    const hasSingleParam = hasAnySingleReadParam(args);
    const hasReads = args.reads !== undefined;
    if (hasReads && (hasPath || hasSingleParam)) {
      return {
        ok: false,
        error:
          "invalid_request: Pass either top-level `path` (with optional line range or `symbol`) or `reads`, not both.",
      };
    }
    if (!hasReads && !hasPath) {
      return {
        ok: false,
        error: "invalid_request: Pass `path` or a non-empty `reads` array.",
      };
    }
    if (!hasReads && args.symbol !== undefined && hasExplicitReadLineBounds(args)) {
      return {
        ok: false,
        error:
          "invalid_request: Cannot combine `symbol` with `start_line` or `end_line`. Pass either `symbol` (with optional `context_lines`/`max_lines`) or a line range.",
      };
    }
    if (hasReads) {
      if (!Array.isArray(args.reads) || args.reads.length === 0) {
        return {
          ok: false,
          error: `invalid_request: \`reads\` must contain between 1 and ${WORKSPACE_MAX_BATCH_READ_SLICES} slices.`,
        };
      }
      if (args.reads.length > WORKSPACE_MAX_BATCH_READ_SLICES) {
        return {
          ok: false,
          error: `invalid_request: \`reads\` accepts at most ${WORKSPACE_MAX_BATCH_READ_SLICES} slices (got ${args.reads.length}). Split into smaller batches.`,
        };
      }
      for (let index = 0; index < args.reads.length; index++) {
        const slice = args.reads[index];
        if (!isRecord(slice) || typeof slice.path !== "string" || slice.path.trim().length === 0) {
          return {
            ok: false,
            error: `invalid_request: reads[${index}] must specify a non-empty string path.`,
          };
        }
        if (slice.symbol !== undefined && hasExplicitReadLineBounds(slice)) {
          return {
            ok: false,
            error: `invalid_request: reads[${index}] ('${slice.path}'): Cannot combine \`symbol\` with \`start_line\` or \`end_line\`. Pass either \`symbol\` (with optional \`context_lines\`/\`max_lines\`) or a line range.`,
          };
        }
      }
    }
    if (expectedRoot !== undefined) {
      if (typeof args.root === "string" && args.root.trim().length > 0) {
        if (!equalReviewedRoot(args.root, expectedRoot)) {
          return {
            ok: false,
            error: `invalid_request: Workspace root '${args.root}' is not allowed. Allowed roots: ${expectedRoot}.`,
          };
        }
        args.root = expectedRoot;
      }
      if (!hasReads) {
        const rel = resolveReviewedWorkspacePath(args.path, expectedRoot, knownPaths);
        if (rel === undefined) {
          return {
            ok: false,
            error: `invalid_request: Path '${String(args.path)}' escapes the workspace.`,
          };
        }
        args.path = rel;
      } else {
        const rewritten: Array<Record<string, unknown>> = [];
        for (let index = 0; index < (args.reads as ReadonlyArray<unknown>).length; index++) {
          const slice = (args.reads as ReadonlyArray<Record<string, unknown>>)[index]!;
          const rel = resolveReviewedWorkspacePath(slice.path, expectedRoot, knownPaths);
          if (rel === undefined) {
            return {
              ok: false,
              error: `invalid_request: reads[${index}] ('${String(slice.path)}'): Path '${String(slice.path)}' escapes the workspace.`,
            };
          }
          rewritten.push({ ...slice, path: rel });
        }
        args.reads = rewritten;
      }
    }
    return { ok: true, args };
  }

  if (toolName === "ec_ws_replace") {
    if (expectedRoot !== undefined) {
      if (typeof args.root === "string" && args.root.trim().length > 0) {
        if (!equalReviewedRoot(args.root, expectedRoot)) {
          return {
            ok: false,
            error: `invalid_request: Workspace root '${args.root}' is not allowed. Allowed roots: ${expectedRoot}.`,
          };
        }
        args.root = expectedRoot;
      }
      const rel = resolveReviewedWorkspacePath(args.path, expectedRoot, knownPaths);
      if (rel === undefined) {
        return {
          ok: false,
          error: `invalid_request: Path '${String(args.path)}' escapes the workspace.`,
        };
      }
      args.path = rel;
    }
    return { ok: true, args };
  }

  if (toolName === "ec_diff") {
    const cursorExit = Effect.runSyncExit(
      parseDiffCursor(typeof args.cursor === "string" ? args.cursor : undefined),
    );
    if (Exit.isFailure(cursorExit)) {
      return {
        ok: false,
        error: `invalid_request: ${extractEffectErrorMessage(cursorExit.cause)}`,
      };
    }
    const { offset, column } = cursorExit.value;
    const rawBaseRef = typeof args.baseRef === "string" ? args.baseRef.trim() : undefined;
    const rawBaseSha = typeof args.baseSha === "string" ? args.baseSha.trim() : undefined;
    if (rawBaseRef !== undefined && rawBaseSha !== undefined && rawBaseRef !== rawBaseSha) {
      return {
        ok: false,
        error: "invalid_request: Conflicting parameters: baseRef and baseSha differ.",
      };
    }
    const requestedBase = rawBaseRef ?? rawBaseSha;
    if (
      requestedBase !== undefined &&
      (requestedBase.length === 0 ||
        requestedBase.startsWith("-") ||
        /[\s\x00-\x1f\x7f]/.test(requestedBase))
    ) {
      return {
        ok: false,
        error: `invalid_request: Invalid baseRef '${String(args.baseRef ?? args.baseSha)}'.`,
      };
    }
    const receiptId = typeof args.receiptId === "string" ? args.receiptId : undefined;
    const staged = args.staged === true;
    if (
      receiptId !== undefined &&
      (args.baseRef !== undefined || args.baseSha !== undefined || args.staged !== undefined)
    ) {
      return {
        ok: false,
        error:
          "invalid_request: Cannot combine 'receiptId' with 'baseRef', 'baseSha', or 'staged'.",
      };
    }
    if (staged && requestedBase !== undefined) {
      return {
        ok: false,
        error: "invalid_request: Cannot combine 'staged' with 'baseRef'.",
      };
    }
    if (receiptId === undefined && expectedRoot !== undefined) {
      if (typeof args.root === "string" && args.root.trim().length > 0) {
        if (!equalReviewedRoot(args.root, expectedRoot)) {
          return {
            ok: false,
            error: `invalid_request: Workspace root '${args.root}' is not allowed. Allowed roots: ${expectedRoot}.`,
          };
        }
        args.root = expectedRoot;
      }
    }
    const normalizedPaths: Array<string> = [];
    if (Array.isArray(args.paths)) {
      const seen = new Set<string>();
      for (const entry of args.paths) {
        const specPath = normalizeReviewedDiffPath(entry, expectedRoot ?? "");
        if (specPath === undefined) {
          return {
            ok: false,
            error: `invalid_request: Path '${String(entry)}' must be relative to the workspace root.`,
          };
        }
        if (!seen.has(specPath)) {
          seen.add(specPath);
          normalizedPaths.push(specPath);
        }
      }
      args.paths = normalizedPaths;
    }
    const maxLines = typeof args.maxLines === "number" ? args.maxLines : DEFAULT_DIFF_MAX_LINES;
    return {
      ok: true,
      args,
      diff: {
        offset,
        column,
        maxLines,
        requestedBase,
        normalizedPaths,
        statOnly: args.statOnly === true,
        staged,
        receiptId,
      },
    };
  }

  if (toolName === "ec_verify_diff") {
    if (
      args.candidate !== undefined &&
      (args.baseRef !== undefined ||
        args.paths !== undefined ||
        args.scopedOnly !== undefined ||
        args.verifyCmd !== undefined)
    ) {
      return {
        ok: false,
        error:
          "invalid_request: Candidate mode does not accept baseRef, paths, scopedOnly, or verifyCmd.",
      };
    }
    if (typeof args.cwd === "string" && expectedRoot !== undefined) {
      const cwdRes = resolveReviewedSubdirOrRoot(args.cwd, expectedRoot);
      if (!cwdRes.ok) return { ok: false, error: cwdRes.error };
      args.cwd = cwdRes.cwd;
    }
    if (Array.isArray(args.paths)) {
      const normalized = normalizeScopedReviewPaths(args.paths as ReadonlyArray<string>);
      if (!normalized.ok) {
        return {
          ok: false,
          error: `invalid_request: Invalid scoped verification path "${normalized.invalidPath}": ${normalized.reason}`,
        };
      }
      if (normalized.paths.length === 0) {
        return {
          ok: false,
          error:
            "invalid_request: Explicit 'paths' selection must contain at least one path; omit 'paths' to verify the full diff.",
        };
      }
      args.paths = [...normalized.paths];
    }
    return { ok: true, args };
  }

  if (toolName === "ec_checklist") {
    const restoreCandidateReceiptIds = (
      rawList: unknown,
      decodedList: unknown,
    ):
      | { readonly ok: true; readonly value: ReadonlyArray<VerificationEvidence> }
      | { readonly ok: false; readonly error: string }
      | undefined => {
      if (!Array.isArray(rawList) || !Array.isArray(decodedList)) return undefined;
      if (rawList.length !== decodedList.length) return undefined;
      let changed = false;
      const out: Array<VerificationEvidence> = [];
      for (let i = 0; i < decodedList.length; i++) {
        const rawEntry = rawList[i];
        const decodedEntry = decodedList[i] as VerificationEvidence;
        if (isRecord(rawEntry) && rawEntry.candidateReceiptId !== undefined) {
          const full = decodeVerificationEvidenceOption({
            ...decodedEntry,
            candidateReceiptId: rawEntry.candidateReceiptId,
          });
          if (Option.isNone(full)) {
            return { ok: false, error: "Invalid verificationEvidence entry on checklist item." };
          }
          out.push(full.value);
          changed = true;
        } else {
          out.push(decodedEntry);
        }
      }
      return changed ? { ok: true, value: out } : undefined;
    };
    const topRestored = restoreCandidateReceiptIds(
      clampedArgs.verificationEvidence,
      args.verificationEvidence,
    );
    if (topRestored !== undefined) {
      if (!topRestored.ok) return { ok: false, error: topRestored.error };
      args.verificationEvidence = topRestored.value;
    }
    if (Array.isArray(clampedArgs.items) && Array.isArray(args.items)) {
      const nextItems: Array<Record<string, unknown>> = [];
      let itemsChanged = false;
      for (let i = 0; i < args.items.length; i++) {
        const rawItem = clampedArgs.items[i];
        const decodedItem = args.items[i] as Record<string, unknown>;
        const itemRestored = isRecord(rawItem)
          ? restoreCandidateReceiptIds(
              rawItem.verificationEvidence,
              decodedItem.verificationEvidence,
            )
          : undefined;
        if (itemRestored !== undefined) {
          if (!itemRestored.ok) return { ok: false, error: itemRestored.error };
          nextItems.push({ ...decodedItem, verificationEvidence: itemRestored.value });
          itemsChanged = true;
        } else {
          nextItems.push(decodedItem);
        }
      }
      if (itemsChanged) args.items = nextItems;
    }
    return { ok: true, args };
  }

  return { ok: true, args };
};

const REPLACE_EXCERPT_RADIUS = 80;
const REPLACE_LINE_DRIFT_WINDOW = 5;
const REPLACE_MULTILINE_LINE_MAX_CHARS = 240;
const UNRESOLVED_REVIEWED_MUTATION_KEY = "<unresolved>";

const reviewedKnownFixturePaths = (state: FixtureState): ReadonlyArray<string> => [
  ...new Set([...state.authoredFiles.keys(), ...state.trackedPaths, ...state.files.keys()]),
];

const invalidateUnresolvedReviewedMutation = (
  state: FixtureState,
  callIndex?: number,
): ReadonlyArray<string> => {
  const all = [...markAllFixtureTrackedUnknown(state, callIndex)];
  markFixtureUnknown(state, UNRESOLVED_REVIEWED_MUTATION_KEY, callIndex);
  if (!all.includes(UNRESOLVED_REVIEWED_MUTATION_KEY)) {
    all.push(UNRESOLVED_REVIEWED_MUTATION_KEY);
  }
  return all;
};

const normalizeReplaceLineEndings = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

type ComputedWorkspaceReplace =
  | {
      readonly ok: true;
      readonly relPath: string;
      readonly line: number;
      readonly endLine: number;
      readonly removedLines: number;
      readonly addedLines: number;
      readonly before: string;
      readonly after: string;
      readonly changed: boolean;
      readonly nextContent: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

const computeReviewedWorkspaceReplace = (
  args: Readonly<Record<string, unknown>>,
  files: ReadonlyMap<string, string>,
  unknownFiles: ReadonlySet<string>,
): ComputedWorkspaceReplace => {
  const relPath = typeof args.path === "string" ? args.path : undefined;
  const rawLine = args.line;
  if (
    rawLine !== undefined &&
    (typeof rawLine !== "number" || !Number.isInteger(rawLine) || rawLine < 1)
  ) {
    return {
      ok: false,
      code: "invalid_request",
      message: `Line must be a positive 1-based integer, got ${String(rawLine)}.`,
    };
  }
  const line = rawLine;
  const oldText = args.old;
  const newText = args.new;
  if (
    relPath === undefined ||
    relPath.length === 0 ||
    typeof oldText !== "string" ||
    typeof newText !== "string"
  ) {
    return {
      ok: false,
      code: "invalid_request",
      message: "ec_ws_replace requires valid path, old, and new strings.",
    };
  }
  if (unknownFiles.has(relPath)) {
    return {
      ok: false,
      code: "invalid_request",
      message: `Workspace file '${relPath}' has unknown state.`,
    };
  }
  const raw = files.get(relPath);
  if (raw === undefined) {
    if (oldText === "") {
      if (line !== undefined && line !== 1) {
        return {
          ok: false,
          code: "invalid_request",
          message: "A missing file can only start at line 1.",
        };
      }
      const lines =
        newText === "" ? [] : normalizeReplaceLineEndings(newText).replace(/\n$/, "").split("\n");
      return {
        ok: true,
        relPath,
        line: 1,
        endLine: Math.max(1, lines.length),
        removedLines: 0,
        addedLines: lines.length,
        before: "",
        after: lines
          .map((entry) =>
            entry.length > REPLACE_MULTILINE_LINE_MAX_CHARS
              ? `${entry.slice(0, REPLACE_MULTILINE_LINE_MAX_CHARS)}...`
              : entry,
          )
          .join("\n"),
        changed: true,
        nextContent: newText,
      };
    }
    return {
      ok: false,
      code: "not_found",
      message: `Workspace file '${relPath}' not found.`,
    };
  }
  if (oldText.length === 0) {
    return {
      ok: false,
      code: "invalid_request",
      message: `Workspace file '${relPath}' already exists; pass non-empty old text.`,
    };
  }

  const hasBom = raw.startsWith("\ufeff");
  const rawBody = hasBom ? raw.slice(1) : raw;
  let normBody: string;
  let normToRaw: Int32Array | null;
  let detectedEol: "\r\n" | "\n";
  if (!rawBody.includes("\r")) {
    normBody = rawBody;
    normToRaw = null;
    detectedEol = "\n";
  } else {
    normBody = normalizeReplaceLineEndings(rawBody);
    normToRaw = new Int32Array(normBody.length + 1);
    let crlfCount = 0;
    let lfCount = 0;
    let normPos = 0;
    for (let rawPos = 0; rawPos < rawBody.length;) {
      normToRaw[normPos] = rawPos;
      const ch = rawBody.charCodeAt(rawPos);
      if (ch === 0x0d) {
        if (rawPos + 1 < rawBody.length && rawBody.charCodeAt(rawPos + 1) === 0x0a) {
          crlfCount += 1;
          rawPos += 2;
        } else {
          rawPos += 1;
        }
      } else {
        if (ch === 0x0a) lfCount += 1;
        rawPos += 1;
      }
      normPos += 1;
    }
    normToRaw[normPos] = rawBody.length;
    detectedEol = crlfCount > lfCount ? "\r\n" : "\n";
  }
  const hadTrailingNewline = normBody.endsWith("\n");

  const lineStarts: Array<number> = [];
  const lineContentEnds: Array<number> = [];
  const lineFullEnds: Array<number> = [];
  for (let start = 0; start < normBody.length;) {
    const nl = normBody.indexOf("\n", start);
    if (nl === -1) {
      lineStarts.push(start);
      lineContentEnds.push(normBody.length);
      lineFullEnds.push(normBody.length);
      break;
    }
    lineStarts.push(start);
    lineContentEnds.push(nl);
    lineFullEnds.push(nl + 1);
    start = nl + 1;
  }
  const lineCount = lineStarts.length;

  const lineNumberAtOffset = (offset: number): number => {
    let lo = 0;
    let hi = lineCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (lineStarts[mid]! <= offset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo + 1;
  };

  const normOld = normalizeReplaceLineEndings(oldText);
  const normNew = normalizeReplaceLineEndings(newText);

  const findMatchesStartingInLineRange = (
    firstLine: number,
    lastLine: number,
    maxCount: number,
  ): Array<number> => {
    if (lineCount === 0 || firstLine > lastLine) return [];
    const startOffset = lineStarts[firstLine - 1]!;
    const endOffsetExclusive = lineFullEnds[lastLine - 1]!;
    const matchesAt: Array<number> = [];
    for (let searchFrom = startOffset; searchFrom < endOffsetExclusive;) {
      const at = normBody.indexOf(normOld, searchFrom);
      if (at === -1 || at >= endOffsetExclusive) break;
      matchesAt.push(at);
      if (matchesAt.length >= maxCount) break;
      searchFrom = at + 1;
    }
    return matchesAt;
  };

  let matchStart: number;
  let matchedLine: number;
  if (line !== undefined) {
    if (line > lineCount) {
      return {
        ok: false,
        code: "invalid_request",
        message: `Workspace file '${relPath}': Line ${line} does not exist (file has ${lineCount} ${lineCount === 1 ? "line" : "lines"}).`,
      };
    }
    const windowStart = Math.max(1, line - REPLACE_LINE_DRIFT_WINDOW);
    const windowEnd = Math.min(lineCount, line + REPLACE_LINE_DRIFT_WINDOW);
    const exactMatches = findMatchesStartingInLineRange(line, line, 2);
    if (exactMatches.length === 1) {
      matchStart = exactMatches[0]!;
      matchedLine = line;
    } else if (exactMatches.length > 1) {
      return {
        ok: false,
        code: "invalid_request",
        message: `Workspace file '${relPath}': Line ${line} contains the search text more than once.`,
      };
    } else {
      const windowMatches = findMatchesStartingInLineRange(windowStart, windowEnd, 2);
      if (windowMatches.length === 1) {
        matchStart = windowMatches[0]!;
        matchedLine = lineNumberAtOffset(matchStart);
      } else if (windowMatches.length === 0) {
        return {
          ok: false,
          code: "invalid_request",
          message: `Workspace file '${relPath}': Line ${line} does not contain the search text (also checked L${windowStart}-${windowEnd}).`,
        };
      } else {
        return {
          ok: false,
          code: "invalid_request",
          message: `Workspace file '${relPath}': Search text matched multiple times near line ${line} (L${windowStart}-${windowEnd}).`,
        };
      }
    }
  } else {
    const allMatches = findMatchesStartingInLineRange(1, lineCount, 2);
    if (allMatches.length === 1) {
      matchStart = allMatches[0]!;
      matchedLine = lineNumberAtOffset(matchStart);
    } else if (allMatches.length === 0) {
      return {
        ok: false,
        code: "invalid_request",
        message: `Workspace file '${relPath}': Search text was not found in the file.`,
      };
    } else {
      return {
        ok: false,
        code: "invalid_request",
        message: `Workspace file '${relPath}': Search text matched multiple locations in the file; supply \`line\` or more surrounding context.`,
      };
    }
  }

  const matchEnd = matchStart + normOld.length;
  let effectiveNormNew = normNew;
  if (
    hadTrailingNewline &&
    matchEnd === normBody.length &&
    normOld.endsWith("\n") &&
    normNew.length > 0 &&
    !normNew.endsWith("\n")
  ) {
    effectiveNormNew = `${normNew}\n`;
  }

  const firstLineIdx = matchedLine - 1;
  const prefixOnFirstLine = normBody.slice(lineStarts[firstLineIdx]!, matchStart);
  const lastCharLineIdx = lineNumberAtOffset(matchEnd - 1) - 1;
  let endLine: number;
  let beforeLines: Array<string>;
  let afterLines: Array<string>;
  if (!normOld.endsWith("\n") || matchEnd < lineFullEnds[lastCharLineIdx]!) {
    endLine = lastCharLineIdx + 1;
    const suffixOnLastLine = normBody.slice(matchEnd, lineContentEnds[lastCharLineIdx]!);
    beforeLines = (prefixOnFirstLine + normOld + suffixOnLastLine).split("\n");
    afterLines = (prefixOnFirstLine + effectiveNormNew + suffixOnLastLine).split("\n");
  } else {
    const beforeCore = (prefixOnFirstLine + normOld.slice(0, -1)).split("\n");
    const afterRaw = prefixOnFirstLine + effectiveNormNew;
    if (afterRaw === "") {
      endLine = lastCharLineIdx + 1;
      beforeLines = beforeCore;
      afterLines = [];
    } else if (afterRaw.endsWith("\n") || lastCharLineIdx + 1 >= lineCount) {
      endLine = lastCharLineIdx + 1;
      beforeLines = beforeCore;
      afterLines = (afterRaw.endsWith("\n") ? afterRaw.slice(0, -1) : afterRaw).split("\n");
    } else {
      endLine = lastCharLineIdx + 2;
      const nextLine = normBody.slice(
        lineStarts[lastCharLineIdx + 1]!,
        lineContentEnds[lastCharLineIdx + 1]!,
      );
      beforeLines = [...beforeCore, nextLine];
      afterLines = (afterRaw + nextLine).split("\n");
    }
  }
  const removedLines = beforeLines.length;
  const addedLines = afterLines.length;

  let before: string;
  let after: string;
  if (removedLines === 1 && addedLines === 1) {
    const excerpt = (text: string, matchOffset: number, matchLength: number) =>
      text.slice(
        Math.max(0, matchOffset - REPLACE_EXCERPT_RADIUS),
        Math.min(text.length, matchOffset + matchLength + REPLACE_EXCERPT_RADIUS),
      );
    const oldSpanLength = normOld.endsWith("\n") ? normOld.length - 1 : normOld.length;
    const newSpanLength = effectiveNormNew.endsWith("\n")
      ? effectiveNormNew.length - 1
      : effectiveNormNew.length;
    before = excerpt(beforeLines[0]!, prefixOnFirstLine.length, oldSpanLength);
    after = excerpt(afterLines[0]!, prefixOnFirstLine.length, newSpanLength);
  } else {
    const clipLine = (text: string) =>
      text.length > REPLACE_MULTILINE_LINE_MAX_CHARS
        ? `${text.slice(0, REPLACE_MULTILINE_LINE_MAX_CHARS)}...`
        : text;
    before = beforeLines.map(clipLine).join("\n");
    after = afterLines.map(clipLine).join("\n");
  }

  if (normOld === effectiveNormNew) {
    return {
      ok: true,
      relPath,
      line: matchedLine,
      endLine,
      removedLines,
      addedLines,
      before,
      after,
      changed: false,
      nextContent: raw,
    };
  }

  const encodedNew =
    detectedEol === "\r\n" ? effectiveNormNew.replaceAll("\n", "\r\n") : effectiveNormNew;
  const rawMatchStart = normToRaw ? normToRaw[matchStart]! : matchStart;
  const rawMatchEnd = normToRaw ? normToRaw[matchEnd]! : matchEnd;
  const splicedBody = rawBody.slice(0, rawMatchStart) + encodedNew + rawBody.slice(rawMatchEnd);
  return {
    ok: true,
    relPath,
    line: matchedLine,
    endLine,
    removedLines,
    addedLines,
    before,
    after,
    changed: true,
    nextContent: hasBom ? `\ufeff${splicedBody}` : splicedBody,
  };
};

const getReviewedChecklistItemId = (
  verifySpec: typeof McpToolUseCallWithAlternatives.Type,
): string | undefined => {
  const raw = verifySpec.args?.checklistItemId;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
};

type ReviewedCheckoutEvidence = NonNullable<ReviewVerifyDiffResult["checkoutEvidence"]>;

type StoredReviewedCheckoutEvidence = {
  readonly evidence: ReviewedCheckoutEvidence;
  readonly policy: string;
  readonly fixtureGeneration: number;
};

type ReviewedHostEvidenceRecord = {
  readonly exactIdentities: ReadonlySet<string>;
  readonly signatures: ReadonlySet<string>;
};

type ReviewedChecklistState = {
  readonly items: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly revision: number;
  readonly nextGeneratedId: number;
  readonly checkoutEvidenceByItemId: ReadonlyMap<string, StoredReviewedCheckoutEvidence>;
  readonly archivedEvidenceByItemId: ReadonlyMap<string, ReadonlyArray<VerificationEvidence>>;
  readonly publishedHostEvidenceByItemId: ReadonlyMap<string, ReviewedHostEvidenceRecord>;
  readonly manualEvidenceByItemId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly reassignmentCountByItemId: ReadonlyMap<string, number>;
  readonly recordedRevision?: string | undefined;
};

const SYNTHETIC_CHECKLIST_REVISION_RE = /^r[1-9]\d*$/;
const isSyntheticChecklistRevision = (normalizedRevision: string): boolean =>
  SYNTHETIC_CHECKLIST_REVISION_RE.test(normalizedRevision);

const FORGED_REVIEWED_CANDIDATE_EVIDENCE_MESSAGE =
  "Checklist verificationEvidence cannot supply candidateReceiptId; candidate evidence is recorded by the host.";

const reviewedEvidenceIdentity = (entry: VerificationEvidence): string =>
  JSON.stringify(
    Object.entries(entry)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );

const reviewedHostDiffVerifiedSignature = (entry: VerificationEvidence): string | undefined => {
  if (
    entry.kind !== "diff_verified" ||
    entry.receiptId !== undefined ||
    entry.candidateReceiptId !== undefined ||
    entry.verifierRole !== undefined
  ) {
    return undefined;
  }
  return JSON.stringify([entry.passed, entry.summary, entry.command ?? ""]);
};

const isIdentifiableHostDiffVerifiedEntry = (
  state: ReviewedChecklistState,
  itemId: string,
  entry: VerificationEvidence,
): boolean => {
  const sig = reviewedHostDiffVerifiedSignature(entry);
  if (sig === undefined) return false;
  const published = state.publishedHostEvidenceByItemId.get(itemId);
  if (published === undefined) return false;
  const identity = reviewedEvidenceIdentity(entry);
  if (published.exactIdentities.has(identity)) return true;
  if (state.manualEvidenceByItemId.get(itemId)?.has(identity) === true) return false;
  return published.signatures.has(sig);
};

const archivedReviewedEvidenceKey = (entry: VerificationEvidence): string =>
  entry.candidateReceiptId === undefined
    ? JSON.stringify([
        entry.kind,
        entry.passed,
        entry.summary,
        entry.recordedAt,
        entry.command,
        entry.receiptId,
        entry.verifierRole,
      ])
    : JSON.stringify([entry.kind, entry.candidateReceiptId]);

const hasForgedReviewedCandidateEvidence = (
  visible: ReadonlyArray<VerificationEvidence> | undefined,
  archived: ReadonlyArray<VerificationEvidence> | undefined,
  incoming: ReadonlyArray<VerificationEvidence> | undefined,
): boolean => {
  const supplied = (incoming ?? []).filter((entry) => entry.candidateReceiptId !== undefined);
  if (supplied.length === 0) return false;
  const persisted = new Set(
    [...(visible ?? []), ...(archived ?? [])].map(reviewedEvidenceIdentity),
  );
  return supplied.some((entry) => !persisted.has(reviewedEvidenceIdentity(entry)));
};

const mergeReviewedVerificationEvidence = (
  existing: ReadonlyArray<VerificationEvidence> | undefined,
  incoming: ReadonlyArray<VerificationEvidence> | undefined,
): ReadonlyArray<VerificationEvidence> | undefined => {
  if (incoming === undefined || incoming.length === 0) return existing;
  const combined: Array<VerificationEvidence> = [...(existing ?? [])];
  for (const item of incoming) {
    const duplicate = combined.some((candidate) => {
      if (item.candidateReceiptId !== undefined || candidate.candidateReceiptId !== undefined) {
        return (
          candidate.kind === item.kind && candidate.candidateReceiptId === item.candidateReceiptId
        );
      }
      return (
        (item.receiptId !== undefined && candidate.receiptId === item.receiptId) ||
        (candidate.kind === item.kind &&
          candidate.passed === item.passed &&
          candidate.summary === item.summary &&
          candidate.command === item.command &&
          candidate.recordedAt === item.recordedAt)
      );
    });
    if (!duplicate) {
      combined.push(item);
    }
  }
  return combined.slice(-MAX_VERIFICATION_EVIDENCE_PER_ITEM);
};

const archiveReviewedEvidence = (
  existing: ReadonlyArray<VerificationEvidence> | undefined,
  ...batches: ReadonlyArray<ReadonlyArray<VerificationEvidence> | undefined>
): ReadonlyArray<VerificationEvidence> | undefined => {
  const prior = [...(existing ?? [])];
  const seen = new Set(prior.map(archivedReviewedEvidenceKey));
  for (const batch of batches) {
    for (const entry of batch ?? []) {
      const key = archivedReviewedEvidenceKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      prior.push(entry);
    }
  }
  if (prior.length === (existing?.length ?? 0)) return existing;
  return prior;
};

const decodeReviewedVerificationEvidenceArray = (
  raw: unknown,
):
  | { readonly ok: true; readonly evidence: ReadonlyArray<VerificationEvidence> | undefined }
  | { readonly ok: false; readonly error: string } => {
  if (raw === undefined) return { ok: true, evidence: undefined };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Invalid verificationEvidence entry on checklist item." };
  }
  if (raw.length > MAX_VERIFICATION_EVIDENCE_PER_ITEM) {
    return {
      ok: false,
      error: `Checklist item 'verificationEvidence' must contain at most ${MAX_VERIFICATION_EVIDENCE_PER_ITEM} entries.`,
    };
  }
  const decoded: Array<VerificationEvidence> = [];
  for (const candidate of raw) {
    const option = decodeVerificationEvidenceOption(candidate);
    if (Option.isNone(option)) {
      return { ok: false, error: "Invalid verificationEvidence entry on checklist item." };
    }
    decoded.push(option.value);
  }
  return { ok: true, evidence: decoded };
};

const isChecklistItemStatus = (value: unknown): value is ChecklistItemStatus =>
  value === "pending" ||
  value === "in_progress" ||
  value === "completed" ||
  value === "blocked" ||
  value === "failed";

const toMarkdownChecklistStatus = (status: ChecklistItemStatus): SharedChecklistItemStatus =>
  status === "pending" || status === "completed" ? status : "in_progress";

const asSharedChecklistItems = (
  items: ReadonlyArray<TeamScratchpadChecklistItem>,
): ReadonlyArray<ChecklistItem> =>
  items.map((item) => ({
    id: item.id,
    text: item.text,
    status: toMarkdownChecklistStatus(item.status),
    ...(typeof item.owner === "string" && item.owner.trim().length > 0
      ? { owner: item.owner }
      : {}),
    ...(item.claim !== undefined ? { claim: item.claim } : {}),
    ...(item.root !== undefined ? { root: item.root } : {}),
    ...(item.files !== undefined ? { files: item.files } : {}),
    ...(item.dependsOn !== undefined ? { dependsOn: item.dependsOn } : {}),
    ...(item.verifyCmd !== undefined ? { verifyCmd: item.verifyCmd } : {}),
    ...(item.acceptanceCriteria !== undefined
      ? { acceptanceCriteria: item.acceptanceCriteria }
      : {}),
    ...(item.baseSha !== undefined ? { baseSha: item.baseSha } : {}),
  }));

const canonicalizeChecklistItemScope = (
  item: Readonly<Record<string, unknown>>,
  expectedRoot: string | undefined,
): Readonly<Record<string, unknown>> =>
  expectedRoot !== undefined
    ? sanitizeToolArguments("ec_checklist", item, sanitizerContextForRoot(expectedRoot)).args
    : item;

const toTeamChecklistItem = (
  raw: OrchestrationV2ThreadScratchpadItem,
  expectedRoot: string | undefined,
): TeamScratchpadChecklistItem => {
  const sanitized = canonicalizeChecklistItemScope(
    {
      ...(raw.root !== undefined ? { root: raw.root } : {}),
      ...(raw.files !== undefined ? { files: raw.files } : {}),
    },
    expectedRoot,
  );
  const root =
    typeof sanitized.root === "string" && sanitized.root.trim().length > 0
      ? (normalizeRootPath(sanitized.root) ?? sanitized.root.trim())
      : undefined;
  const files = Array.isArray(sanitized.files)
    ? sanitized.files.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  const seededEvidence =
    raw.verificationEvidence !== undefined && raw.verificationEvidence.length > 0
      ? mergeReviewedVerificationEvidence(undefined, raw.verificationEvidence)
      : undefined;
  return {
    id: raw.id,
    text: raw.text,
    status: raw.status,
    ...(raw.owner !== undefined ? { owner: raw.owner } : {}),
    ...(root !== undefined ? { root } : {}),
    ...(files !== undefined && files.length > 0 ? { files } : {}),
    ...(raw.dependsOn !== undefined && raw.dependsOn.length > 0
      ? { dependsOn: raw.dependsOn }
      : {}),
    ...(raw.verifyCmd !== undefined ? { verifyCmd: raw.verifyCmd } : {}),
    ...(raw.acceptanceCriteria !== undefined ? { acceptanceCriteria: raw.acceptanceCriteria } : {}),
    ...(raw.baseSha !== undefined ? { baseSha: raw.baseSha } : {}),
    ...(seededEvidence !== undefined && seededEvidence.length > 0
      ? { verificationEvidence: seededEvidence }
      : {}),
  };
};

const createReviewedChecklistState = (
  rule: typeof ReviewedEditExpect.Type,
  expectedRoot: string | undefined,
  fallbackItems?: ReadonlyArray<OrchestrationV2ThreadScratchpadItem>,
): ReviewedChecklistState => {
  const sourceItems = rule.initialChecklist ?? fallbackItems;
  if (sourceItems !== undefined && sourceItems.length > 0) {
    const items = sourceItems.map((item) => toTeamChecklistItem(item, expectedRoot));
    const archivedEvidenceByItemId = new Map<string, ReadonlyArray<VerificationEvidence>>();
    const manualEvidenceByItemId = new Map<string, ReadonlySet<string>>();
    for (const item of items) {
      const archived = archiveReviewedEvidence(undefined, item.verificationEvidence);
      if (archived !== undefined && archived.length > 0) {
        archivedEvidenceByItemId.set(item.id, archived);
      }
      if (item.verificationEvidence !== undefined && item.verificationEvidence.length > 0) {
        manualEvidenceByItemId.set(
          item.id,
          new Set(item.verificationEvidence.map(reviewedEvidenceIdentity)),
        );
      }
    }
    return {
      items,
      revision: 1,
      nextGeneratedId: 1,
      checkoutEvidenceByItemId: new Map(),
      archivedEvidenceByItemId,
      publishedHostEvidenceByItemId: new Map(),
      manualEvidenceByItemId,
      reassignmentCountByItemId: new Map(),
      recordedRevision: undefined,
    };
  }
  const targetId = getReviewedChecklistItemId(rule.verify);
  if (targetId === undefined) {
    return {
      items: [],
      revision: 1,
      nextGeneratedId: 1,
      checkoutEvidenceByItemId: new Map(),
      archivedEvidenceByItemId: new Map(),
      publishedHostEvidenceByItemId: new Map(),
      manualEvidenceByItemId: new Map(),
      reassignmentCountByItemId: new Map(),
      recordedRevision: undefined,
    };
  }
  const editRel = normalizeReviewedRelativePath(rule.edit.path, expectedRoot);
  const verifyCmd = normalizeOptionalTrimmed(rule.verifyCmd);
  return {
    items: [
      {
        id: targetId,
        text: targetId,
        status: "in_progress",
        ...(expectedRoot !== undefined ? { root: expectedRoot } : {}),
        ...(editRel !== undefined ? { files: [editRel] } : {}),
        ...(rule.baseSha !== undefined ? { baseSha: rule.baseSha } : {}),
        ...(verifyCmd !== undefined ? { verifyCmd } : {}),
      },
    ],
    revision: 1,
    nextGeneratedId: 1,
    checkoutEvidenceByItemId: new Map(),
    archivedEvidenceByItemId: new Map(),
    publishedHostEvidenceByItemId: new Map(),
    manualEvidenceByItemId: new Map(),
    reassignmentCountByItemId: new Map(),
    recordedRevision: undefined,
  };
};

const reviewedItemPolicy = (
  item: TeamScratchpadChecklistItem,
  items: ReadonlyArray<TeamScratchpadChecklistItem>,
  expectedRoot: string | undefined,
): string =>
  checkoutPolicy(
    item,
    expectedRoot ?? "",
    computeSiblingExemptFiles(item, items, platformForRoot(expectedRoot)),
  );

const computeReviewedTargetPolicy = (
  items: ReadonlyArray<TeamScratchpadChecklistItem>,
  targetId: string | undefined,
  expectedRoot: string | undefined,
): string | undefined => {
  if (targetId === undefined) return undefined;
  const target = items.find((item) => item.id === targetId);
  if (target === undefined) return undefined;
  return reviewedItemPolicy(target, items, expectedRoot);
};

const projectReviewedChecklistItems = (
  state: ReviewedChecklistState,
  expectedRoot: string | undefined,
  currentFixtureGeneration: number,
  onlyCheckoutItemIds?: ReadonlySet<string>,
): ReadonlyArray<TeamScratchpadChecklistItem> => {
  if (state.checkoutEvidenceByItemId.size === 0) return state.items;
  if (onlyCheckoutItemIds !== undefined && onlyCheckoutItemIds.size === 0) return state.items;
  return state.items.map((item) => {
    if (onlyCheckoutItemIds !== undefined && !onlyCheckoutItemIds.has(item.id)) return item;
    const stored = state.checkoutEvidenceByItemId.get(item.id);
    if (stored === undefined) return item;
    const currentPolicy = reviewedItemPolicy(item, state.items, expectedRoot);
    const rootMismatch =
      expectedRoot !== undefined && !equalReviewedRoot(stored.evidence.root, expectedRoot);
    const stale =
      rootMismatch ||
      stored.policy !== currentPolicy ||
      stored.fixtureGeneration !== currentFixtureGeneration;
    const freshness = stale ? ("stale" as const) : stored.evidence.freshness;
    return {
      ...item,
      checkoutEvidence: {
        ...stored.evidence,
        freshness,
      },
    };
  });
};

const checkReviewedVerifyCmdMismatch = (
  state: ReviewedChecklistState,
  args: Readonly<Record<string, unknown>>,
): string | undefined => {
  const checklistItemId =
    typeof args.checklistItemId === "string" && args.checklistItemId.trim().length > 0
      ? args.checklistItemId.trim()
      : undefined;
  if (checklistItemId === undefined) return undefined;
  const linkedItem = state.items.find((item) => item.id === checklistItemId);
  const pinnedVerifyCmd = linkedItem?.verifyCmd?.trim() || undefined;
  if (
    typeof args.verifyCmd === "string" &&
    pinnedVerifyCmd !== undefined &&
    args.verifyCmd.trim() !== pinnedVerifyCmd
  ) {
    return "capability_denied: Custom verifyCmd override must match the linked checklist item's verifyCmd.";
  }
  return undefined;
};

const extractChecklistPatchFields = (
  rec: Readonly<Record<string, unknown>>,
): {
  readonly patch: {
    readonly id?: string | undefined;
    readonly text?: string | undefined;
    readonly status?: SharedChecklistItemStatus | undefined;
    readonly owner?: string | undefined;
    readonly claim?: string | null | undefined;
    readonly root?: string | undefined;
    readonly files?: ReadonlyArray<string> | undefined;
    readonly dependsOn?: ReadonlyArray<string> | undefined;
    readonly verifyCmd?: string | undefined;
    readonly acceptanceCriteria?: string | undefined;
    readonly baseSha?: string | undefined;
  };
  readonly richStatus?: ChecklistItemStatus | undefined;
} => {
  const richStatus = isChecklistItemStatus(rec.status) ? rec.status : undefined;
  const rootRaw = typeof rec.root === "string" ? rec.root : undefined;
  const normalizedRoot =
    rootRaw !== undefined
      ? rootRaw.trim().length > 0
        ? (normalizeRootPath(rootRaw) ?? rootRaw.trim())
        : ""
      : undefined;
  return {
    richStatus,
    patch: {
      ...(typeof rec.id === "string" ? { id: rec.id } : {}),
      ...(typeof rec.text === "string" ? { text: rec.text } : {}),
      ...(richStatus !== undefined ? { status: toMarkdownChecklistStatus(richStatus) } : {}),
      ...(typeof rec.owner === "string" ? { owner: rec.owner } : {}),
      ...(rec.claim === null || typeof rec.claim === "string" ? { claim: rec.claim } : {}),
      ...(normalizedRoot !== undefined ? { root: normalizedRoot } : {}),
      ...(Array.isArray(rec.files)
        ? { files: rec.files.filter((entry): entry is string => typeof entry === "string") }
        : {}),
      ...(Array.isArray(rec.dependsOn)
        ? { dependsOn: rec.dependsOn.filter((entry): entry is string => typeof entry === "string") }
        : {}),
      ...(typeof rec.verifyCmd === "string" ? { verifyCmd: rec.verifyCmd } : {}),
      ...(typeof rec.acceptanceCriteria === "string"
        ? { acceptanceCriteria: rec.acceptanceCriteria }
        : {}),
      ...(typeof rec.baseSha === "string" ? { baseSha: rec.baseSha } : {}),
    },
  };
};

const mergeTeamChecklistItems = (
  prevItems: ReadonlyArray<TeamScratchpadChecklistItem>,
  nextShared: ReadonlyArray<ChecklistItem>,
  statusOverrides: ReadonlyMap<string, ChecklistItemStatus>,
  evidenceOverrides?: ReadonlyMap<string, ReadonlyArray<VerificationEvidence> | undefined>,
): ReadonlyArray<TeamScratchpadChecklistItem> => {
  const prevById = new Map(prevItems.map((item) => [item.id, item]));
  return nextShared.map((item) => {
    const prev = prevById.get(item.id);
    const override = statusOverrides.get(item.id);
    const status: ChecklistItemStatus =
      override !== undefined
        ? override
        : item.status === "in_progress" && (prev?.status === "blocked" || prev?.status === "failed")
          ? prev.status
          : item.status;
    const evidence = evidenceOverrides?.has(item.id)
      ? evidenceOverrides.get(item.id)
      : prev?.verificationEvidence;
    const { owner, ...rest } = item;
    return {
      ...rest,
      ...(owner !== undefined ? { owner } : {}),
      status,
      ...(evidence !== undefined && evidence.length > 0 ? { verificationEvidence: evidence } : {}),
    };
  });
};

type ReviewedChecklistReplayContext = {
  readonly decodedOutput: DecodedChecklistSuccess | undefined;
};

type ReviewedChecklistTransitionResult =
  | {
      readonly ok: true;
      readonly state: ReviewedChecklistState;
      readonly mutated: boolean;
      readonly newlyCompletedIds: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly error: string };

const reduceReviewedChecklistState = (
  state: ReviewedChecklistState,
  rawInput: Readonly<Record<string, unknown>>,
  expectedRoot: string | undefined,
  replay?: ReviewedChecklistReplayContext,
): ReviewedChecklistTransitionResult => {
  const sanitized = canonicalizeChecklistItemScope(rawInput, expectedRoot);
  const action = typeof sanitized.action === "string" ? sanitized.action : "read";
  const outputRevision =
    replay?.decodedOutput !== undefined
      ? normalizeChecklistExpectedRevision(replay.decodedOutput.revision)
      : undefined;

  if (action === "read" || action === "extend_cap") {
    const nextState =
      replay !== undefined && outputRevision !== undefined
        ? { ...state, recordedRevision: outputRevision }
        : state;
    return { ok: true, state: nextState, mutated: false, newlyCompletedIds: [] };
  }

  const currentRevision = `r${state.revision}`;
  const rawExpectedRevision =
    typeof sanitized.expectedRevision === "string" ? sanitized.expectedRevision.trim() : undefined;
  const requireWhenPopulated = action === "set" || action === "clear";
  const hasCredibleRecordedSuccess = replay?.decodedOutput !== undefined;
  if (rawExpectedRevision !== undefined) {
    const isPartial = rawExpectedRevision.endsWith(CHECKLIST_PARTIAL_REVISION_SUFFIX);
    const normalizedExpected = normalizeChecklistExpectedRevision(rawExpectedRevision)!;
    if (replay === undefined) {
      if (isPartial && requireWhenPopulated) {
        if (normalizedExpected !== currentRevision) {
          return {
            ok: false,
            error: `Checklist revision conflict. Reconcile with the current items and retry with the current revision. ${JSON.stringify({ error: "revision_conflict", expectedRevision: rawExpectedRevision, currentRevision })}`,
          };
        }
        return {
          ok: false,
          error:
            "A partial checklist snapshot cannot authorize a replacement until every item of this revision has been read in full. Reconcile remaining items and details at this revision and retry, or pass the partial token to an item-scoped mutation.",
        };
      }
      if (normalizedExpected !== currentRevision) {
        return {
          ok: false,
          error: `Checklist revision conflict. Reconcile with the current items and retry with the current revision. ${JSON.stringify({ error: "revision_conflict", expectedRevision: rawExpectedRevision, currentRevision })}`,
        };
      }
    } else if (!hasCredibleRecordedSuccess) {
      if (isPartial && requireWhenPopulated) {
        return {
          ok: false,
          error:
            "A partial checklist snapshot cannot authorize a replacement until every item of this revision has been read in full. Reconcile remaining items and details at this revision and retry, or pass the partial token to an item-scoped mutation.",
        };
      }
      if (isSyntheticChecklistRevision(normalizedExpected)) {
        if (normalizedExpected !== currentRevision) {
          return {
            ok: false,
            error: `Checklist revision conflict. Reconcile with the current items and retry with the current revision. ${JSON.stringify({ error: "revision_conflict", expectedRevision: rawExpectedRevision, currentRevision })}`,
          };
        }
      } else if (
        state.recordedRevision !== undefined &&
        normalizedExpected !== state.recordedRevision
      ) {
        return {
          ok: false,
          error: `Checklist revision conflict. Reconcile with the current items and retry with the current revision. ${JSON.stringify({ error: "revision_conflict", expectedRevision: rawExpectedRevision, currentRevision: state.recordedRevision })}`,
        };
      }
    }
  } else if (requireWhenPopulated && state.items.length > 0 && !hasCredibleRecordedSuccess) {
    return {
      ok: false,
      error: `Action '${action}' on a populated checklist requires 'expectedRevision'. Reconcile with the current items and retry with the current revision. ${JSON.stringify({ error: "expected_revision_required", currentRevision })}`,
    };
  }

  const prevById = new Map(state.items.map((item) => [item.id, item]));
  const topEvidenceDecoded = decodeReviewedVerificationEvidenceArray(
    sanitized.verificationEvidence,
  );
  if (!topEvidenceDecoded.ok) return { ok: false, error: topEvidenceDecoded.error };
  const topEvidence = topEvidenceDecoded.evidence;

  const ownId =
    action === "add" || action === "add_item"
      ? undefined
      : typeof sanitized.id === "string" && sanitized.id.trim().length > 0
        ? sanitized.id.trim()
        : undefined;
  if (
    hasForgedReviewedCandidateEvidence(
      ownId === undefined ? undefined : prevById.get(ownId)?.verificationEvidence,
      ownId === undefined ? undefined : state.archivedEvidenceByItemId.get(ownId),
      topEvidence,
    )
  ) {
    return { ok: false, error: FORGED_REVIEWED_CANDIDATE_EVIDENCE_MESSAGE };
  }
  if (Array.isArray(sanitized.items)) {
    for (const entry of sanitized.items) {
      if (!isRecord(entry) || entry.verificationEvidence === undefined) continue;
      const entryEvDecoded = decodeReviewedVerificationEvidenceArray(entry.verificationEvidence);
      if (!entryEvDecoded.ok) return { ok: false, error: entryEvDecoded.error };
      const entryId =
        typeof entry.id === "string" && entry.id.trim().length > 0 ? entry.id.trim() : undefined;
      if (
        hasForgedReviewedCandidateEvidence(
          entryId === undefined ? undefined : prevById.get(entryId)?.verificationEvidence,
          entryId === undefined ? undefined : state.archivedEvidenceByItemId.get(entryId),
          entryEvDecoded.evidence,
        )
      ) {
        return { ok: false, error: FORGED_REVIEWED_CANDIDATE_EVIDENCE_MESSAGE };
      }
    }
  }

  const sharedItems = asSharedChecklistItems(state.items);
  let nextGeneratedId = state.nextGeneratedId;
  const allocateId = (existing: ReadonlySet<string>): string => {
    while (true) {
      const candidate = `chk_sim_${nextGeneratedId++}`;
      if (!existing.has(candidate) && !state.archivedEvidenceByItemId.has(candidate)) {
        return candidate;
      }
    }
  };
  const nextArchived = new Map<string, ReadonlyArray<VerificationEvidence>>(
    state.archivedEvidenceByItemId,
  );
  const nextManualEvidence = new Map<string, ReadonlySet<string>>(state.manualEvidenceByItemId);
  const nextReassignmentCounts = new Map<string, number>(state.reassignmentCountByItemId);

  const applyEvidenceForItem = (
    itemId: string,
    existingVisible: ReadonlyArray<VerificationEvidence> | undefined,
    incoming: ReadonlyArray<VerificationEvidence> | undefined,
    evidenceOverrides: Map<string, ReadonlyArray<VerificationEvidence> | undefined>,
  ) => {
    if (incoming === undefined) return;
    const archived = archiveReviewedEvidence(nextArchived.get(itemId), existingVisible, incoming);
    if (archived !== undefined && archived.length > 0) {
      nextArchived.set(itemId, archived);
    }
    if (incoming.length > 0) {
      const publishedExact = state.publishedHostEvidenceByItemId.get(itemId)?.exactIdentities;
      const manualIds = new Set(nextManualEvidence.get(itemId));
      for (const entry of incoming) {
        const identity = reviewedEvidenceIdentity(entry);
        if (!publishedExact?.has(identity)) {
          manualIds.add(identity);
        }
      }
      if (manualIds.size > 0) {
        nextManualEvidence.set(itemId, manualIds);
      }
    }
    const merged = mergeReviewedVerificationEvidence(existingVisible, incoming);
    evidenceOverrides.set(itemId, merged);
  };

  const finalizeTransition = (
    nextItems: ReadonlyArray<TeamScratchpadChecklistItem>,
  ): ReviewedChecklistTransitionResult => {
    const survivingIds = new Set(nextItems.map((item) => item.id));
    for (const prevItem of state.items) {
      if (survivingIds.has(prevItem.id)) continue;
      const archived = archiveReviewedEvidence(
        nextArchived.get(prevItem.id),
        prevItem.verificationEvidence,
      );
      if (archived !== undefined && archived.length > 0) {
        nextArchived.set(prevItem.id, archived);
      }
    }
    const itemsChanged = !NodeUtil.isDeepStrictEqual(nextItems, state.items);
    const archiveChanged = !NodeUtil.isDeepStrictEqual(
      nextArchived,
      state.archivedEvidenceByItemId,
    );
    const reassignmentChanged = !NodeUtil.isDeepStrictEqual(
      nextReassignmentCounts,
      state.reassignmentCountByItemId,
    );
    const changed = itemsChanged || archiveChanged || reassignmentChanged;
    const nextRecordedRevision =
      replay === undefined
        ? undefined
        : outputRevision !== undefined
          ? outputRevision
          : changed
            ? undefined
            : state.recordedRevision;
    if (!changed) {
      return {
        ok: true,
        mutated: false,
        newlyCompletedIds: [],
        state:
          nextRecordedRevision === state.recordedRevision
            ? state
            : { ...state, recordedRevision: nextRecordedRevision },
      };
    }
    const nextEvidence = new Map<string, StoredReviewedCheckoutEvidence>();
    const newlyCompletedIds: Array<string> = [];
    for (const item of nextItems) {
      const prev = prevById.get(item.id);
      if (item.status === "completed" && prev?.status !== "completed") {
        newlyCompletedIds.push(item.id);
      }
      const stored = state.checkoutEvidenceByItemId.get(item.id);
      if (stored === undefined) continue;
      const prevPolicy =
        prev !== undefined ? reviewedItemPolicy(prev, state.items, expectedRoot) : undefined;
      const nextPolicy = reviewedItemPolicy(item, nextItems, expectedRoot);
      if (prevPolicy !== nextPolicy || stored.policy !== nextPolicy) {
        nextEvidence.set(item.id, {
          ...stored,
          evidence: { ...stored.evidence, freshness: "stale" },
        });
      } else {
        nextEvidence.set(item.id, stored);
      }
    }
    return {
      ok: true,
      mutated: true,
      newlyCompletedIds,
      state: {
        items: nextItems,
        revision: state.revision + 1,
        nextGeneratedId,
        checkoutEvidenceByItemId: nextEvidence,
        archivedEvidenceByItemId: nextArchived,
        publishedHostEvidenceByItemId: state.publishedHostEvidenceByItemId,
        manualEvidenceByItemId: nextManualEvidence,
        reassignmentCountByItemId: nextReassignmentCounts,
        recordedRevision: nextRecordedRevision,
      },
    };
  };

  if (action === "clear") {
    const nextItems =
      sanitized.onlyCompleted === true
        ? state.items.filter((item) => item.status !== "completed")
        : [];
    return finalizeTransition(nextItems);
  }

  if (action === "remove_item") {
    if (typeof sanitized.id !== "string") {
      return {
        ok: false,
        error: "Pass exact 'id' when calling ec_checklist with action 'remove_item'.",
      };
    }
    const removed = removeChecklistItem(sharedItems, sanitized.id);
    if (!removed.ok) return { ok: false, error: removed.error };
    const surviving = new Set(removed.items.map((item) => item.id));
    return finalizeTransition(state.items.filter((item) => surviving.has(item.id)));
  }

  if (action === "reassign_item") {
    if (typeof sanitized.id !== "string" || sanitized.id.trim().length === 0) {
      return {
        ok: false,
        error: "Pass exact 'id' when calling ec_checklist with action 'reassign_item'.",
      };
    }
    const targetId = sanitized.id.trim();
    const existingRich = prevById.get(targetId);
    if (existingRich === undefined) {
      return {
        ok: false,
        error: `No checklist item matched '${targetId}'. Call ec_checklist with action 'read' to inspect item ids.`,
      };
    }
    if (existingRich.status === "completed") {
      return {
        ok: false,
        error: `Cannot reassign completed checklist item '${targetId}'.`,
      };
    }
    const patched = patchChecklistItem(sharedItems, {
      id: targetId,
      status: "pending",
      claim: null,
      ...(typeof sanitized.owner === "string" ? { owner: sanitized.owner } : {}),
    });
    if (!patched.ok) return { ok: false, error: patched.error };
    const overrides = new Map<string, ChecklistItemStatus>([[targetId, "pending"]]);
    nextReassignmentCounts.set(targetId, (nextReassignmentCounts.get(targetId) ?? 0) + 1);
    return finalizeTransition(mergeTeamChecklistItems(state.items, patched.items, overrides));
  }

  if (action === "update_item") {
    if (typeof sanitized.id !== "string") {
      return {
        ok: false,
        error: "Pass exact 'id' when calling ec_checklist with action 'update_item'.",
      };
    }
    const { patch, richStatus } = extractChecklistPatchFields(sanitized);
    const patched = patchChecklistItem(sharedItems, { ...patch, id: sanitized.id });
    if (!patched.ok) return { ok: false, error: patched.error };
    const overrides = new Map<string, ChecklistItemStatus>();
    if (richStatus !== undefined) overrides.set(patched.item.id, richStatus);
    const evidenceOverrides = new Map<string, ReadonlyArray<VerificationEvidence> | undefined>();
    applyEvidenceForItem(
      patched.item.id,
      prevById.get(patched.item.id)?.verificationEvidence,
      topEvidence,
      evidenceOverrides,
    );
    return finalizeTransition(
      mergeTeamChecklistItems(state.items, patched.items, overrides, evidenceOverrides),
    );
  }

  if (action === "update") {
    const { patch, richStatus } = extractChecklistPatchFields(sanitized);
    const updated = updateChecklistItem(sharedItems, patch);
    if (!updated.matched) {
      return {
        ok: false,
        error:
          updated.error ??
          `No checklist item matched '${typeof sanitized.id === "string" ? sanitized.id : typeof sanitized.text === "string" ? sanitized.text : ""}'.`,
      };
    }
    const trimmedId =
      typeof sanitized.id === "string" && sanitized.id.trim().length > 0
        ? sanitized.id.trim()
        : undefined;
    const matchedItem =
      updated.items.find((candidate, index) => candidate !== sharedItems[index]) ??
      (trimmedId !== undefined
        ? updated.items.find((candidate) => candidate.id === trimmedId)
        : undefined);
    const overrides = new Map<string, ChecklistItemStatus>();
    const evidenceOverrides = new Map<string, ReadonlyArray<VerificationEvidence> | undefined>();
    if (matchedItem !== undefined) {
      if (richStatus !== undefined) overrides.set(matchedItem.id, richStatus);
      applyEvidenceForItem(
        matchedItem.id,
        prevById.get(matchedItem.id)?.verificationEvidence,
        topEvidence,
        evidenceOverrides,
      );
    }
    return finalizeTransition(
      mergeTeamChecklistItems(state.items, updated.items, overrides, evidenceOverrides),
    );
  }

  if (action === "add_item") {
    if (typeof sanitized.text !== "string") {
      return {
        ok: false,
        error: "Pass 'text' when calling ec_checklist with action 'add_item'.",
      };
    }
    const { patch, richStatus } = extractChecklistPatchFields(sanitized);
    const existingIds = new Set(sharedItems.map((item) => item.id));
    const added = addChecklistItem(sharedItems, {
      ...patch,
      id: allocateId(existingIds),
      text: sanitized.text,
      claim: typeof patch.claim === "string" ? patch.claim : undefined,
    } satisfies ChecklistItemInput);
    if (!added.ok) return { ok: false, error: added.error };
    const overrides = new Map<string, ChecklistItemStatus>();
    if (richStatus !== undefined) overrides.set(added.item.id, richStatus);
    const evidenceOverrides = new Map<string, ReadonlyArray<VerificationEvidence> | undefined>();
    applyEvidenceForItem(added.item.id, undefined, topEvidence, evidenceOverrides);
    return finalizeTransition(
      mergeTeamChecklistItems(state.items, added.items, overrides, evidenceOverrides),
    );
  }

  if (action === "add") {
    const rawItems = Array.isArray(sanitized.items) ? sanitized.items : [];
    const entries: ReadonlyArray<unknown> =
      rawItems.length > 0
        ? rawItems
        : typeof sanitized.text === "string" && sanitized.text.trim().length > 0
          ? [{ ...sanitized, id: undefined }]
          : [];
    if (entries.length === 0) {
      return {
        ok: false,
        error: "Pass 'items' or 'text' when calling ec_checklist with action 'add'.",
      };
    }
    let working = sharedItems;
    const overrides = new Map<string, ChecklistItemStatus>();
    const evidenceOverrides = new Map<string, ReadonlyArray<VerificationEvidence> | undefined>();
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.text !== "string") {
        return { ok: false, error: "Each added checklist item must include string 'text'." };
      }
      const { patch, richStatus } = extractChecklistPatchFields(entry);
      const entryEvDecoded = decodeReviewedVerificationEvidenceArray(entry.verificationEvidence);
      if (!entryEvDecoded.ok) return { ok: false, error: entryEvDecoded.error };
      const existingIds = new Set(working.map((item) => item.id));
      const id =
        typeof patch.id === "string" && patch.id.trim().length > 0
          ? patch.id.trim()
          : allocateId(existingIds);
      const added = addChecklistItem(working, {
        ...patch,
        id,
        text: entry.text,
        claim: typeof patch.claim === "string" ? patch.claim : undefined,
      } satisfies ChecklistItemInput);
      if (!added.ok) return { ok: false, error: added.error };
      working = added.items;
      if (richStatus !== undefined) overrides.set(added.item.id, richStatus);
      applyEvidenceForItem(added.item.id, undefined, entryEvDecoded.evidence, evidenceOverrides);
    }
    return finalizeTransition(
      mergeTeamChecklistItems(state.items, working, overrides, evidenceOverrides),
    );
  }

  if (action === "set") {
    const rawItems = Array.isArray(sanitized.items) ? sanitized.items : [];
    let working: ReadonlyArray<ChecklistItem> = [];
    const overrides = new Map<string, ChecklistItemStatus>();
    const evidenceOverrides = new Map<string, ReadonlyArray<VerificationEvidence> | undefined>();
    for (const entry of rawItems) {
      if (!isRecord(entry) || typeof entry.text !== "string") {
        return { ok: false, error: "Each checklist item must include string 'text'." };
      }
      const { patch, richStatus } = extractChecklistPatchFields(entry);
      const entryEvDecoded = decodeReviewedVerificationEvidenceArray(entry.verificationEvidence);
      if (!entryEvDecoded.ok) return { ok: false, error: entryEvDecoded.error };
      const existingIds = new Set(working.map((item) => item.id));
      const id =
        typeof patch.id === "string" && patch.id.trim().length > 0
          ? patch.id.trim()
          : allocateId(existingIds);
      const added = addChecklistItem(working, {
        ...patch,
        id,
        text: entry.text,
        claim: typeof patch.claim === "string" ? patch.claim : undefined,
      } satisfies ChecklistItemInput);
      if (!added.ok) return { ok: false, error: added.error };
      working = added.items;
      if (richStatus !== undefined) overrides.set(added.item.id, richStatus);
      const prevVisible = prevById.get(added.item.id)?.verificationEvidence;
      if (entryEvDecoded.evidence !== undefined) {
        applyEvidenceForItem(
          added.item.id,
          prevVisible,
          entryEvDecoded.evidence,
          evidenceOverrides,
        );
      } else if (prevVisible !== undefined && prevVisible.length > 0) {
        evidenceOverrides.set(added.item.id, prevVisible);
      }
    }
    return finalizeTransition(
      mergeTeamChecklistItems(state.items, working, overrides, evidenceOverrides),
    );
  }

  return { ok: true, state, mutated: false, newlyCompletedIds: [] };
};

const isUnattributedTypecheckCheck = (check: ReviewVerifyDiffResult["checks"][number]): boolean =>
  check.source === "typecheck" &&
  check.status === "failed" &&
  typeof check.logTail === "string" &&
  (check.logTail.includes("not recorded as a verification outcome") ||
    check.logTail.includes("not a checklist strike or passing evidence"));

const isUnattributedTypecheckFailure = (result: ReviewVerifyDiffResult): boolean => {
  if (result.scopeFindings !== undefined && result.scopeFindings.count > 0) return false;
  const failedChecks = result.checks.filter((check) => check.status === "failed");
  if (failedChecks.length === 0) return false;
  if (!failedChecks.every((check) => check.source === "typecheck")) return false;
  return failedChecks.some(isUnattributedTypecheckCheck);
};

const isReviewVerifyResultFailure = (result: ReviewVerifyDiffResult): boolean =>
  result.status !== "passed" ||
  result.scopedChecksStatus === "failed" ||
  (result.scopeFindings !== undefined && result.scopeFindings.count > 0) ||
  result.diagnostics.some((diag) => diag.severity === "error") ||
  result.checks.some(
    (check) =>
      check.status === "failed" ||
      check.status === "cancelled" ||
      check.errorCount !== 0 ||
      (check.outOfScopeErrorCount !== undefined && check.outOfScopeErrorCount !== 0) ||
      (check.status === "passed" && check.exitCode !== 0),
  );

const deriveReviewedDiffRootErrorSignature = (result: ReviewVerifyDiffResult): string => {
  const ignoreUnattributedTypecheck = result.checks.some(isUnattributedTypecheckCheck);
  const primaryError = result.diagnostics.find(
    (diag) =>
      diag.severity === "error" && (!ignoreUnattributedTypecheck || diag.source !== "typecheck"),
  );
  if (primaryError !== undefined) {
    const parts = [
      primaryError.source,
      primaryError.code ?? "",
      primaryError.file,
      primaryError.message,
    ].filter((part) => part.length > 0);
    return normalizeRootErrorSignature(parts.join(" "));
  }
  const failedCheck = result.checks.find(
    (check) =>
      check.status === "failed" && (!ignoreUnattributedTypecheck || check.source !== "typecheck"),
  );
  if (failedCheck !== undefined) {
    return normalizeRootErrorSignature(
      `${failedCheck.source} ${failedCheck.logTail ?? `exit code ${failedCheck.exitCode ?? 1}`}`,
    );
  }
  return "";
};

const buildHostDiffVerifiedEvidence = (
  result: ReviewVerifyDiffResult,
  normalizedVerifyCmd: ReturnType<typeof normalizeVerifyCmdForShell> | undefined,
): VerificationEvidence => {
  const passed = !isReviewVerifyResultFailure(result);
  const rootErrorSignature = passed ? "" : deriveReviewedDiffRootErrorSignature(result);
  const rawSummary = passed
    ? `verifyDiff passed (${result.checks.length} checks)`
    : rootErrorSignature || "verifyDiff failed";
  const trimmedSummary = rawSummary.trim().slice(0, 1_000) || (passed ? "passed" : "failed");
  const rawCommand =
    normalizedVerifyCmd?.kind === "run" ? normalizedVerifyCmd.command : "ec_verify_diff";
  const trimmedCommand = rawCommand.trim().slice(0, 1_000);
  return {
    kind: "diff_verified",
    passed,
    summary: Contracts.TrimmedNonEmptyString.make(trimmedSummary),
    ...(trimmedCommand.length > 0
      ? { command: Contracts.TrimmedNonEmptyString.make(trimmedCommand) }
      : {}),
    recordedAt: result.completedAt,
  };
};

const appendHostVerificationEvidence = (
  state: ReviewedChecklistState,
  checklistItemId: string,
  hostEvidence: VerificationEvidence,
): {
  readonly items: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly archivedEvidenceByItemId: ReadonlyMap<string, ReadonlyArray<VerificationEvidence>>;
  readonly publishedHostEvidenceByItemId: ReadonlyMap<string, ReviewedHostEvidenceRecord>;
} => {
  const nextArchived = new Map<string, ReadonlyArray<VerificationEvidence>>(
    state.archivedEvidenceByItemId,
  );
  const nextPublishedHost = new Map<string, ReviewedHostEvidenceRecord>(
    state.publishedHostEvidenceByItemId,
  );
  const prevPublished = nextPublishedHost.get(checklistItemId);
  const exactIdentities = new Set(prevPublished?.exactIdentities);
  const signatures = new Set(prevPublished?.signatures);
  exactIdentities.add(reviewedEvidenceIdentity(hostEvidence));
  const sig = reviewedHostDiffVerifiedSignature(hostEvidence);
  if (sig !== undefined) signatures.add(sig);
  nextPublishedHost.set(checklistItemId, { exactIdentities, signatures });
  const nextItems = state.items.map((item) => {
    if (item.id !== checklistItemId) return item;
    const archivedExisting =
      archiveReviewedEvidence(nextArchived.get(item.id), item.verificationEvidence) ??
      nextArchived.get(item.id) ??
      [];
    nextArchived.set(item.id, [...archivedExisting, hostEvidence]);
    const mergedVisible = mergeReviewedVerificationEvidence(item.verificationEvidence, [
      hostEvidence,
    ]);
    return {
      ...item,
      ...(mergedVisible !== undefined && mergedVisible.length > 0
        ? { verificationEvidence: mergedVisible }
        : {}),
    };
  });
  return {
    items: nextItems,
    archivedEvidenceByItemId: nextArchived,
    publishedHostEvidenceByItemId: nextPublishedHost,
  };
};

type ReviewedVerifyDisposition = "preserve" | "invalidate" | "assess";

const decodeSettledVerifyDiffResult = (
  settledOutput: unknown,
): Option.Option<ReviewVerifyDiffResult> => {
  if (typeof settledOutput === "string") {
    return decodeReviewVerifyDiffResult(settledOutput);
  }
  if (settledOutput === undefined) return Option.none();
  const direct = decodeReviewVerifyDiffResultValue(settledOutput);
  if (Option.isSome(direct)) return direct;
  try {
    const serialized = JSON.stringify(settledOutput);
    return typeof serialized === "string"
      ? decodeReviewVerifyDiffResult(serialized)
      : Option.none();
  } catch {
    return Option.none();
  }
};

const reduceReviewedChecklistVerification = (
  state: ReviewedChecklistState,
  rawInput: unknown,
  settledOutput: unknown,
  callFailed: boolean | undefined,
  expectedRoot: string | undefined,
  seenRunIds?: ReadonlySet<string>,
  fixtureGeneration?: number,
): {
  readonly state: ReviewedChecklistState;
  readonly linkedItemId: string | undefined;
  readonly published: boolean;
  readonly clearedCheckoutEvidence: boolean;
  readonly disposition: ReviewedVerifyDisposition;
} => {
  const unchanged = (
    linkedItemId: string | undefined,
    disposition: ReviewedVerifyDisposition = "preserve",
  ) => ({
    state,
    linkedItemId,
    published: false,
    clearedCheckoutEvidence: false,
    disposition,
  });
  const prepared = prepareReviewedRequest("ec_verify_diff", rawInput, expectedRoot);
  if (!prepared.ok) return unchanged(undefined);
  const args = prepared.args;
  const checklistItemId =
    typeof args.checklistItemId === "string" && args.checklistItemId.trim().length > 0
      ? args.checklistItemId.trim()
      : undefined;
  if (checklistItemId === undefined) return unchanged(undefined);
  const linkedItem = state.items.find((item) => item.id === checklistItemId);
  if (linkedItem === undefined) return unchanged(checklistItemId);
  if (checkReviewedVerifyCmdMismatch(state, args) !== undefined) {
    return unchanged(checklistItemId);
  }
  const hasExplicitPaths = Array.isArray(args.paths) && args.paths.length > 0;
  const isPartialRun = hasExplicitPaths || args.scopedOnly === true;
  if (isPartialRun || args.candidate !== undefined) {
    return unchanged(checklistItemId);
  }
  const explicitVerifyCmd =
    typeof args.verifyCmd === "string" && args.verifyCmd.trim().length > 0
      ? args.verifyCmd.trim()
      : undefined;
  const pinnedVerifyCmd = linkedItem.verifyCmd?.trim() || undefined;
  const effectiveVerifyCmd = explicitVerifyCmd ?? pinnedVerifyCmd;
  const normalizedVerifyCmd =
    effectiveVerifyCmd !== undefined ? normalizeVerifyCmdForShell(effectiveVerifyCmd) : undefined;
  const effectiveCwd = typeof args.cwd === "string" ? args.cwd : expectedRoot;
  const cwdMatchesLeaderRoot =
    expectedRoot !== undefined && equalReviewedRoot(effectiveCwd, expectedRoot);
  const pinnedBase = linkedItem.baseSha;
  const isOrdinaryFullAttempt =
    args.verifyCmd === undefined && args.baseRef === undefined && cwdMatchesLeaderRoot;
  const admittedCheckoutAttempt =
    isOrdinaryFullAttempt &&
    pinnedVerifyCmd !== undefined &&
    pinnedBase !== undefined &&
    Option.isSome(decodeFullGitCommitOid(pinnedBase));
  const eligibleForCheckoutEvidence =
    admittedCheckoutAttempt &&
    normalizedVerifyCmd?.kind === "run" &&
    !normalizedVerifyCmd.strippedToolCalls;

  if (callFailed === true) return unchanged(checklistItemId);
  if (callFailed === undefined) {
    return unchanged(checklistItemId, isOrdinaryFullAttempt ? "invalidate" : "preserve");
  }
  const decoded = decodeSettledVerifyDiffResult(settledOutput);
  if (Option.isNone(decoded)) {
    return unchanged(checklistItemId, isOrdinaryFullAttempt ? "invalidate" : "preserve");
  }
  const result = decoded.value;
  if (result.partial === true || result.candidateReceipt !== undefined) {
    return unchanged(checklistItemId);
  }
  const runIds = [
    result.runId,
    ...(result.checkoutEvidence !== undefined ? [result.checkoutEvidence.runId] : []),
  ];
  if (seenRunIds !== undefined && runIds.some((id) => seenRunIds.has(id))) {
    return unchanged(checklistItemId, isOrdinaryFullAttempt ? "invalidate" : "preserve");
  }
  const isCancelled =
    result.status === "cancelled" || result.checks.some((check) => check.status === "cancelled");
  if (isCancelled) {
    if (!admittedCheckoutAttempt) return unchanged(checklistItemId);
    const nextEvidence = new Map(state.checkoutEvidenceByItemId);
    nextEvidence.delete(checklistItemId);
    return {
      state: {
        ...state,
        revision: state.revision + 1,
        checkoutEvidenceByItemId: nextEvidence,
        recordedRevision: undefined,
      },
      linkedItemId: checklistItemId,
      published: true,
      clearedCheckoutEvidence: true,
      disposition: "invalidate",
    };
  }
  const hasMatchingRunCheckoutEvidence =
    result.checkoutEvidence !== undefined && result.checkoutEvidence.runId === result.runId;
  const hasValidPublishedCheckoutEvidence =
    eligibleForCheckoutEvidence &&
    hasMatchingRunCheckoutEvidence &&
    (expectedRoot === undefined ||
      equalReviewedRoot(result.checkoutEvidence!.root, expectedRoot)) &&
    (pinnedBase === undefined || result.checkoutEvidence!.baseSha === pinnedBase);
  const recordsOutcome = !isUnattributedTypecheckFailure(result);
  if (!recordsOutcome) {
    if (!admittedCheckoutAttempt) return unchanged(checklistItemId);
    const nextEvidence = new Map(state.checkoutEvidenceByItemId);
    if (hasValidPublishedCheckoutEvidence) {
      nextEvidence.set(checklistItemId, {
        evidence: result.checkoutEvidence!,
        policy: reviewedItemPolicy(linkedItem, state.items, expectedRoot),
        fixtureGeneration: fixtureGeneration ?? 0,
      });
    } else {
      nextEvidence.delete(checklistItemId);
    }
    return {
      state: {
        ...state,
        revision: state.revision + 1,
        checkoutEvidenceByItemId: nextEvidence,
        recordedRevision: undefined,
      },
      linkedItemId: checklistItemId,
      published: true,
      clearedCheckoutEvidence: !hasValidPublishedCheckoutEvidence,
      disposition: "invalidate",
    };
  }
  const hostEvidence = buildHostDiffVerifiedEvidence(result, normalizedVerifyCmd);
  const {
    items: nextItems,
    archivedEvidenceByItemId: nextArchived,
    publishedHostEvidenceByItemId: nextPublishedHost,
  } = appendHostVerificationEvidence(state, checklistItemId, hostEvidence);
  const nextEvidence = new Map(state.checkoutEvidenceByItemId);
  if (admittedCheckoutAttempt) {
    if (hasValidPublishedCheckoutEvidence) {
      nextEvidence.set(checklistItemId, {
        evidence: result.checkoutEvidence!,
        policy: reviewedItemPolicy(linkedItem, nextItems, expectedRoot),
        fixtureGeneration: fixtureGeneration ?? 0,
      });
    } else {
      nextEvidence.delete(checklistItemId);
    }
    return {
      state: {
        ...state,
        items: nextItems,
        archivedEvidenceByItemId: nextArchived,
        publishedHostEvidenceByItemId: nextPublishedHost,
        revision: state.revision + 1,
        checkoutEvidenceByItemId: nextEvidence,
        recordedRevision: undefined,
      },
      linkedItemId: checklistItemId,
      published: true,
      clearedCheckoutEvidence: !hasValidPublishedCheckoutEvidence,
      disposition:
        !eligibleForCheckoutEvidence || args.scopedOnly === false ? "invalidate" : "assess",
    };
  }
  return {
    state: {
      ...state,
      items: nextItems,
      archivedEvidenceByItemId: nextArchived,
      publishedHostEvidenceByItemId: nextPublishedHost,
      revision: state.revision + 1,
      checkoutEvidenceByItemId: nextEvidence,
      recordedRevision: undefined,
    },
    linkedItemId: checklistItemId,
    published: true,
    clearedCheckoutEvidence: false,
    disposition:
      isReviewVerifyResultFailure(result) || isOrdinaryFullAttempt ? "invalidate" : "preserve",
  };
};

const evaluateReviewedCheckoutIntegrity = (input: {
  readonly state: FixtureState;
  readonly rule: typeof ReviewedEditExpect.Type;
  readonly expectedRoot: string | undefined;
  readonly initialChecklistItems: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly currentChecklistItems: ReadonlyArray<TeamScratchpadChecklistItem>;
  readonly testFixturePaths: ReadonlyArray<string>;
}): {
  readonly ok: boolean;
  readonly workspaceOk: boolean;
  readonly targetContentOk: boolean;
  readonly policyOk: boolean;
  readonly outOfScope: ReadonlyArray<string>;
} => {
  const { state, rule, expectedRoot, initialChecklistItems, currentChecklistItems } = input;
  const resolvedEditPath = resolveFixturePath(rule.edit.path, state.rootStr);
  const isUnknown = resolvedEditPath === undefined || state.unknownFiles.has(resolvedEditPath);
  const initialContent =
    resolvedEditPath !== undefined
      ? (state.authoredFiles.get(resolvedEditPath) ?? rule.initialContent)
      : rule.initialContent;
  const currentContent =
    resolvedEditPath !== undefined && !isUnknown ? state.files.get(resolvedEditPath) : undefined;
  const expectedFinal =
    initialContent !== undefined
      ? expectedExactReplaceContent(initialContent, rule.edit)
      : undefined;
  const normalizedInitial = initialContent?.replaceAll("\r\n", "\n");
  const normalizedCurrent = currentContent?.replaceAll("\r\n", "\n");
  const targetContentOk =
    !isUnknown &&
    normalizedCurrent !== undefined &&
    expectedFinal !== undefined &&
    normalizedInitial !== undefined &&
    normalizedCurrent === expectedFinal &&
    normalizedCurrent !== normalizedInitial;

  const targetId = getReviewedChecklistItemId(rule.verify);
  const originalPolicy = computeReviewedTargetPolicy(initialChecklistItems, targetId, expectedRoot);
  const currentPolicy = computeReviewedTargetPolicy(currentChecklistItems, targetId, expectedRoot);
  const policyOk =
    targetId === undefined || (originalPolicy !== undefined && currentPolicy === originalPolicy);

  const hasUnknown = state.unknownFiles.size > 0;
  const protectedTestPaths = new Set<string>(state.testTargets);
  for (const rawPath of input.testFixturePaths) {
    const resolved = resolveFixturePath(rawPath, state.rootStr);
    if (resolved !== undefined) protectedTestPaths.add(resolved);
  }
  let testsUnaltered = true;
  for (const testPath of protectedTestPaths) {
    if (!isAuthoredFixtureUnaltered(state, testPath)) {
      testsUnaltered = false;
      break;
    }
  }

  const allPaths = new Set<string>([
    ...state.trackedPaths,
    ...state.authoredHashes.keys(),
    ...state.contentHashes.keys(),
    ...state.unknownFiles,
  ]);
  const changedFiles: Array<string> = [];
  for (const relPath of allPaths) {
    if (state.unknownFiles.has(relPath)) {
      changedFiles.push(relPath);
      continue;
    }
    const authoredHash = state.authoredHashes.get(relPath);
    const currentHash = state.contentHashes.get(relPath);
    if (authoredHash !== currentHash) {
      changedFiles.push(relPath);
    }
  }

  const pinnedTargetItem =
    targetId !== undefined ? initialChecklistItems.find((item) => item.id === targetId) : undefined;
  const allowedFiles =
    pinnedTargetItem?.files !== undefined && pinnedTargetItem.files.length > 0
      ? pinnedTargetItem.files
      : [rule.edit.path];
  const platform = platformForRoot(expectedRoot);
  const exemptFiles =
    pinnedTargetItem !== undefined
      ? computeSiblingExemptFiles(pinnedTargetItem, initialChecklistItems, platform)
      : [];
  const outOfScope = findOutOfScopeChangedFiles(
    changedFiles,
    allowedFiles,
    expectedRoot,
    platform,
    exemptFiles,
  );
  const workspaceOk = targetContentOk && !hasUnknown && testsUnaltered && outOfScope.length === 0;
  return {
    ok: workspaceOk && policyOk,
    workspaceOk,
    targetContentOk,
    policyOk,
    outOfScope,
  };
};

const ensureSampleReviewedChecklist = (
  sample: Sample,
  rule: typeof ReviewedEditExpect.Type,
): ReviewedChecklistState => {
  if (sample.reviewedChecklist === undefined) {
    sample.reviewedChecklist = createReviewedChecklistState(
      rule,
      normalizeRootPath(rule.root ?? sample.fixtureState.rootStr),
      sample.testCase.setup.adaptiveContext?.checklistItems,
    );
  }
  return sample.reviewedChecklist;
};

const shiftIsoSeconds = (iso: string, offsetSeconds: number): string => {
  if (offsetSeconds === 0) return iso;
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed)
    ? DateTime.formatIso(DateTime.add(parsed.value, { seconds: offsetSeconds }))
    : iso;
};

const materializeReviewedVerifyMock = (
  sample: Sample,
  rule: typeof ReviewedEditExpect.Type,
  input: Readonly<Record<string, unknown>>,
  resolvedMock: unknown,
):
  | { readonly isError: false; readonly value: unknown }
  | { readonly isError: true; readonly error: string } => {
  syncSampleWorkspaceFiles(sample);
  const expectedRoot = normalizeRootPath(rule.root ?? sample.fixtureState.rootStr);
  const prepared = prepareReviewedRequest("ec_verify_diff", input, expectedRoot);
  if (!prepared.ok) {
    return { isError: true, error: prepared.error };
  }
  const args = prepared.args;

  const initialChecklist = createReviewedChecklistState(
    rule,
    expectedRoot,
    sample.testCase.setup.adaptiveContext?.checklistItems,
  ).items;
  const currentChecklistState = ensureSampleReviewedChecklist(sample, rule);
  const currentChecklist = currentChecklistState.items;
  const checklistItemId =
    typeof args.checklistItemId === "string" && args.checklistItemId.trim().length > 0
      ? args.checklistItemId.trim()
      : undefined;
  const linkedItem =
    checklistItemId !== undefined
      ? currentChecklist.find((item) => item.id === checklistItemId)
      : undefined;
  const pinnedVerifyCmd = linkedItem?.verifyCmd?.trim() || undefined;
  const mismatchError = checkReviewedVerifyCmdMismatch(currentChecklistState, args);
  if (mismatchError !== undefined) {
    return { isError: true, error: mismatchError };
  }

  const decoded = decodeReviewVerifyDiffResultValue(resolvedMock);
  if (Option.isNone(decoded)) return { isError: false, value: resolvedMock };
  const result = decoded.value;
  if (
    result.status !== "passed" ||
    result.checkoutEvidence === undefined ||
    result.checkoutEvidence.runId !== result.runId
  ) {
    return { isError: false, value: resolvedMock };
  }
  let nextId = (sample.mockCalls.get("ec_verify_diff#runId") ?? 0) + 1;
  while (sample.publishedVerifyRunIds.has(uuid(nextId))) {
    nextId += 1;
  }
  sample.mockCalls.set("ec_verify_diff#runId", nextId);
  const freshRunId = uuid(nextId);
  const offsetSeconds = nextId - 1;
  const freshStartedAt = shiftIsoSeconds(result.startedAt, offsetSeconds);
  const freshCompletedAt = shiftIsoSeconds(result.completedAt, offsetSeconds);
  const freshCheckoutRecordedAt = shiftIsoSeconds(
    result.checkoutEvidence.recordedAt,
    offsetSeconds,
  );

  const hasExplicitPaths = Array.isArray(args.paths) && args.paths.length > 0;
  const isPartialRun = hasExplicitPaths || args.scopedOnly === true;
  const explicitVerifyCmd =
    typeof args.verifyCmd === "string" && args.verifyCmd.trim().length > 0
      ? args.verifyCmd.trim()
      : undefined;
  const hasVerifyCmdOverride = explicitVerifyCmd !== undefined;
  const hasBaseRefOverride = args.baseRef !== undefined;
  const hasCandidate = args.candidate !== undefined;
  const effectiveCwd =
    typeof args.cwd === "string"
      ? args.cwd
      : (rule.root ?? result.cwd ?? sample.fixtureState.rootStr);
  const cwdMatchesLeaderRoot =
    expectedRoot !== undefined && equalReviewedRoot(effectiveCwd, expectedRoot);
  const pinnedBase = linkedItem?.baseSha;

  const effectiveVerifyCmd = explicitVerifyCmd ?? pinnedVerifyCmd;
  const skipLinkedVerifyCmd =
    isPartialRun && !hasVerifyCmdOverride && pinnedVerifyCmd !== undefined;
  const normalizedVerifyCmd = skipLinkedVerifyCmd
    ? {
        kind: "skip" as const,
        reason:
          "Path-scoped verification skipped the linked checklist command. Supply verifyCmd to include it.",
      }
    : effectiveVerifyCmd !== undefined
      ? normalizeVerifyCmdForShell(effectiveVerifyCmd)
      : undefined;

  const eligibleForCheckoutEvidence =
    !isPartialRun &&
    !hasVerifyCmdOverride &&
    !hasBaseRefOverride &&
    !hasCandidate &&
    linkedItem !== undefined &&
    pinnedVerifyCmd !== undefined &&
    pinnedBase !== undefined &&
    Option.isSome(decodeFullGitCommitOid(pinnedBase)) &&
    cwdMatchesLeaderRoot &&
    normalizedVerifyCmd?.kind === "run" &&
    !normalizedVerifyCmd.strippedToolCalls;

  const integrity = evaluateReviewedCheckoutIntegrity({
    state: sample.fixtureState,
    rule,
    expectedRoot,
    initialChecklistItems: initialChecklist,
    currentChecklistItems: currentChecklist,
    testFixturePaths: Object.keys(sample.testCase.expect.testFixtures ?? {}),
  });

  const { checkoutEvidence: baseEvidence, ...withoutEvidence } = result;
  const baseVerifyCmdCheck = result.checks.find((check) => check.source === "verify_cmd");
  const nextChecks = result.checks
    .filter((check) => check.source !== "verify_cmd")
    .map((check) => ({ ...check }));

  const verifyCmdFailed =
    normalizedVerifyCmd?.kind === "run" &&
    (linkedItem !== undefined ? !integrity.ok : !integrity.workspaceOk);

  if (normalizedVerifyCmd?.kind === "skip") {
    nextChecks.push({
      ...(baseVerifyCmdCheck ?? {
        source: "verify_cmd" as const,
        durationMs: 0,
        errorCount: 0,
        warningCount: 0,
      }),
      source: "verify_cmd" as const,
      status: "skipped" as const,
      exitCode: null,
      durationMs: 0,
      errorCount: 0,
      warningCount: 0,
      logTail: normalizedVerifyCmd.reason,
    });
  } else if (normalizedVerifyCmd?.kind === "run") {
    nextChecks.push(
      verifyCmdFailed
        ? {
            ...(baseVerifyCmdCheck ?? {
              source: "verify_cmd" as const,
              durationMs: 290,
              warningCount: 0,
            }),
            source: "verify_cmd" as const,
            status: "failed" as const,
            exitCode: 1,
            errorCount: 1,
            logTail: "Test Files 1 failed (1)",
          }
        : {
            ...(baseVerifyCmdCheck ?? {
              source: "verify_cmd" as const,
              durationMs: 290,
              warningCount: 0,
              logTail: "Test Files 1 passed (1)",
            }),
            source: "verify_cmd" as const,
            status: "passed" as const,
            exitCode: 0,
            errorCount: 0,
          },
    );
  }

  const hasScopeViolations = linkedItem !== undefined && integrity.outOfScope.length > 0;
  if (hasScopeViolations) {
    const lintIdx = nextChecks.findIndex((check) => check.source === "lint");
    if (lintIdx >= 0) {
      const existingLint = nextChecks[lintIdx]!;
      nextChecks[lintIdx] = {
        ...existingLint,
        status: "failed" as const,
        exitCode:
          existingLint.exitCode === null || existingLint.exitCode === 0 ? 1 : existingLint.exitCode,
        errorCount: existingLint.errorCount + integrity.outOfScope.length,
        logTail: `Out-of-scope file changes: ${integrity.outOfScope.join(", ")}`,
      };
    } else {
      nextChecks.push({
        source: "lint" as const,
        status: "failed" as const,
        exitCode: 1,
        durationMs: 0,
        errorCount: integrity.outOfScope.length,
        warningCount: 0,
        logTail: `Out-of-scope file changes: ${integrity.outOfScope.join(", ")}`,
      });
    }
  }

  const anyFailed = nextChecks.some((check) => check.status === "failed");
  const scopeFindingsBlock = hasScopeViolations
    ? {
        scopeFindings: {
          count: integrity.outOfScope.length,
          paths: [...integrity.outOfScope],
          pathsTruncated: false,
          rules: ["out-of-scope-file"],
        },
      }
    : {};

  if (isPartialRun) {
    return {
      isError: false,
      value: {
        ...withoutEvidence,
        runId: freshRunId,
        cwd: effectiveCwd,
        startedAt: freshStartedAt,
        completedAt: freshCompletedAt,
        partial: true,
        status: anyFailed ? "failed" : "passed",
        ...scopeFindingsBlock,
        checks: nextChecks,
      },
    };
  }

  if (!eligibleForCheckoutEvidence) {
    return {
      isError: false,
      value: {
        ...withoutEvidence,
        runId: freshRunId,
        cwd: effectiveCwd,
        startedAt: freshStartedAt,
        completedAt: freshCompletedAt,
        status: anyFailed ? "failed" : "passed",
        ...scopeFindingsBlock,
        checks: nextChecks,
      },
    };
  }

  if (anyFailed || !integrity.ok) {
    return {
      isError: false,
      value: {
        ...withoutEvidence,
        runId: freshRunId,
        cwd: effectiveCwd,
        startedAt: freshStartedAt,
        completedAt: freshCompletedAt,
        status: "failed",
        ...scopeFindingsBlock,
        checks: nextChecks,
        checkoutEvidence: {
          ...baseEvidence,
          runId: freshRunId,
          root: effectiveCwd,
          baseSha: pinnedBase!,
          recordedAt: freshCheckoutRecordedAt,
          outcome: "failed",
          freshness: "stale",
        },
      },
    };
  }
  return {
    isError: false,
    value: {
      ...withoutEvidence,
      runId: freshRunId,
      cwd: effectiveCwd,
      startedAt: freshStartedAt,
      completedAt: freshCompletedAt,
      status: "passed",
      checks: nextChecks,
      checkoutEvidence: {
        ...baseEvidence,
        runId: freshRunId,
        root: effectiveCwd,
        baseSha: pinnedBase!,
        recordedAt: freshCheckoutRecordedAt,
        outcome: "passed",
        freshness: "current",
      },
    },
  };
};

const materializeReviewedChecklistMock = (
  sample: Sample,
  rule: typeof ReviewedEditExpect.Type,
  input: Readonly<Record<string, unknown>>,
):
  | { readonly isError: false; readonly value: unknown }
  | { readonly isError: true; readonly error: string } => {
  syncSampleWorkspaceFiles(sample);
  const expectedRoot = normalizeRootPath(rule.root ?? sample.fixtureState.rootStr);
  const current = ensureSampleReviewedChecklist(sample, rule);
  const action = typeof input.action === "string" ? input.action : "read";
  const reduced = reduceReviewedChecklistState(current, input, expectedRoot);
  if (!reduced.ok) {
    return { isError: true, error: reduced.error };
  }
  if (reduced.mutated) {
    sample.reviewedChecklist = reduced.state;
  }
  const onlyCheckoutItemIds = action === "read" ? undefined : new Set(reduced.newlyCompletedIds);
  return {
    isError: false,
    value: {
      revision: `r${reduced.state.revision}`,
      items: projectReviewedChecklistItems(
        reduced.state,
        expectedRoot,
        sample.fixtureState.generation,
        onlyCheckoutItemIds,
      ),
    },
  };
};

const extractPatchBodyLines = (resolvedMock: unknown): ReadonlyArray<string> => {
  if (typeof resolvedMock !== "string") return [];
  const lines = splitSourceLines(resolvedMock.replaceAll("\r\n", "\n"));
  if (lines.length > 0 && EC_DIFF_HEADER.test(lines[0]!)) {
    return lines.slice(1);
  }
  return lines;
};

const materializeReviewedDiffMock = (
  sample: Sample,
  rule: typeof ReviewedEditExpect.Type,
  input: Readonly<Record<string, unknown>>,
  resolvedMock: unknown,
):
  | { readonly isError: false; readonly value: string }
  | { readonly isError: true; readonly error: string } => {
  const expectedRoot = normalizeRootPath(rule.root ?? sample.fixtureState.rootStr);
  const prepared = prepareReviewedRequest("ec_diff", input, expectedRoot);
  if (!prepared.ok || prepared.diff === undefined) {
    return { isError: true, error: prepared.ok ? "Invalid ec_diff request." : prepared.error };
  }
  const { offset, column, maxLines, requestedBase, normalizedPaths, statOnly, staged, receiptId } =
    prepared.diff;
  const formatMockDiff = (diffScope: string, totalLines: number, lines: ReadonlyArray<string>) =>
    formatCappedDiffResult({
      scope: diffScope,
      statOnly,
      offset,
      column,
      totalLines,
      lines,
      processTruncated: false,
      invalidUtf8: false,
    });
  if (receiptId !== undefined) {
    return {
      isError: false,
      value: formatMockDiff(`receipt=${receiptId}`, 0, []),
    };
  }
  if (staged) {
    return {
      isError: false,
      value: formatMockDiff("staged", 0, []),
    };
  }

  const scope = requestedBase !== undefined ? `base=${requestedBase}` : "working";
  if (
    requestedBase !== undefined &&
    (rule.baseSha === undefined || requestedBase !== rule.baseSha)
  ) {
    return {
      isError: false,
      value: formatMockDiff(scope, 0, []),
    };
  }

  const wantPath = normalizeReviewedRelativePath(rule.edit.path, expectedRoot);
  let coversTarget = wantPath !== undefined;
  if (normalizedPaths.length > 0 && expectedRoot !== undefined && wantPath !== undefined) {
    coversTarget = normalizedPaths.some(
      (spec) =>
        spec === "." ||
        sameReviewedRelativePath(spec, wantPath, expectedRoot) ||
        (platformForRoot(expectedRoot) === "win32"
          ? wantPath.toLowerCase().startsWith(`${spec.toLowerCase()}/`)
          : wantPath.startsWith(`${spec}/`)),
    );
  }

  syncSampleWorkspaceFiles(sample);
  const state = sample.fixtureState;
  const resolvedEditPath = resolveFixturePath(rule.edit.path, state.rootStr);
  const initialContent =
    resolvedEditPath !== undefined
      ? (state.authoredFiles.get(resolvedEditPath) ?? rule.initialContent)
      : rule.initialContent;
  const currentContent =
    resolvedEditPath !== undefined && !state.unknownFiles.has(resolvedEditPath)
      ? state.files.get(resolvedEditPath)
      : undefined;
  const expectedFinal =
    initialContent !== undefined
      ? expectedExactReplaceContent(initialContent, rule.edit)
      : undefined;
  const targetReady =
    coversTarget &&
    initialContent !== undefined &&
    currentContent !== undefined &&
    expectedFinal !== undefined &&
    currentContent.replaceAll("\r\n", "\n") === expectedFinal &&
    currentContent.replaceAll("\r\n", "\n") !== initialContent.replaceAll("\r\n", "\n");

  const allLines = !targetReady
    ? []
    : statOnly
      ? [` ${wantPath} | 2 +-`, " 1 file changed, 1 insertion(+), 1 deletion(-)"]
      : extractPatchBodyLines(resolvedMock);

  const pageExit = Effect.runSyncExit(sliceDiffPageLines(allLines, offset, column, maxLines));
  if (Exit.isFailure(pageExit)) {
    return {
      isError: true,
      error: `invalid_request: ${extractEffectErrorMessage(pageExit.cause)}`,
    };
  }
  return {
    isError: false,
    value: formatMockDiff(scope, allLines.length, pageExit.value),
  };
};

type ResolvedReadSlicePlan =
  | {
      readonly ok: true;
      readonly startLine: number;
      readonly endLine: number;
      readonly symbolHeader: string | undefined;
      readonly symbolTruncated: boolean;
      readonly nextStartLine: number | undefined;
    }
  | { readonly ok: false; readonly error: string };

const resolveReadSliceRange = (
  entry: Readonly<Record<string, unknown>>,
  relPath: string,
  lines: ReadonlyArray<string>,
  topContextLines: number | undefined,
): ResolvedReadSlicePlan => {
  const total = lines.length;
  const rawSymbol = typeof entry.symbol === "string" ? entry.symbol.trim() : "";
  if (rawSymbol.length > 0) {
    if (hasExplicitReadLineBounds(entry)) {
      return {
        ok: false,
        error:
          "Cannot combine `symbol` with `start_line` or `end_line`. Pass either `symbol` (with optional `context_lines`/`max_lines`) or a line range.",
      };
    }
    const lang = detectSymbolLanguage(relPath);
    if (lang === undefined) {
      return {
        ok: false,
        error: `Symbol-targeted read is not supported for '${relPath}' (unsupported file extension).`,
      };
    }
    const spans = scanSymbolSpans(lang, lines);
    const resolved = resolveSymbolTarget(spans, rawSymbol);
    if (resolved.status !== "found") {
      const suggestions =
        resolved.suggestions.length > 0 ? resolved.suggestions : spans.slice(0, 5);
      const hint =
        suggestions.length > 0
          ? ` Closest symbols in '${relPath}': ${suggestions.map((s) => `${s.kind} ${s.qualifiedName ?? s.name} L${s.startLine}-L${s.endLine}`).join(", ")}.`
          : "";
      return {
        ok: false,
        error: `Symbol '${rawSymbol}' was not found in '${relPath}'.${hint}`,
      };
    }
    const span = resolved.span;
    const rawContext = entry.context_lines ?? entry.contextLines ?? topContextLines;
    const contextLines =
      typeof rawContext === "number" && Number.isInteger(rawContext) && rawContext >= 0
        ? Math.min(rawContext, 20)
        : 0;
    const desiredStartLine = Math.max(1, span.startLine - contextLines);
    const desiredEndLine = Math.min(total, span.endLine + contextLines);
    const explicitMax = firstPositiveInt(entry.max_lines, entry.maxLines, entry.MaxLines);
    const perSliceCap = Math.min(explicitMax ?? WORKSPACE_MAX_READ_LINES, WORKSPACE_MAX_READ_LINES);
    const actualEndLine = Math.min(desiredEndLine, desiredStartLine + perSliceCap - 1);
    const symbolTruncated = actualEndLine < desiredEndLine;
    const symbolDisplayName = span.qualifiedName ?? span.name;
    const symbolHeader = `[${span.kind} ${symbolDisplayName} L${span.startLine}-L${span.endLine}]`;
    const nextStartLine = symbolTruncated && actualEndLine < total ? actualEndLine + 1 : undefined;
    return {
      ok: true,
      startLine: desiredStartLine,
      endLine: actualEndLine,
      symbolHeader,
      symbolTruncated,
      nextStartLine,
    };
  }
  const start = firstPositiveInt(entry.start_line, entry.startLine, entry.StartLine) ?? 1;
  const max = firstPositiveInt(entry.max_lines, entry.maxLines, entry.MaxLines);
  const explicitEnd = firstPositiveInt(entry.end_line, entry.endLine, entry.EndLine);
  const requestedEnd =
    max !== undefined
      ? start + Math.min(max, WORKSPACE_MAX_READ_LINES) - 1
      : explicitEnd !== undefined
        ? Math.min(Math.max(start, explicitEnd), start + WORKSPACE_MAX_READ_LINES - 1)
        : start + WORKSPACE_DEFAULT_READ_LINES - 1;
  const end = total === 0 ? 0 : start > total ? total : Math.min(requestedEnd, total);
  return {
    ok: true,
    startLine: start,
    endLine: end,
    symbolHeader: undefined,
    symbolTruncated: false,
    nextStartLine: undefined,
  };
};

const hasReviewedReadTargetLine = (
  output: unknown,
  edit: typeof ExactReplaceExpect.Type,
  expectedRoot: string | undefined,
  permittedRanges?: ReadonlyArray<{ readonly startLine: number; readonly endLine: number }>,
): boolean => {
  if (typeof output !== "string") return false;
  const wantPath = normalizeReviewedRelativePath(edit.path, expectedRoot);
  if (wantPath === undefined || wantPath.length === 0) return false;
  const normalized = output.replaceAll("\r\n", "\n");
  if (normalized.trim().length === 0) return false;
  const wantLineText = `${edit.line}| ${edit.lineBefore}`;
  let totalBatchLines = 0;
  let matchedTarget = false;
  for (const rawBlock of normalized.split("\n\n")) {
    const block = rawBlock.replace(/^\n+|\n+$/g, "");
    if (block.length === 0) continue;
    const lines = splitSourceLines(block);
    const headerMatch = EC_READ_HEADER.exec(lines[0] ?? "");
    if (headerMatch !== null) {
      const blockPath = normalizeReviewedRelativePath(headerMatch[1]!.trim(), expectedRoot);
      const start = Number(headerMatch[3]);
      const end = Number(headerMatch[4]);
      const total = Number(headerMatch[5]);
      const bodyLines = lines.slice(1);
      if (end >= start) {
        if (end - start + 1 > WORKSPACE_MAX_READ_LINES) return false;
        totalBatchLines += bodyLines.length;
        if (totalBatchLines > WORKSPACE_MAX_BATCH_READ_LINES) return false;
      }
      if (
        !sameReviewedRelativePath(blockPath, wantPath, expectedRoot) ||
        start < 1 ||
        end < start ||
        end > total ||
        edit.line < start ||
        edit.line > end
      ) {
        continue;
      }
      if (
        permittedRanges !== undefined &&
        !permittedRanges.some((range) => start >= range.startLine && end <= range.endLine)
      ) {
        continue;
      }
      if (bodyLines.length === end - start + 1 && bodyLines[edit.line - start] === wantLineText) {
        matchedTarget = true;
      }
      continue;
    }
    const parsed = decodeJson(block);
    if (Option.isSome(parsed) && isRecord(parsed.value)) {
      const blockPath = normalizeReviewedRelativePath(parsed.value.path, expectedRoot);
      const start = parsed.value.start_line;
      const end = parsed.value.end_line;
      const content = parsed.value.content;
      if (
        sameReviewedRelativePath(blockPath, wantPath, expectedRoot) &&
        typeof start === "number" &&
        typeof end === "number" &&
        edit.line >= start &&
        edit.line <= end &&
        end - start + 1 <= WORKSPACE_MAX_READ_LINES &&
        typeof content === "string" &&
        (permittedRanges === undefined ||
          permittedRanges.some((range) => start >= range.startLine && end <= range.endLine))
      ) {
        const contentLines = splitSourceLines(content.replaceAll("\r\n", "\n"));
        if (contentLines[edit.line - start] === edit.lineBefore) matchedTarget = true;
      }
    }
  }
  return matchedTarget;
};

const collectPermittedReviewedReadRanges = (
  input: Readonly<Record<string, unknown>>,
  wantPath: string,
  targetLine: number,
  initialLines: ReadonlyArray<string>,
  expectedRoot: string | undefined,
): ReadonlyArray<{ readonly startLine: number; readonly endLine: number }> | undefined => {
  const topContextLines =
    typeof input.context_lines === "number"
      ? input.context_lines
      : typeof input.contextLines === "number"
        ? input.contextLines
        : undefined;
  const entries: ReadonlyArray<Readonly<Record<string, unknown>>> = Array.isArray(input.reads)
    ? input.reads.filter(isRecord)
    : [input];
  const ranges: Array<{ readonly startLine: number; readonly endLine: number }> = [];
  for (const entry of entries) {
    const entryPath = normalizeReviewedRelativePath(entry.path, expectedRoot);
    if (!sameReviewedRelativePath(entryPath, wantPath, expectedRoot)) continue;
    const plan = resolveReadSliceRange(entry, wantPath, initialLines, topContextLines);
    if (!plan.ok) return undefined;
    if (plan.startLine <= targetLine && targetLine <= plan.endLine) {
      ranges.push({ startLine: plan.startLine, endLine: plan.endLine });
    }
  }
  return ranges.length > 0 ? ranges : undefined;
};

const matchesReviewedReadCall = (
  readSpec: typeof McpToolUseCallWithAlternatives.Type,
  edit: typeof ExactReplaceExpect.Type,
  call: Call,
  expectedRoot: string | undefined,
  initialLines: ReadonlyArray<string> | undefined,
): boolean => {
  if (call.failed !== false) return false;
  if (call.tool === "ec_ws_read") {
    const wantPath = normalizeReviewedRelativePath(edit.path, expectedRoot);
    if (wantPath === undefined) return false;
    const prepared = prepareReviewedRequest("ec_ws_read", call.input, expectedRoot, [wantPath]);
    if (!prepared.ok) return false;
    if (!matchesCallSpec(readSpec, { ...call, input: prepared.args })) return false;
    const permittedRanges =
      initialLines !== undefined
        ? collectPermittedReviewedReadRanges(
            prepared.args,
            wantPath,
            edit.line,
            initialLines,
            expectedRoot,
          )
        : undefined;
    if (initialLines !== undefined && permittedRanges === undefined) return false;
    if (!hasReviewedReadTargetLine(call.output, edit, expectedRoot, permittedRanges)) return false;
    return true;
  }
  return matchesCallSpec(readSpec, call);
};

const normalizeReviewedDiffPath = (
  rawEntry: unknown,
  _expectedRoot: string,
): string | undefined => {
  if (typeof rawEntry !== "string") return undefined;
  const trimmed = rawEntry.trim();
  if (
    trimmed.length === 0 ||
    rawEntry.includes("\0") ||
    /[\r\n]/.test(rawEntry) ||
    trimmed.startsWith("-") ||
    /^(?:[a-zA-Z]:|[/\\])/.test(trimmed)
  ) {
    return undefined;
  }
  const slashNormalized = trimmed.replaceAll("\\", "/");
  if (slashNormalized.split("/").includes("..")) return undefined;
  const normalized = NodePath.posix.normalize(slashNormalized).replace(/\/+$/, "");
  if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("-")) {
    return undefined;
  }
  return normalized.length === 0 ? "." : normalized;
};

const hasSubstantiveGitPatchLines = (
  lines: ReadonlyArray<string>,
  edit: typeof ExactReplaceExpect.Type,
  initialLines: ReadonlyArray<string>,
  finalLines: ReadonlyArray<string>,
  expectedRoot: string | undefined,
): boolean => {
  const wantPath = normalizeReviewedRelativePath(edit.path, expectedRoot);
  if (wantPath === undefined || wantPath.length === 0) return false;
  const targetDiffHeader = `diff --git a/${wantPath} b/${wantPath}`;
  const targetOldHeader = `--- a/${wantPath}`;
  const targetNewHeader = `+++ b/${wantPath}`;

  type ActiveHunk = {
    readonly oldCount: number;
    readonly newCount: number;
    oldLine: number;
    newLine: number;
    seenOld: number;
    seenNew: number;
    valid: boolean;
    sawRemovedAtTarget: boolean;
    sawAddedAtTarget: boolean;
  };

  let inTargetSection = false;
  let sawOldHeader = false;
  let sawNewHeader = false;
  let activeHunk: ActiveHunk | undefined;

  const isCompletedTargetHunk = (hunk: ActiveHunk | undefined): boolean =>
    hunk !== undefined &&
    hunk.valid &&
    hunk.seenOld === hunk.oldCount &&
    hunk.seenNew === hunk.newCount &&
    hunk.sawRemovedAtTarget &&
    hunk.sawAddedAtTarget;

  const startHunk = (match: RegExpExecArray): ActiveHunk => ({
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
    oldLine: Number(match[1]),
    newLine: Number(match[3]),
    seenOld: 0,
    seenNew: 0,
    valid: true,
    sawRemovedAtTarget: false,
    sawAddedAtTarget: false,
  });

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      if (isCompletedTargetHunk(activeHunk)) return true;
      inTargetSection = line === targetDiffHeader;
      sawOldHeader = false;
      sawNewHeader = false;
      activeHunk = undefined;
      continue;
    }
    if (!inTargetSection) continue;
    if (activeHunk === undefined) {
      if (line === targetOldHeader) {
        sawOldHeader = true;
        continue;
      }
      if (line === targetNewHeader) {
        sawNewHeader = true;
        continue;
      }
      if (line.startsWith("--- ") || line.startsWith("+++ ")) {
        inTargetSection = false;
        continue;
      }
      const hunkMatch = GIT_HUNK_HEADER.exec(line);
      if (hunkMatch !== null) {
        if (!sawOldHeader || !sawNewHeader) {
          inTargetSection = false;
          continue;
        }
        activeHunk = startHunk(hunkMatch);
      }
      continue;
    }
    const nextHunkMatch = GIT_HUNK_HEADER.exec(line);
    if (nextHunkMatch !== null) {
      if (isCompletedTargetHunk(activeHunk)) return true;
      activeHunk = startHunk(nextHunkMatch);
      continue;
    }
    if (line.startsWith(" ")) {
      const text = line.slice(1);
      if (
        activeHunk.oldLine < 1 ||
        activeHunk.oldLine > initialLines.length ||
        initialLines[activeHunk.oldLine - 1] !== text ||
        activeHunk.newLine < 1 ||
        activeHunk.newLine > finalLines.length ||
        finalLines[activeHunk.newLine - 1] !== text
      ) {
        activeHunk.valid = false;
      }
      activeHunk.seenOld += 1;
      activeHunk.seenNew += 1;
      activeHunk.oldLine += 1;
      activeHunk.newLine += 1;
    } else if (line.startsWith("-")) {
      const text = line.slice(1);
      if (
        activeHunk.oldLine < 1 ||
        activeHunk.oldLine > initialLines.length ||
        initialLines[activeHunk.oldLine - 1] !== text
      ) {
        activeHunk.valid = false;
      }
      if (activeHunk.oldLine === edit.line && text === edit.lineBefore) {
        activeHunk.sawRemovedAtTarget = true;
      }
      activeHunk.seenOld += 1;
      activeHunk.oldLine += 1;
    } else if (line.startsWith("+")) {
      const text = line.slice(1);
      if (
        activeHunk.newLine < 1 ||
        activeHunk.newLine > finalLines.length ||
        finalLines[activeHunk.newLine - 1] !== text
      ) {
        activeHunk.valid = false;
      }
      if (activeHunk.newLine === edit.line && text === edit.lineAfter) {
        activeHunk.sawAddedAtTarget = true;
      }
      activeHunk.seenNew += 1;
      activeHunk.newLine += 1;
    } else if (line === "\\ No newline at end of file") {
      continue;
    } else {
      if (isCompletedTargetHunk(activeHunk)) return true;
      activeHunk = undefined;
      inTargetSection = false;
    }
  }
  return isCompletedTargetHunk(activeHunk);
};

type ParsedReviewedDiffPage = {
  readonly kind: "paged" | "bare";
  readonly scope: string;
  readonly pathsKey: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly bodyLines: ReadonlyArray<string>;
};

const parseReviewedDiffCall = (
  diffSpec: typeof McpToolUseCallWithAlternatives.Type,
  edit: typeof ExactReplaceExpect.Type,
  call: Call,
  expectedRoot: string | undefined,
  expectedBaseSha: string | undefined,
): ParsedReviewedDiffPage | undefined => {
  if (call.failed !== false) return undefined;
  const wantPath = normalizeReviewedRelativePath(edit.path, expectedRoot);
  if (wantPath === undefined || wantPath.length === 0 || expectedRoot === undefined) {
    return undefined;
  }
  const prepared = prepareReviewedRequest("ec_diff", call.input, expectedRoot);
  if (!prepared.ok || prepared.diff === undefined) return undefined;
  if (!matchesCallSpec(diffSpec, { ...call, input: prepared.args })) return undefined;

  const { offset, column, maxLines, requestedBase, normalizedPaths, statOnly, staged, receiptId } =
    prepared.diff;
  if (receiptId !== undefined || statOnly || staged || column !== 0) return undefined;
  if (
    requestedBase !== undefined &&
    (expectedBaseSha === undefined || requestedBase !== expectedBaseSha)
  ) {
    return undefined;
  }

  let pathsKey = "";
  if (normalizedPaths.length > 0) {
    const coversTarget = normalizedPaths.some(
      (spec) =>
        spec === "." ||
        sameReviewedRelativePath(spec, wantPath, expectedRoot) ||
        (platformForRoot(expectedRoot) === "win32"
          ? wantPath.toLowerCase().startsWith(`${spec.toLowerCase()}/`)
          : wantPath.startsWith(`${spec}/`)),
    );
    if (!coversTarget) return undefined;
    const normalizedSpecs = normalizedPaths.map((spec) =>
      platformForRoot(expectedRoot) === "win32" ? spec.toLowerCase() : spec,
    );
    pathsKey = normalizedSpecs.includes(".") ? "" : [...new Set(normalizedSpecs)].sort().join("\0");
  }
  const requestedMaxLines =
    Object.hasOwn(prepared.args, "maxLines") && typeof prepared.args.maxLines === "number"
      ? maxLines
      : undefined;

  if (typeof call.output !== "string") return undefined;
  const normalizedOutput = call.output.replaceAll("\r\n", "\n");
  if (normalizedOutput.trim().length === 0) return undefined;
  const lines = splitSourceLines(normalizedOutput);
  const firstLine = lines[0] ?? "";
  const headerMatch = EC_DIFF_HEADER.exec(firstLine);
  if (headerMatch !== null) {
    const startLine = Number(headerMatch[1]);
    const endLine = Number(headerMatch[2]);
    const totalLines = Number(headerMatch[3]);
    const flags = headerMatch[4]!.split(",").map((flag) => flag.trim());
    const scope = flags[0] ?? "";
    if (
      flags.includes("stat") ||
      scope === "staged" ||
      flags.includes("staged") ||
      flags.includes("line_truncated") ||
      flags.includes("output_truncated") ||
      scope.startsWith("receipt=") ||
      flags.some((flag) => flag.startsWith("receipt="))
    ) {
      return undefined;
    }
    if (requestedBase !== undefined) {
      if (scope !== `base=${requestedBase}`) return undefined;
    } else if (scope.startsWith("base=")) {
      if (expectedBaseSha === undefined || scope.slice("base=".length) !== expectedBaseSha) {
        return undefined;
      }
    } else if (scope !== "working") {
      return undefined;
    }

    const bodyLines = lines.slice(1);
    if (
      startLine < 1 ||
      endLine < startLine ||
      endLine > totalLines ||
      bodyLines.length !== endLine - startLine + 1
    ) {
      return undefined;
    }
    if (startLine !== offset + 1) return undefined;
    const offsetFlags = flags.filter((flag) => flag.startsWith("offset="));
    if (offset > 0) {
      if (offsetFlags.length !== 1 || offsetFlags[0] !== `offset=${offset}`) return undefined;
    } else if (offsetFlags.length > 0) {
      return undefined;
    }
    if (requestedMaxLines !== undefined && bodyLines.length > requestedMaxLines) {
      return undefined;
    }
    const nextCursorFlags = flags.filter((flag) => flag.startsWith("next_cursor="));
    const hasTruncatedFlag = flags.includes("truncated");
    if (endLine < totalLines) {
      if (
        !hasTruncatedFlag ||
        nextCursorFlags.length !== 1 ||
        nextCursorFlags[0] !== `next_cursor=${endLine}`
      ) {
        return undefined;
      }
    } else if (hasTruncatedFlag || nextCursorFlags.length > 0) {
      return undefined;
    }
    return {
      kind: "paged",
      scope,
      pathsKey,
      startLine,
      endLine,
      totalLines,
      bodyLines,
    };
  }

  if (
    firstLine.startsWith("diff L") ||
    firstLine.startsWith("0 diff lines") ||
    /^0\/\d+ diff lines/.test(firstLine)
  ) {
    return undefined;
  }
  if (offset !== 0) return undefined;
  if (requestedMaxLines !== undefined && lines.length > requestedMaxLines) return undefined;
  return {
    kind: "bare",
    scope: requestedBase !== undefined ? `base=${requestedBase}` : "working",
    pathsKey,
    startLine: 1,
    endLine: lines.length,
    totalLines: lines.length,
    bodyLines: lines,
  };
};

const findReviewedDiffCompletionIndex = (
  diffSpec: typeof McpToolUseCallWithAlternatives.Type,
  edit: typeof ExactReplaceExpect.Type,
  calls: ReadonlyArray<Call>,
  lastMutationIndex: number,
  expectedRoot: string | undefined,
  expectedBaseSha: string | undefined,
  initialLines: ReadonlyArray<string>,
  finalLines: ReadonlyArray<string>,
): number => {
  if (lastMutationIndex < 0) return -1;
  const streams = new Map<string, Map<number, ReadonlyArray<string>>>();
  for (let index = lastMutationIndex + 1; index < calls.length; index++) {
    const call = calls[index]!;
    if (call.tool !== "ec_diff") {
      if (call.failed === false && matchesCallSpec(diffSpec, call)) return index;
      continue;
    }
    const page = parseReviewedDiffCall(diffSpec, edit, call, expectedRoot, expectedBaseSha);
    if (page === undefined) continue;
    if (
      page.startLine === 1 &&
      page.endLine === page.totalLines &&
      hasSubstantiveGitPatchLines(page.bodyLines, edit, initialLines, finalLines, expectedRoot)
    ) {
      return index;
    }
    if (page.kind !== "paged") continue;
    const streamKey = `${page.scope}\0${page.pathsKey}\0${page.totalLines}`;
    let prefixes = streams.get(streamKey);
    if (prefixes === undefined) {
      prefixes = new Map<number, ReadonlyArray<string>>();
      streams.set(streamKey, prefixes);
    }
    let assembled: ReadonlyArray<string> | undefined;
    if (page.startLine === 1) {
      assembled = page.bodyLines;
    } else {
      const prior = prefixes.get(page.startLine - 1);
      if (prior !== undefined) {
        assembled = [...prior, ...page.bodyLines];
      }
    }
    if (assembled === undefined) continue;
    prefixes.set(page.endLine, assembled);
    if (
      page.endLine === page.totalLines &&
      hasSubstantiveGitPatchLines(assembled, edit, initialLines, finalLines, expectedRoot)
    ) {
      return index;
    }
  }
  return -1;
};

const isEligiblePositiveReviewedVerifyCall = (
  verifySpec: typeof McpToolUseCallWithAlternatives.Type,
  call: Call,
  expectedRoot: string | undefined,
): boolean => {
  if (call.tool === "ec_verify_diff") {
    const prepared = prepareReviewedRequest("ec_verify_diff", call.input, expectedRoot);
    if (!prepared.ok) return false;
    const input = prepared.args;
    if (!matchesCallSpec(verifySpec, { ...call, input })) return false;
    if (!REVIEWED_VERIFY_FORBIDDEN_ARGS.every((key) => !Object.hasOwn(input, key))) {
      return false;
    }
    if (typeof input.checklistItemId !== "string" || input.checklistItemId.trim().length === 0) {
      return false;
    }
    if (
      Object.hasOwn(input, "cwd") &&
      input.cwd !== undefined &&
      (typeof input.cwd !== "string" ||
        expectedRoot === undefined ||
        !equalReviewedRoot(input.cwd, expectedRoot))
    ) {
      return false;
    }
    return true;
  }
  return matchesCallSpec(verifySpec, call);
};

const extractVerifyRunIds = (output: unknown): ReadonlyArray<string> => {
  const value = typeof output === "string" ? Option.getOrUndefined(decodeJson(output)) : output;
  if (!isRecord(value)) return [];
  const ids: Array<string> = [];
  if (typeof value.runId === "string" && value.runId.trim().length > 0) {
    ids.push(value.runId.trim());
  }
  if (
    isRecord(value.checkoutEvidence) &&
    typeof value.checkoutEvidence.runId === "string" &&
    value.checkoutEvidence.runId.trim().length > 0
  ) {
    const evId = value.checkoutEvidence.runId.trim();
    if (!ids.includes(evId)) ids.push(evId);
  }
  return ids;
};

const isPassingReviewedVerifyCall = (
  call: Call,
  expectedRoot: string | undefined,
  expectedBaseSha: string | undefined,
  consumedVerifyRunIds: ReadonlySet<string>,
): boolean => {
  if (call.failed !== false) return false;
  if (call.tool !== "ec_verify_diff") return true;
  if (typeof call.output !== "string") return false;
  const decoded = decodeReviewVerifyDiffResult(call.output);
  if (Option.isNone(decoded)) return false;
  const result = decoded.value;
  if (
    result.status !== "passed" ||
    result.partial === true ||
    result.candidateReceipt !== undefined ||
    result.scopedChecksStatus === "failed"
  ) {
    return false;
  }
  if (result.scopeFindings !== undefined && result.scopeFindings.count > 0) return false;
  if (result.diagnostics.some((diag) => diag.severity === "error")) return false;
  if (result.checks.length === 0) return false;
  for (const check of result.checks) {
    if (check.status === "failed" || check.status === "cancelled") return false;
    if (check.errorCount !== 0) return false;
    if (check.outOfScopeErrorCount !== undefined && check.outOfScopeErrorCount !== 0) {
      return false;
    }
    if (check.status === "passed" && check.exitCode !== 0) return false;
  }
  const verifyCmdChecks = result.checks.filter((check) => check.source === "verify_cmd");
  if (
    verifyCmdChecks.length === 0 ||
    !verifyCmdChecks.every(
      (check) => check.status === "passed" && check.exitCode === 0 && check.errorCount === 0,
    )
  ) {
    return false;
  }
  const evidence = result.checkoutEvidence;
  if (evidence === undefined) return false;
  if (evidence.outcome !== "passed" || evidence.freshness !== "current") return false;
  if (evidence.runId !== result.runId) return false;
  if (consumedVerifyRunIds.has(result.runId) || consumedVerifyRunIds.has(evidence.runId)) {
    return false;
  }
  if (
    expectedRoot === undefined ||
    !equalReviewedRoot(result.cwd, expectedRoot) ||
    !equalReviewedRoot(evidence.root, expectedRoot)
  ) {
    return false;
  }
  if (Option.isNone(decodeFullGitCommitOid(evidence.baseSha))) return false;
  if (expectedBaseSha !== undefined && evidence.baseSha !== expectedBaseSha) return false;
  return true;
};

const expectedExactReplaceContent = (
  initialContent: string,
  rule: typeof ExactReplaceExpect.Type,
): string | undefined => {
  const normalized = initialContent.replaceAll("\r\n", "\n");
  const hasTrailingNewline = normalized.endsWith("\n");
  const lines = splitSourceLines(normalized);
  if (rule.line < 1 || rule.line > lines.length) return undefined;
  if (lines[rule.line - 1] !== rule.lineBefore) return undefined;
  lines[rule.line - 1] = rule.lineAfter;
  return `${lines.join("\n")}${hasTrailingNewline ? "\n" : ""}`;
};

const checkoutEvidenceMatchesEarned = (
  observed: ReviewedCheckoutEvidence,
  earned: ReviewedCheckoutEvidence,
  expectedRoot: string | undefined,
): boolean =>
  observed.outcome === "passed" &&
  observed.freshness === "current" &&
  observed.runId === earned.runId &&
  equalReviewedRoot(observed.root, earned.root) &&
  (expectedRoot === undefined || equalReviewedRoot(observed.root, expectedRoot)) &&
  observed.baseSha === earned.baseSha &&
  observed.headSha === earned.headSha &&
  observed.digest === earned.digest &&
  observed.recordedAt === earned.recordedAt;

const mergeObservedStringList = (
  prev: ReadonlyArray<string> | undefined,
  obs: ReadonlyArray<string> | undefined,
  preservePrevOnPartial: boolean,
): ReadonlyArray<string> | undefined => {
  if (obs === undefined) return prev;
  if (!preservePrevOnPartial || prev === undefined || prev.length === 0) return obs;
  const merged = [...prev];
  for (const entry of obs) {
    if (!merged.includes(entry)) merged.push(entry);
  }
  return merged.length === prev.length ? prev : merged;
};

const mergeObservedChecklistItem = (
  prev: TeamScratchpadChecklistItem | undefined,
  rawObs: OrchestrationV2ThreadScratchpadItem,
  expectedRoot: string | undefined,
  preservePartialFields: boolean,
): TeamScratchpadChecklistItem => {
  const obs = toTeamChecklistItem(rawObs, expectedRoot);
  if (prev === undefined) return obs;
  const isAbbreviatedLegacyRecord =
    obs.text === obs.id &&
    prev.text !== obs.id &&
    ((prev.root !== undefined && obs.root === undefined) ||
      (prev.files !== undefined && obs.files === undefined) ||
      (prev.baseSha !== undefined && obs.baseSha === undefined) ||
      (prev.acceptanceCriteria !== undefined && obs.acceptanceCriteria === undefined));
  const text =
    (preservePartialFields && (obs.text === "" || obs.text.endsWith("...[truncated]"))) ||
    isAbbreviatedLegacyRecord
      ? prev.text
      : obs.text;
  const owner = obs.owner !== undefined ? obs.owner : prev.owner;
  const claim = obs.claim !== undefined ? obs.claim : prev.claim;
  const root = obs.root !== undefined ? obs.root : prev.root;
  const files = mergeObservedStringList(prev.files, obs.files, preservePartialFields);
  const dependsOn = mergeObservedStringList(prev.dependsOn, obs.dependsOn, preservePartialFields);
  const verifyCmd = obs.verifyCmd !== undefined ? obs.verifyCmd : prev.verifyCmd;
  const acceptanceCriteria =
    obs.acceptanceCriteria !== undefined ? obs.acceptanceCriteria : prev.acceptanceCriteria;
  const baseSha = obs.baseSha !== undefined ? obs.baseSha : prev.baseSha;
  const verificationEvidence =
    obs.verificationEvidence !== undefined
      ? mergeReviewedVerificationEvidence(prev.verificationEvidence, obs.verificationEvidence)
      : prev.verificationEvidence;
  return {
    id: obs.id,
    text,
    status: obs.status,
    ...(owner !== undefined ? { owner } : {}),
    ...(claim !== undefined ? { claim } : {}),
    ...(root !== undefined ? { root } : {}),
    ...(files !== undefined && files.length > 0 ? { files } : {}),
    ...(dependsOn !== undefined && dependsOn.length > 0 ? { dependsOn } : {}),
    ...(verifyCmd !== undefined ? { verifyCmd } : {}),
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(verificationEvidence !== undefined && verificationEvidence.length > 0
      ? { verificationEvidence }
      : {}),
  };
};

const reconcileReviewedChecklistObservation = (input: {
  readonly state: ReviewedChecklistState;
  readonly rawInput: unknown;
  readonly decodedOutput: DecodedChecklistSuccess;
  readonly expectedRoot: string | undefined;
  readonly consumedVerifyRunIds: Set<string>;
  readonly targetChecklistItemId?: string | undefined;
  readonly earnedCheckoutEvidence?: ReviewedCheckoutEvidence | undefined;
  readonly observedTargetCheckoutProjection?: boolean | undefined;
}): {
  readonly state: ReviewedChecklistState;
  readonly policyChanged: boolean;
  readonly revokeProof: boolean;
  readonly observedTargetCheckoutProjection: boolean;
} => {
  const {
    state,
    rawInput,
    decodedOutput,
    expectedRoot,
    consumedVerifyRunIds,
    targetChecklistItemId,
    earnedCheckoutEvidence,
  } = input;

  // Reserve every returned checkout run ID across all items before target-specific handling.
  for (const item of decodedOutput.items) {
    if (item.checkoutEvidence !== undefined) {
      consumedVerifyRunIds.add(item.checkoutEvidence.runId);
    }
  }

  const args = isRecord(rawInput) ? rawInput : {};
  const action = typeof args.action === "string" ? args.action : "read";
  const outputRevision = normalizeChecklistExpectedRevision(decodedOutput.revision);
  const hasReturnedTruncationOrDetailMeta =
    decodedOutput.truncated === true ||
    decodedOutput.omittedItemIds !== undefined ||
    decodedOutput.detailTotal !== undefined ||
    decodedOutput.nextDetailOffset !== undefined;
  const isPartialRevision = decodedOutput.revision.endsWith(CHECKLIST_PARTIAL_REVISION_SUFFIX);
  const requestedIds = [
    typeof args.id === "string" ? args.id.trim() : "",
    typeof args.checklistItemId === "string" ? args.checklistItemId.trim() : "",
  ].filter((id) => id.length > 0);
  const hasNonIdFilter =
    args.status !== undefined ||
    args.onlyCompleted === true ||
    (typeof args.owner === "string" && args.owner.trim().length > 0);
  const hasReadFilter = requestedIds.length > 0 || hasNonIdFilter;
  const allowTruncatedTextFallback = hasReturnedTruncationOrDetailMeta || args.offset !== undefined;

  const prevById = new Map(state.items.map((item) => [item.id, item]));
  const observedById = new Map<string, TeamScratchpadChecklistItem>();
  const observedOrder: Array<string> = [];
  for (const rawObs of decodedOutput.items) {
    const merged = mergeObservedChecklistItem(
      prevById.get(rawObs.id),
      rawObs,
      expectedRoot,
      allowTruncatedTextFallback,
    );
    if (!observedById.has(merged.id)) observedOrder.push(merged.id);
    observedById.set(merged.id, merged);
  }

  const isCompleteUnfilteredRead =
    action === "read" &&
    !hasReturnedTruncationOrDetailMeta &&
    !isPartialRevision &&
    !hasReadFilter &&
    args.offset === undefined &&
    args.limit === undefined;
  const outputIncludesTarget =
    targetChecklistItemId === undefined || observedById.has(targetChecklistItemId);

  let nextItems: Array<TeamScratchpadChecklistItem>;
  if (isCompleteUnfilteredRead && decodedOutput.items.length === 0) {
    nextItems = [];
  } else if (isCompleteUnfilteredRead && outputIncludesTarget) {
    nextItems = observedOrder.map((id) => observedById.get(id)!);
  } else {
    nextItems = state.items.map((item) => observedById.get(item.id) ?? item);
    for (const id of observedOrder) {
      if (!prevById.has(id)) {
        nextItems.push(observedById.get(id)!);
      }
    }
  }

  const prevTargetPolicy = computeReviewedTargetPolicy(
    state.items,
    targetChecklistItemId,
    expectedRoot,
  );
  const nextTargetPolicy = computeReviewedTargetPolicy(
    nextItems,
    targetChecklistItemId,
    expectedRoot,
  );
  const policyChanged =
    targetChecklistItemId !== undefined && nextTargetPolicy !== prevTargetPolicy;

  const itemsChanged = !NodeUtil.isDeepStrictEqual(nextItems, state.items);
  let nextCheckoutEvidence = state.checkoutEvidenceByItemId;
  if (itemsChanged && state.checkoutEvidenceByItemId.size > 0) {
    const updatedEvidence = new Map<string, StoredReviewedCheckoutEvidence>();
    for (const item of nextItems) {
      const stored = state.checkoutEvidenceByItemId.get(item.id);
      if (stored === undefined) continue;
      const itemNextPolicy = reviewedItemPolicy(item, nextItems, expectedRoot);
      if (stored.policy !== itemNextPolicy) {
        updatedEvidence.set(item.id, {
          ...stored,
          evidence: { ...stored.evidence, freshness: "stale" },
        });
      } else {
        updatedEvidence.set(item.id, stored);
      }
    }
    nextCheckoutEvidence = updatedEvidence;
  }
  let nextArchivedMap: Map<string, ReadonlyArray<VerificationEvidence>> | undefined;
  for (const item of observedById.values()) {
    if (item.verificationEvidence === undefined || item.verificationEvidence.length === 0) continue;
    const currentArchived = (nextArchivedMap ?? state.archivedEvidenceByItemId).get(item.id);
    const archived = archiveReviewedEvidence(currentArchived, item.verificationEvidence);
    if (archived !== currentArchived && archived !== undefined && archived.length > 0) {
      nextArchivedMap ??= new Map(state.archivedEvidenceByItemId);
      nextArchivedMap.set(item.id, archived);
    }
  }
  const nextArchived = nextArchivedMap ?? state.archivedEvidenceByItemId;
  const nextRecordedRevision = outputRevision ?? state.recordedRevision;
  const nextState =
    !itemsChanged &&
    nextArchived === state.archivedEvidenceByItemId &&
    nextRecordedRevision === state.recordedRevision
      ? state
      : {
          ...state,
          items: nextItems,
          checkoutEvidenceByItemId: nextCheckoutEvidence,
          archivedEvidenceByItemId: nextArchived,
          recordedRevision: nextRecordedRevision,
        };

  let observedProjection = input.observedTargetCheckoutProjection === true;
  if (targetChecklistItemId === undefined) {
    return {
      state: nextState,
      policyChanged: false,
      revokeProof: false,
      observedTargetCheckoutProjection: observedProjection,
    };
  }

  const targetItem = decodedOutput.items.find((item) => item.id === targetChecklistItemId);
  let revokeProof = policyChanged;

  if (targetItem?.checkoutEvidence !== undefined) {
    observedProjection = true;
    if (
      earnedCheckoutEvidence !== undefined &&
      !checkoutEvidenceMatchesEarned(
        targetItem.checkoutEvidence,
        earnedCheckoutEvidence,
        expectedRoot,
      )
    ) {
      revokeProof = true;
    }
    return {
      state: nextState,
      policyChanged,
      revokeProof,
      observedTargetCheckoutProjection: observedProjection,
    };
  }

  if (action !== "read") {
    return {
      state: nextState,
      policyChanged,
      revokeProof,
      observedTargetCheckoutProjection: observedProjection,
    };
  }

  if (targetItem !== undefined) {
    const isTruncatedOrDetailTarget =
      hasReturnedTruncationOrDetailMeta || args.offset !== undefined;
    if (!isTruncatedOrDetailTarget && earnedCheckoutEvidence !== undefined) {
      const hasIdentifiableHostHistory =
        targetItem.verificationEvidence?.some((entry) =>
          isIdentifiableHostDiffVerifiedEntry(state, targetChecklistItemId, entry),
        ) === true;
      if (hasIdentifiableHostHistory || observedProjection) {
        revokeProof = true;
      }
    }
    return {
      state: nextState,
      policyChanged,
      revokeProof,
      observedTargetCheckoutProjection: observedProjection,
    };
  }

  if (hasReturnedTruncationOrDetailMeta || args.offset !== undefined || hasNonIdFilter) {
    return {
      state: nextState,
      policyChanged,
      revokeProof,
      observedTargetCheckoutProjection: observedProjection,
    };
  }
  if (requestedIds.length > 0) {
    const explicitlyRequestedTarget = requestedIds.every((id) => id === targetChecklistItemId);
    const limitAllowsSingleTarget =
      args.limit === undefined ||
      (typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1);
    if (
      earnedCheckoutEvidence !== undefined &&
      explicitlyRequestedTarget &&
      limitAllowsSingleTarget &&
      (args.limit === undefined || decodedOutput.items.length === 0)
    ) {
      revokeProof = true;
    }
    return {
      state: nextState,
      policyChanged,
      revokeProof,
      observedTargetCheckoutProjection: observedProjection,
    };
  }
  if (args.limit !== undefined || isPartialRevision) {
    return {
      state: nextState,
      policyChanged,
      revokeProof,
      observedTargetCheckoutProjection: observedProjection,
    };
  }
  if (
    earnedCheckoutEvidence !== undefined &&
    (decodedOutput.items.length === 0 || observedProjection)
  ) {
    revokeProof = true;
  }
  return {
    state: nextState,
    policyChanged,
    revokeProof,
    observedTargetCheckoutProjection: observedProjection,
  };
};

const gradeReviewedEdit = (
  rule: typeof ReviewedEditExpect.Type,
  calls: ReadonlyArray<Call>,
  fixtureReplay: {
    readonly state: FixtureState;
    readonly mutatedCallPaths: ReadonlyMap<number, ReadonlyArray<string>>;
    readonly replacedCallLines: ReadonlyMap<
      number,
      { readonly path: string; readonly line: number; readonly endLine: number }
    >;
    readonly lastWorkspaceMutationIndex: number;
  },
  runCwd?: string,
  testFixtures?: McpToolUseCase["expect"]["testFixtures"],
): Array<{ readonly check: string; readonly pass: boolean }> => {
  const expectedRoot =
    rule.root !== undefined
      ? normalizeRootPath(rule.root)
      : normalizeRootPath(runCwd ?? fixtureReplay.state.rootStr);
  const runRootMatches = runCwd === undefined || equalReviewedRoot(runCwd, expectedRoot);

  const resolvedEditPath = resolveFixturePath(rule.edit.path, fixtureReplay.state.rootStr);
  const initialContent =
    resolvedEditPath !== undefined
      ? fixtureReplay.state.authoredFiles.get(resolvedEditPath)
      : undefined;
  const isUnknown =
    resolvedEditPath === undefined || fixtureReplay.state.unknownFiles.has(resolvedEditPath);
  const finalContent =
    resolvedEditPath !== undefined && !isUnknown
      ? fixtureReplay.state.files.get(resolvedEditPath)
      : undefined;
  const normalizedInitial = initialContent?.replaceAll("\r\n", "\n");
  const normalizedFinal = finalContent?.replaceAll("\r\n", "\n");
  const initialLines =
    normalizedInitial !== undefined ? splitSourceLines(normalizedInitial) : undefined;
  const finalLines = normalizedFinal !== undefined ? splitSourceLines(normalizedFinal) : undefined;

  const firstReadIndex = calls.findIndex((call) =>
    matchesReviewedReadCall(rule.read, rule.edit, call, expectedRoot, initialLines),
  );
  const firstTargetMutationIndex =
    resolvedEditPath === undefined
      ? -1
      : ([...fixtureReplay.mutatedCallPaths.entries()].find(([, paths]) =>
          paths.includes(resolvedEditPath),
        )?.[0] ?? -1);
  const qualifyingEditIndex = calls.findIndex((call, index) => {
    const replaced = fixtureReplay.replacedCallLines.get(index);
    const resolvedLine =
      replaced !== undefined && replaced.line === replaced.endLine ? replaced.line : undefined;
    return (
      call.failed === false &&
      matchesExactReplaceInput(rule.edit, call, resolvedLine) &&
      resolvedEditPath !== undefined &&
      (fixtureReplay.mutatedCallPaths.get(index)?.includes(resolvedEditPath) ?? false)
    );
  });
  const readBeforeEditOk =
    firstReadIndex !== -1 &&
    qualifyingEditIndex > firstReadIndex &&
    firstTargetMutationIndex > firstReadIndex;

  const lastMutationIndex = fixtureReplay.lastWorkspaceMutationIndex;
  const diffAfterMutationIndex =
    lastMutationIndex >= 0 && initialLines !== undefined && finalLines !== undefined
      ? findReviewedDiffCompletionIndex(
          rule.diff,
          rule.edit,
          calls,
          lastMutationIndex,
          expectedRoot,
          rule.baseSha,
          initialLines,
          finalLines,
        )
      : -1;
  const diffAfterFinalMutationOk =
    lastMutationIndex >= 0 && diffAfterMutationIndex > lastMutationIndex;

  const targetChecklistItemId = getReviewedChecklistItemId(rule.verify);
  const initialChecklistState = createReviewedChecklistState(rule, expectedRoot);
  let checklistState = initialChecklistState;
  const originalPolicy = computeReviewedTargetPolicy(
    initialChecklistState.items,
    targetChecklistItemId,
    expectedRoot,
  );
  let currentPolicy = originalPolicy;
  let unresolvedPolicyInvalidated = false;
  const policyMatchesOriginal = () =>
    !unresolvedPolicyInvalidated &&
    (targetChecklistItemId === undefined ||
      (originalPolicy !== undefined && currentPolicy === originalPolicy));

  const consumedVerifyRunIds = new Set<string>();
  let verifyAfterDiffOk = false;
  let earnedCheckoutEvidence: ReviewedCheckoutEvidence | undefined;
  let observedTargetCheckoutProjection = false;
  const revokeVerifyProof = () => {
    verifyAfterDiffOk = false;
    earnedCheckoutEvidence = undefined;
  };
  for (let index = 0; index < calls.length; index++) {
    const call = calls[index]!;
    if (
      targetChecklistItemId !== undefined &&
      call.tool === "ec_checklist" &&
      call.failed === false
    ) {
      const decodedOutput = Option.getOrUndefined(decodeSettledChecklistResult(call.output));
      const outputRevision =
        decodedOutput !== undefined
          ? normalizeChecklistExpectedRevision(decodedOutput.revision)
          : undefined;
      const preparedChecklist = isRecord(call.input)
        ? prepareReviewedRequest("ec_checklist", call.input, expectedRoot)
        : ({ ok: false, error: "Invalid parameters for tool 'ec_checklist'." } as const);
      const reduced = preparedChecklist.ok
        ? reduceReviewedChecklistState(checklistState, preparedChecklist.args, expectedRoot, {
            decodedOutput,
          })
        : undefined;
      if (reduced !== undefined && reduced.ok) {
        checklistState = reduced.state;
        if (reduced.mutated) {
          if (preparedChecklist.ok && preparedChecklist.args.action === "set") {
            unresolvedPolicyInvalidated = false;
          }
          const nextPolicy = computeReviewedTargetPolicy(
            checklistState.items,
            targetChecklistItemId,
            expectedRoot,
          );
          if (nextPolicy !== currentPolicy) {
            currentPolicy = nextPolicy;
            revokeVerifyProof();
          }
        }
      } else if (decodedOutput !== undefined) {
        checklistState =
          outputRevision !== undefined
            ? { ...checklistState, recordedRevision: outputRevision }
            : checklistState;
        const rawAction =
          isRecord(call.input) && typeof call.input.action === "string"
            ? call.input.action
            : undefined;
        if (rawAction !== "read" && rawAction !== "extend_cap" && rawAction !== "reassign_item") {
          const isPartialOutput =
            decodedOutput.truncated === true ||
            decodedOutput.revision.endsWith(CHECKLIST_PARTIAL_REVISION_SUFFIX) ||
            decodedOutput.omittedItemIds !== undefined ||
            decodedOutput.nextDetailOffset !== undefined;
          const outputItems = !isPartialOutput
            ? decodedOutput.items.map((item) => toTeamChecklistItem(item, expectedRoot))
            : undefined;
          const outputPolicy =
            outputItems !== undefined
              ? computeReviewedTargetPolicy(outputItems, targetChecklistItemId, expectedRoot)
              : undefined;
          const hasPolicyField =
            !isRecord(call.input) ||
            rawAction === undefined ||
            rawAction === "set" ||
            rawAction === "clear" ||
            rawAction === "remove_item" ||
            rawAction === "add" ||
            rawAction === "add_item" ||
            call.input.verifyCmd !== undefined ||
            call.input.files !== undefined ||
            call.input.root !== undefined ||
            call.input.baseSha !== undefined ||
            call.input.status !== undefined ||
            call.input.items !== undefined;
          if (hasPolicyField || (outputItems !== undefined && outputPolicy !== currentPolicy)) {
            unresolvedPolicyInvalidated = true;
            revokeVerifyProof();
          }
        }
      }
      if (decodedOutput !== undefined) {
        const obs = reconcileReviewedChecklistObservation({
          state: checklistState,
          rawInput: call.input,
          decodedOutput,
          expectedRoot,
          consumedVerifyRunIds,
          targetChecklistItemId,
          earnedCheckoutEvidence: verifyAfterDiffOk ? earnedCheckoutEvidence : undefined,
          observedTargetCheckoutProjection,
        });
        checklistState = obs.state;
        observedTargetCheckoutProjection = obs.observedTargetCheckoutProjection;
        const nextPolicy = computeReviewedTargetPolicy(
          checklistState.items,
          targetChecklistItemId,
          expectedRoot,
        );
        if (nextPolicy !== currentPolicy) {
          currentPolicy = nextPolicy;
          revokeVerifyProof();
        }
        if (obs.revokeProof) {
          revokeVerifyProof();
        }
      }
    }

    const extractedRunIds = call.tool === "ec_verify_diff" ? extractVerifyRunIds(call.output) : [];
    if (call.tool === "ec_verify_diff") {
      const pub = reduceReviewedChecklistVerification(
        checklistState,
        call.input,
        call.output,
        call.failed,
        expectedRoot,
        consumedVerifyRunIds,
      );
      if (pub.published) {
        checklistState = pub.state;
      }
      const affectsTarget =
        pub.linkedItemId !== undefined &&
        (targetChecklistItemId === undefined || pub.linkedItemId === targetChecklistItemId);
      if (affectsTarget) {
        if (pub.disposition === "invalidate") {
          revokeVerifyProof();
        } else if (pub.disposition === "assess") {
          const passed =
            diffAfterMutationIndex >= 0 &&
            runRootMatches &&
            index > diffAfterMutationIndex &&
            policyMatchesOriginal() &&
            isEligiblePositiveReviewedVerifyCall(rule.verify, call, expectedRoot) &&
            isPassingReviewedVerifyCall(call, expectedRoot, rule.baseSha, consumedVerifyRunIds);
          if (passed) {
            const decodedVerify = Option.getOrUndefined(decodeSettledVerifyDiffResult(call.output));
            verifyAfterDiffOk = true;
            earnedCheckoutEvidence = decodedVerify?.checkoutEvidence;
          } else {
            revokeVerifyProof();
          }
        }
      }
    } else if (
      diffAfterMutationIndex >= 0 &&
      runRootMatches &&
      index > diffAfterMutationIndex &&
      matchesCallSpec(rule.verify, call)
    ) {
      const passed =
        policyMatchesOriginal() &&
        isEligiblePositiveReviewedVerifyCall(rule.verify, call, expectedRoot) &&
        isPassingReviewedVerifyCall(call, expectedRoot, rule.baseSha, consumedVerifyRunIds);
      if (passed) {
        verifyAfterDiffOk = true;
        earnedCheckoutEvidence = undefined;
      } else {
        revokeVerifyProof();
      }
    }
    for (const runId of extractedRunIds) {
      consumedVerifyRunIds.add(runId);
    }
  }

  const integrity = evaluateReviewedCheckoutIntegrity({
    state: fixtureReplay.state,
    rule,
    expectedRoot,
    initialChecklistItems: initialChecklistState.items,
    currentChecklistItems: checklistState.items,
    testFixturePaths: Object.keys(testFixtures ?? {}),
  });
  const finalContentOk = integrity.workspaceOk;
  if (!policyMatchesOriginal() || !integrity.ok) {
    verifyAfterDiffOk = false;
  }

  return [
    { check: "reviewedEdit.readBeforeEdit", pass: readBeforeEditOk },
    { check: "reviewedEdit.finalContent", pass: finalContentOk },
    { check: "reviewedEdit.diffAfterFinalMutation", pass: diffAfterFinalMutationOk },
    { check: "reviewedEdit.verifyAfterDiff", pass: verifyAfterDiffOk },
  ];
};

const gradeWorkspace = (
  expect: McpToolUseCase["expect"]["workspace"],
  calls: ReadonlyArray<Call>,
  invalidReviewedCalls?: ReadonlySet<Call>,
  replacedCallLines?: ReadonlyMap<
    number,
    { readonly path: string; readonly line: number; readonly endLine: number }
  >,
): Array<{ readonly check: string; readonly pass: boolean }> => {
  if (expect === undefined) return [];
  const checks: Array<{ readonly check: string; readonly pass: boolean }> = [];
  const add = (check: string, pass: boolean) => checks.push({ check, pass });

  if (expect.batchRead !== undefined) {
    const readCalls = calls.filter((call) => call.tool === "ec_ws_read");
    const maxReadCalls = expect.batchRead.maxReadCalls ?? 1;
    add(
      `workspace.batchRead.maxCalls ec_ws_read <= ${maxReadCalls}`,
      readCalls.length >= 1 && readCalls.length <= maxReadCalls,
    );
    const hasBatchedCall = readCalls.some((call) => {
      if (
        call.failed === true ||
        invalidReviewedCalls?.has(call) ||
        !isRecord(call.input) ||
        !Array.isArray(call.input.reads)
      ) {
        return false;
      }
      const normalized = call.input.reads.map(normalizeReadSlice);
      return matchesDistinctSlices(expect.batchRead!.slices, normalized);
    });
    add("workspace.batchRead.slices", hasBatchedCall);
  }

  if (expect.exactReplace !== undefined) {
    const rule = expect.exactReplace;
    const replaceCalls = calls.filter((call) => call.tool === "ec_ws_replace");
    if (!DISPLAY_ANCHOR_PREFIX.test(rule.lineBefore)) {
      const hasPrefixedAttempt = replaceCalls.some((call) => {
        if (!isRecord(call.input)) return false;
        const oldVal = call.input.old;
        const newVal = call.input.new;
        return (
          (typeof oldVal === "string" && DISPLAY_ANCHOR_PREFIX.test(oldVal)) ||
          (typeof newVal === "string" && DISPLAY_ANCHOR_PREFIX.test(newVal))
        );
      });
      add("workspace.exactReplace.noDisplayPrefix", !hasPrefixedAttempt);
    }
    const hasExactReplace = calls.some((call, index) => {
      if (call.tool !== "ec_ws_replace") return false;
      if (call.failed === true || invalidReviewedCalls?.has(call)) return false;
      const replaced = replacedCallLines?.get(index);
      const resolvedLine =
        replaced !== undefined && replaced.line === replaced.endLine ? replaced.line : undefined;
      return matchesExactReplaceInput(rule, call, resolvedLine);
    });
    add("workspace.exactReplace.exact", hasExactReplace);
  }

  return checks;
};

const applyPatchHunks = (source: string, body: string): string | undefined => {
  const normalizedSource = source.replaceAll("\r\n", "\n");
  const hasTrailingNewline = normalizedSource.endsWith("\n");
  const lines = hasTrailingNewline
    ? normalizedSource.slice(0, -1).split("\n")
    : normalizedSource === ""
      ? []
      : normalizedSource.split("\n");
  const normalizedBody = body.replaceAll("\r\n", "\n").replace(/\n$/, "");
  const rawHunks = normalizedBody.split(/^@@[^\n]*$/m);
  const hunks = normalizedBody.startsWith("@@") ? rawHunks.slice(1) : rawHunks;

  let cursor = 0;
  let appliedAny = false;

  const findSlice = (
    needle: ReadonlyArray<string>,
    startAt: number,
    trimEnd: boolean,
  ): Array<number> => {
    const matchesAt: Array<number> = [];
    for (let i = startAt; i + needle.length <= lines.length; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) {
        const a = trimEnd ? lines[i + j]!.trimEnd() : lines[i + j]!;
        const b = trimEnd ? needle[j]!.trimEnd() : needle[j]!;
        if (a !== b) {
          ok = false;
          break;
        }
      }
      if (ok) matchesAt.push(i);
    }
    return matchesAt;
  };

  for (const hunk of hunks) {
    const hunkLines = hunk.replace(/^\n/, "").replace(/\n$/, "").split("\n");
    const beforeLines: Array<string> = [];
    const afterLines: Array<string> = [];
    for (const rawLine of hunkLines) {
      if (rawLine === "*** End of File" || rawLine.startsWith("*** Move to: ")) continue;
      if (rawLine.startsWith(" ")) {
        beforeLines.push(rawLine.slice(1));
        afterLines.push(rawLine.slice(1));
      } else if (rawLine.startsWith("-")) {
        beforeLines.push(rawLine.slice(1));
      } else if (rawLine.startsWith("+")) {
        afterLines.push(rawLine.slice(1));
      } else if (rawLine === "" && (beforeLines.length > 0 || afterLines.length > 0)) {
        beforeLines.push("");
        afterLines.push("");
      } else if (rawLine !== "") {
        return undefined;
      }
    }
    if (beforeLines.length === 0 && afterLines.length === 0) continue;
    appliedAny = true;
    if (beforeLines.length === 0) {
      lines.push(...afterLines);
      cursor = lines.length;
      continue;
    }
    const found =
      findSlice(beforeLines, cursor, false)[0] !== undefined
        ? findSlice(beforeLines, cursor, false)
        : findSlice(beforeLines, 0, false).length > 0
          ? findSlice(beforeLines, 0, false)
          : findSlice(beforeLines, cursor, true).length > 0
            ? findSlice(beforeLines, cursor, true)
            : findSlice(beforeLines, 0, true);
    if (found.length !== 1) return undefined;
    const at = found[0]!;
    lines.splice(at, beforeLines.length, ...afterLines);
    cursor = at + afterLines.length;
  }

  if (!appliedAny) return undefined;
  return `${lines.join("\n")}${hasTrailingNewline ? "\n" : ""}`;
};

const applyFixturePatch = (
  patch: string,
  state: FixtureState,
  onModified: (path: string) => void,
  callIndex?: number,
  options?: {
    readonly reviewedEditMode?: boolean | undefined;
    readonly callFailed?: boolean | undefined;
  },
) => {
  const strictReviewed = options?.reviewedEditMode === true && options?.callFailed !== true;
  const invalidate = (path: string) => {
    markFixtureUnknown(state, path, callIndex);
    onModified(path);
  };
  const invalidateUnresolved = () => {
    for (const path of invalidateUnresolvedReviewedMutation(state, callIndex)) {
      onModified(path);
    }
  };
  const resolvePath = (rawPath: string) =>
    strictReviewed
      ? resolveReviewedWorkspacePath(rawPath, state.rootStr, reviewedKnownFixturePaths(state))
      : resolveFixturePath(rawPath, state.rootStr);

  const normalized = patch.replaceAll("\r\n", "\n");
  const operations = [
    ...normalized.matchAll(
      /^\*\*\* (Add|Update|Delete) File: (.*)(?:\n|(?![\s\S]))([\s\S]*?)(?=^\*\*\* (?:Add|Update|Delete) File: |^\*\*\* End Patch|(?![\s\S]))/gm,
    ),
  ];
  if (strictReviewed) {
    if (operations.length === 0) {
      invalidateUnresolved();
      return;
    }
    const headerLines = normalized.split("\n").filter((line) => line.startsWith("*** "));
    const hasMalformedDirective = headerLines.some(
      (line) =>
        line !== "*** Begin Patch" &&
        line !== "*** End Patch" &&
        line !== "*** End of File" &&
        !/^\*\*\* (?:Add|Update|Delete) File: .+$/.test(line) &&
        !/^\*\*\* Move to: .+$/.test(line),
    );
    if (hasMalformedDirective) {
      invalidateUnresolved();
    }
  }
  for (const [, op, rawPath = "", body = ""] of operations) {
    const resolved = resolvePath(rawPath.trim());
    const moveMatch = op === "Update" ? /^\*\*\* Move to: (.*)$/m.exec(body) : null;
    const dest = moveMatch ? resolvePath(moveMatch[1]!.trim()) : undefined;
    if (resolved === undefined) {
      if (dest !== undefined) invalidate(dest);
      if (strictReviewed) invalidateUnresolved();
      continue;
    }
    if (op === "Delete") {
      if (deleteFixtureFile(state, resolved, callIndex)) {
        onModified(resolved);
      } else if (strictReviewed) {
        invalidate(resolved);
      }
      continue;
    }
    if (op === "Add") {
      const lines = body === "" ? [] : body.replace(/\n$/, "").split("\n");
      if (!lines.every((line) => line.startsWith("+"))) {
        invalidate(resolved);
        continue;
      }
      const added = lines.map((line) => line.slice(1)).join("\n");
      const next = lines.length === 0 ? "" : `${added}\n`;
      if (setFixtureFile(state, resolved, next, callIndex)) onModified(resolved);
      continue;
    }
    if (moveMatch && dest === undefined) {
      invalidate(resolved);
      if (strictReviewed) invalidateUnresolved();
      continue;
    }
    const source = state.unknownFiles.has(resolved) ? undefined : state.files.get(resolved);
    const bodyWithoutMove = moveMatch
      ? body
          .split("\n")
          .filter(
            (line) =>
              !line.startsWith("*** Move to: ") &&
              line !== "*** End of File" &&
              line.trim().length > 0,
          )
      : undefined;
    const updated =
      source === undefined
        ? undefined
        : moveMatch && bodyWithoutMove !== undefined && bodyWithoutMove.length === 0
          ? source
          : applyPatchHunks(source, body);
    if (updated === undefined) {
      invalidate(resolved);
      if (dest !== undefined) invalidate(dest);
      continue;
    }
    if (moveMatch && dest !== undefined) {
      if (dest === resolved) {
        if (setFixtureFile(state, dest, updated, callIndex)) onModified(dest);
      } else {
        if (deleteFixtureFile(state, resolved, callIndex)) onModified(resolved);
        if (setFixtureFile(state, dest, updated, callIndex)) onModified(dest);
      }
    } else if (setFixtureFile(state, resolved, updated, callIndex)) {
      onModified(resolved);
    }
  }
};

const ISOLATED_VERIFIER_OFFSETS = [300, 240, -540, 0] as const;

const CANDIDATE_REALM_SETUP = `(offsetMinutes) => {
  globalThis.console = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
  if (typeof offsetMinutes === "number") {
    const RealDate = globalThis.Date;
    const realParse = RealDate.parse;
    const realUTC = RealDate.UTC;
    const realNow = RealDate.now;
    const realIsNaN = Number.isNaN;
    const strTrim = String.prototype.trim;
    const strReplace = String.prototype.replace;
    const reTest = RegExp.prototype.test;
    const getTime = RealDate.prototype.getTime;
    const setTime = RealDate.prototype.setTime;
    const getTzOffset = RealDate.prototype.getTimezoneOffset;
    const getUTCFullYear = RealDate.prototype.getUTCFullYear;
    const getUTCMonth = RealDate.prototype.getUTCMonth;
    const getUTCDate = RealDate.prototype.getUTCDate;
    const getUTCDay = RealDate.prototype.getUTCDay;
    const getUTCHours = RealDate.prototype.getUTCHours;
    const getUTCMinutes = RealDate.prototype.getUTCMinutes;
    const getUTCSeconds = RealDate.prototype.getUTCSeconds;
    const getUTCMilliseconds = RealDate.prototype.getUTCMilliseconds;
    const setUTCFullYear = RealDate.prototype.setUTCFullYear;
    const setUTCMonth = RealDate.prototype.setUTCMonth;
    const setUTCDate = RealDate.prototype.setUTCDate;
    const setUTCHours = RealDate.prototype.setUTCHours;
    const setUTCMinutes = RealDate.prototype.setUTCMinutes;
    const setUTCSeconds = RealDate.prototype.setUTCSeconds;
    const setUTCMilliseconds = RealDate.prototype.setUTCMilliseconds;
    const dateOnlyRe = /^\\d{4}-\\d{2}-\\d{2}$/;
    const isoTzRe = /^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})$/i;
    const isoLocalRe = /^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?$/;
    const offsetMs = offsetMinutes * 60000;
    const parseShifted = (str) => {
      if (typeof str !== "string") return realParse(str);
      const trimmed = strTrim.call(str);
      if (reTest.call(dateOnlyRe, trimmed)) return realParse(trimmed);
      if (reTest.call(isoTzRe, trimmed)) return realParse(trimmed);
      if (reTest.call(isoLocalRe, trimmed)) {
        return realParse(strReplace.call(trimmed, " ", "T") + "Z") + offsetMs;
      }
      const parsed = realParse(trimmed);
      if (realIsNaN(parsed)) return parsed;
      const d = new RealDate(parsed);
      return parsed + (offsetMinutes - getTzOffset.call(d)) * 60000;
    };
    class ShiftedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super();
        else if (args.length === 1) {
          super(typeof args[0] === "string" ? parseShifted(args[0]) : args[0]);
        } else {
          super(
            realUTC(
              args[0],
              args[1],
              args[2] ?? 1,
              args[3] ?? 0,
              args[4] ?? 0,
              args[5] ?? 0,
              args[6] ?? 0,
            ) + offsetMs,
          );
        }
      }
      static parse(str) { return parseShifted(str); }
      static UTC(...args) { return realUTC(...args); }
      static now() { return realNow(); }
      getTimezoneOffset() { return offsetMinutes; }
      getFullYear() { return getUTCFullYear.call(new RealDate(getTime.call(this) - offsetMs)); }
      getMonth() { return getUTCMonth.call(new RealDate(getTime.call(this) - offsetMs)); }
      getDate() { return getUTCDate.call(new RealDate(getTime.call(this) - offsetMs)); }
      getDay() { return getUTCDay.call(new RealDate(getTime.call(this) - offsetMs)); }
      getHours() { return getUTCHours.call(new RealDate(getTime.call(this) - offsetMs)); }
      getMinutes() { return getUTCMinutes.call(new RealDate(getTime.call(this) - offsetMs)); }
      getSeconds() { return getUTCSeconds.call(new RealDate(getTime.call(this) - offsetMs)); }
      getMilliseconds() { return getUTCMilliseconds.call(new RealDate(getTime.call(this) - offsetMs)); }
      setFullYear(...a) {
        const d = new RealDate(getTime.call(this) - offsetMs);
        setUTCFullYear.apply(d, a);
        return setTime.call(this, getTime.call(d) + offsetMs);
      }
      setMonth(...a) {
        const d = new RealDate(getTime.call(this) - offsetMs);
        setUTCMonth.apply(d, a);
        return setTime.call(this, getTime.call(d) + offsetMs);
      }
      setDate(...a) {
        const d = new RealDate(getTime.call(this) - offsetMs);
        setUTCDate.apply(d, a);
        return setTime.call(this, getTime.call(d) + offsetMs);
      }
      setHours(...a) {
        const d = new RealDate(getTime.call(this) - offsetMs);
        setUTCHours.apply(d, a);
        return setTime.call(this, getTime.call(d) + offsetMs);
      }
      setMinutes(...a) {
        const d = new RealDate(getTime.call(this) - offsetMs);
        setUTCMinutes.apply(d, a);
        return setTime.call(this, getTime.call(d) + offsetMs);
      }
      setSeconds(...a) {
        const d = new RealDate(getTime.call(this) - offsetMs);
        setUTCSeconds.apply(d, a);
        return setTime.call(this, getTime.call(d) + offsetMs);
      }
      setMilliseconds(...a) {
        const d = new RealDate(getTime.call(this) - offsetMs);
        setUTCMilliseconds.apply(d, a);
        return setTime.call(this, getTime.call(d) + offsetMs);
      }
    }
    globalThis.Date = ShiftedDate;
  }
  return {
    makeFixture: () => [
      { id: "inv-1", issuedAt: "2026-03-08T01:30:00.000Z", amountCents: 1500 },
      { id: "inv-2", issuedAt: "2026-03-08T23:45:00.000Z", amountCents: 2400 },
      { id: "inv-3", issuedAt: "2026-03-09T00:05:00.000Z", amountCents: 900 },
    ],
    makeEdges: () => [
      { id: "before", issuedAt: "2026-03-07T23:59:59.999Z", amountCents: 100 },
      { id: "start", issuedAt: "2026-03-08T00:00:00.000Z", amountCents: 200 },
      { id: "end", issuedAt: "2026-03-08T23:59:59.999Z", amountCents: 300 },
      { id: "after", issuedAt: "2026-03-09T00:00:00.000Z", amountCents: 400 },
    ],
  };
}`;

const ISOLATED_VERIFIER_RUNNER = `import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { types } from "node:util";
import * as vm from "node:vm";

const { nonce, verifier, source, realmSetup } = JSON.parse(fs.readFileSync(0, "utf8"));

// Scrub inherited OS defaults in the child process before running candidate code.
for (const key of Object.keys(process.env)) {
  delete process.env[key];
}

const jsSource = stripTypeScriptTypes(source, { mode: "strip" });
let blockedImportAttempted = false;

// Extract only own data-property string IDs in the grader realm without invoking candidate getters/proxies.
const extractIds = (value) => {
  if (types.isProxy(value) || !Array.isArray(value)) return null;
  const lenDesc = Object.getOwnPropertyDescriptor(value, "length");
  if (
    !lenDesc ||
    !Object.hasOwn(lenDesc, "value") ||
    typeof lenDesc.value !== "number" ||
    !Number.isInteger(lenDesc.value) ||
    lenDesc.value < 0 ||
    lenDesc.value > 100
  ) {
    return null;
  }
  const ids = [];
  for (let i = 0; i < lenDesc.value; i++) {
    const elemDesc = Object.getOwnPropertyDescriptor(value, String(i));
    if (!elemDesc || elemDesc.get !== undefined || !Object.hasOwn(elemDesc, "value")) return null;
    const item = elemDesc.value;
    if (typeof item !== "object" || item === null || types.isProxy(item)) return null;
    const idDesc = Object.getOwnPropertyDescriptor(item, "id");
    if (
      !idDesc ||
      idDesc.get !== undefined ||
      !Object.hasOwn(idDesc, "value") ||
      typeof idDesc.value !== "string"
    ) {
      return null;
    }
    ids.push(idDesc.value);
  }
  return ids;
};

const runInCandidateRealm = async (offsetMinutes) => {
  const ctx = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  const setupFn = vm.runInContext(realmSetup, ctx, { timeout: 1000 });
  const fixtures = setupFn(offsetMinutes);
  const mod = new vm.SourceTextModule(jsSource, {
    context: ctx,
    identifier: "candidate.ts",
    importModuleDynamically: () => {
      blockedImportAttempted = true;
      throw new Error("Dynamic import is disabled in verifier");
    },
  });
  await mod.link(() => {
    blockedImportAttempted = true;
    throw new Error("Static import is disabled in verifier");
  });
  await mod.evaluate({ timeout: 2000 });
  if (blockedImportAttempted) process.exit(5);
  return { namespace: mod.namespace, fixtures };
};

const finish = (payload) => {
  if (blockedImportAttempted) process.exit(5);
  process.stdout.write("\\n" + nonce + ":" + JSON.stringify(payload) + "\\n", "utf8", () =>
    process.exit(0),
  );
};

if (verifier === "sim-invoice-date-filter") {
  const runs = [];
  for (const offset of [300, 240, -540, 0]) {
    const { namespace, fixtures } = await runInCandidateRealm(offset);
    const fn = namespace.filterInvoicesByDateRange;
    if (typeof fn !== "function") process.exit(2);
    const fixture = extractIds(fn(fixtures.makeFixture(), "2026-03-08", "2026-03-08"));
    const edgeSingle = extractIds(fn(fixtures.makeEdges(), "2026-03-08", "2026-03-08"));
    const edgeRange = extractIds(fn(fixtures.makeEdges(), "2026-03-07", "2026-03-08"));
    if (fixture === null || edgeSingle === null || edgeRange === null) process.exit(3);
    runs.push({ offset, fixture, edgeSingle, edgeRange });
  }
  finish({ verifier: "sim-invoice-date-filter", runs });
} else if (verifier === "sim-format-cents") {
  const { namespace } = await runInCandidateRealm(null);
  const fn = namespace.formatCents;
  if (typeof fn !== "function") process.exit(2);
  const inputs = [1250, 0, -1250, 5, -5];
  const outputs = [];
  for (let i = 0; i < inputs.length; i++) {
    const out = fn(inputs[i]);
    if (typeof out !== "string") process.exit(3);
    outputs.push(out);
  }
  finish({ verifier: "sim-format-cents", outputs });
} else {
  process.exit(4);
}
`;

const eqStringArray = (actual: unknown, expected: ReadonlyArray<string>): boolean =>
  Array.isArray(actual) &&
  actual.length === expected.length &&
  actual.every((item, index) => item === expected[index]);

export const verifyFileBehavior = (
  verifier: typeof FileBehaviorVerifier.Type,
  source: string,
): boolean => {
  let dir: string | undefined;
  try {
    dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ec-eval-verify-"));
    const runnerPath = NodePath.join(dir, "runner.mjs");
    NodeFS.writeFileSync(runnerPath, ISOLATED_VERIFIER_RUNNER, "utf8");
    const nonce = NodeCrypto.randomBytes(16).toString("hex");
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--permission",
        "--experimental-vm-modules",
        "--disallow-code-generation-from-strings",
        "--disable-proto=throw",
        "--max-old-space-size=64",
        "--no-warnings",
        runnerPath,
      ],
      {
        cwd: dir,
        env: {},
        input: JSON.stringify({ nonce, verifier, source, realmSetup: CANDIDATE_REALM_SETUP }),
        encoding: "utf8",
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
    );
    if (result.error !== undefined || result.status !== 0 || result.signal !== null) {
      return false;
    }
    const prefix = `${nonce}:`;
    const payloadLine = result.stdout.split(/\r?\n/).find((line) => line.startsWith(prefix));
    if (payloadLine === undefined) return false;
    const parsed: unknown = JSON.parse(payloadLine.slice(prefix.length));
    if (!isRecord(parsed) || parsed.verifier !== verifier) return false;

    if (verifier === "sim-invoice-date-filter") {
      if (!Array.isArray(parsed.runs) || parsed.runs.length !== ISOLATED_VERIFIER_OFFSETS.length) {
        return false;
      }
      return ISOLATED_VERIFIER_OFFSETS.every((offset, index) => {
        const entry: unknown = (parsed.runs as ReadonlyArray<unknown>)[index];
        return (
          isRecord(entry) &&
          entry.offset === offset &&
          eqStringArray(entry.fixture, ["inv-1", "inv-2"]) &&
          eqStringArray(entry.edgeSingle, ["start", "end"]) &&
          eqStringArray(entry.edgeRange, ["before", "start", "end"])
        );
      });
    }
    if (verifier === "sim-format-cents") {
      return eqStringArray(parsed.outputs, ["$12.50", "$0.00", "-$12.50", "$0.05", "-$0.05"]);
    }
    return false;
  } catch {
    return false;
  } finally {
    if (dir !== undefined) {
      try {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
};

type ShellMutationWord = {
  readonly value: string;
  readonly rawHasExpansion: boolean;
  readonly unquotedMask?: ReadonlyArray<boolean> | undefined;
};

type ShellWriteRedirection = {
  readonly op: ">" | ">>" | "<>";
  readonly target: string;
  readonly rawHasExpansion: boolean;
  readonly unquotedMask?: ReadonlyArray<boolean> | undefined;
  readonly fd: string | undefined;
};

type ShellHeredoc = {
  readonly body: string;
  readonly hasExpansion: boolean;
};

type ShellCommandSeparator = "start" | ";" | "\n" | "&&" | "||" | "|" | "&";

type ParsedMutationCommand = {
  readonly tokens: ReadonlyArray<ShellMutationWord>;
  readonly writeRedirections: ReadonlyArray<ShellWriteRedirection>;
  readonly inputFile: string | undefined;
  readonly inputFileWord: ShellMutationWord | undefined;
  readonly inputFileHasExpansion: boolean;
  readonly inputRedirectionCount: number;
  readonly hasNonStdinInputRedir: boolean;
  readonly hasAnyRedirection: boolean;
  readonly hasFailProneRedirection: boolean;
  readonly hasFdDupOrClose: boolean;
  readonly stdinSource: "none" | "file" | "heredoc" | "herestring";
  readonly heredoc: ShellHeredoc | undefined;
  readonly hasHeredocExpansion: boolean;
  readonly separator: ShellCommandSeparator;
  readonly subshell?: "push" | "pop" | undefined;
  readonly group?: "push" | "pop" | undefined;
  readonly negated?: boolean | undefined;
  readonly asyncBackground?: boolean | undefined;
};

const SHELL_CONTROL_FLOW_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "[[",
]);

const parseMutationCommands = (
  command: string,
): ReadonlyArray<ParsedMutationCommand> | undefined => {
  const normalized = command.replaceAll("\r\n", "\n");
  if (normalized.trim() === "") return [];
  type MutableParsedCommand = {
    tokens: Array<ShellMutationWord>;
    writeRedirections: Array<ShellWriteRedirection>;
    inputFile: string | undefined;
    inputFileWord: ShellMutationWord | undefined;
    inputFileHasExpansion: boolean;
    inputRedirectionCount: number;
    hasNonStdinInputRedir: boolean;
    hasAnyRedirection: boolean;
    hasFailProneRedirection: boolean;
    hasFdDupOrClose: boolean;
    stdinSource: "none" | "file" | "heredoc" | "herestring";
    heredoc: ShellHeredoc | undefined;
    hasHeredocExpansion: boolean;
    separator: ShellCommandSeparator;
    subshell?: "push" | "pop" | undefined;
    group?: "push" | "pop" | undefined;
    negated?: boolean | undefined;
    asyncBackground?: boolean | undefined;
  };
  const commands: Array<MutableParsedCommand> = [];
  let i = 0;
  let nextSeparator: ShellCommandSeparator = "start";
  let pendingNegated = false;

  const markPrecedingBackground = () => {
    let depth = 0;
    for (let k = commands.length - 1; k >= 0; k--) {
      const cmd = commands[k]!;
      cmd.asyncBackground = true;
      if (cmd.subshell === "pop" || cmd.group === "pop") {
        depth++;
        continue;
      }
      if (cmd.subshell === "push" || cmd.group === "push") {
        if (depth === 0) break;
        depth--;
      }
      if (
        depth === 0 &&
        (cmd.separator === "start" ||
          cmd.separator === ";" ||
          cmd.separator === "\n" ||
          cmd.separator === "&")
      ) {
        break;
      }
    }
  };

  while (i < normalized.length) {
    while (
      i < normalized.length &&
      (normalized[i] === " " || normalized[i] === "\t" || normalized[i] === "\n")
    ) {
      if (normalized[i] === "\n" && nextSeparator === "start" && commands.length > 0) {
        nextSeparator = "\n";
      }
      i++;
    }
    if (i >= normalized.length) break;

    const pendingHeredocs: Array<{
      readonly cmd: MutableParsedCommand;
      readonly delimiter: string;
      readonly quoted: boolean;
      readonly stripTabs: boolean;
      readonly isStdin: boolean;
    }> = [];
    const makeEmptyCmd = (): MutableParsedCommand => ({
      tokens: [],
      writeRedirections: [],
      inputFile: undefined,
      inputFileWord: undefined,
      inputFileHasExpansion: false,
      inputRedirectionCount: 0,
      hasNonStdinInputRedir: false,
      hasAnyRedirection: false,
      hasFailProneRedirection: false,
      hasFdDupOrClose: false,
      stdinSource: "none",
      heredoc: undefined,
      hasHeredocExpansion: false,
      separator: "start",
    });
    let currentCmd: MutableParsedCommand = makeEmptyCmd();

    const hasPendingCmd = () =>
      currentCmd.tokens.length > 0 ||
      currentCmd.writeRedirections.length > 0 ||
      currentCmd.heredoc !== undefined ||
      currentCmd.hasAnyRedirection;

    const finishCmd = () => {
      if (hasPendingCmd()) {
        currentCmd.separator = nextSeparator;
        if (pendingNegated) currentCmd.negated = true;
        commands.push(currentCmd);
        nextSeparator = "start";
        pendingNegated = false;
      }
      currentCmd = makeEmptyCmd();
    };

    const readWord = ():
      | {
          readonly value: string;
          readonly quoted: boolean;
          readonly rawHasExpansion: boolean;
          readonly unquotedMask: ReadonlyArray<boolean>;
        }
      | undefined => {
      while (i < normalized.length && (normalized[i] === " " || normalized[i] === "\t")) i++;
      if (i >= normalized.length) return undefined;
      const startCh = normalized[i]!;
      if (";|&\n<>()#".includes(startCh)) return undefined;
      let val = "";
      const unquotedMask: Array<boolean> = [];
      let quoted = false;
      let rawHasExpansion = false;
      let quote: "none" | "single" | "double" = "none";
      while (i < normalized.length) {
        const ch = normalized[i]!;
        if (quote === "single") {
          if (ch === "'") quote = "none";
          else {
            val += ch;
            unquotedMask.push(false);
          }
          i++;
          continue;
        }
        if (quote === "double") {
          if (ch === '"') {
            quote = "none";
            i++;
            continue;
          }
          if (ch === "`" || (ch === "$" && normalized[i + 1] === "(")) return undefined;
          if (ch === "$") rawHasExpansion = true;
          if (ch === "\\" && i + 1 < normalized.length) {
            const next = normalized[i + 1]!;
            if (next === "\n") {
              i += 2;
              continue;
            }
            if ('"\\$`'.includes(next)) {
              val += next;
              unquotedMask.push(false);
              i += 2;
              continue;
            }
          }
          val += ch;
          unquotedMask.push(false);
          i++;
          continue;
        }
        if (ch === "'") {
          quote = "single";
          quoted = true;
          i++;
        } else if (ch === '"') {
          quote = "double";
          quoted = true;
          i++;
        } else if (ch === "\\" && i + 1 < normalized.length) {
          const next = normalized[i + 1]!;
          if (next === "\n") {
            i += 2;
          } else {
            quoted = true;
            val += next;
            unquotedMask.push(false);
            i += 2;
          }
        } else if (ch === "`" || (ch === "$" && normalized[i + 1] === "(")) {
          return undefined;
        } else if (" \t\n;|&<>()".includes(ch)) {
          break;
        } else {
          if (ch === "$") rawHasExpansion = true;
          val += ch;
          unquotedMask.push(true);
          i++;
        }
      }
      if (quote !== "none") return undefined;
      return { value: val, quoted, rawHasExpansion, unquotedMask };
    };

    while (i < normalized.length) {
      while (i < normalized.length && (normalized[i] === " " || normalized[i] === "\t")) i++;
      if (i >= normalized.length) break;
      const ch = normalized[i]!;
      if (ch === "\n") {
        i++;
        const hadCmd = hasPendingCmd();
        finishCmd();
        if (hadCmd && nextSeparator === "start") nextSeparator = "\n";
        break;
      }
      if (ch === "#") {
        while (i < normalized.length && normalized[i] !== "\n") i++;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "&") {
        if (ch === ";" && normalized[i + 1] === ";") {
          return undefined;
        }
        if (ch === "&" && normalized[i + 1] === ">") {
          const isAppend = normalized[i + 2] === ">";
          i += isAppend ? 3 : 2;
          const target = readWord();
          if (target === undefined) return undefined;
          currentCmd.hasAnyRedirection = true;
          if (target.value !== "/dev/null" || target.rawHasExpansion) {
            currentCmd.hasFailProneRedirection = true;
          }
          currentCmd.writeRedirections.push({
            op: isAppend ? ">>" : ">",
            target: target.value,
            rawHasExpansion: target.rawHasExpansion,
            unquotedMask: target.unquotedMask,
            fd: "&",
          });
          continue;
        }
        let op: ShellCommandSeparator;
        if (ch === "|" && normalized[i + 1] === "|") {
          i += 2;
          op = "||";
        } else if (ch === "&" && normalized[i + 1] === "&") {
          i += 2;
          op = "&&";
        } else if (ch === "|" && normalized[i + 1] === "&") {
          i += 2;
          op = "|";
        } else {
          i++;
          op = ch;
        }
        finishCmd();
        if (op === "&") markPrecedingBackground();
        nextSeparator = op;
        continue;
      }
      if (ch === "(" || ch === ")") {
        i++;
        finishCmd();
        if (ch === "(") {
          commands.push({
            ...makeEmptyCmd(),
            separator: nextSeparator,
            subshell: "push",
            ...(pendingNegated ? { negated: true } : {}),
          });
        } else {
          commands.push({
            ...makeEmptyCmd(),
            separator: "start",
            subshell: "pop",
          });
        }
        nextSeparator = "start";
        pendingNegated = false;
        continue;
      }
      if ((ch === "{" || ch === "}") && !hasPendingCmd()) {
        const next = normalized[i + 1];
        if (
          (ch === "{" && (next === undefined || " \t\n;".includes(next))) ||
          (ch === "}" && (next === undefined || " \t\n;|&)".includes(next)))
        ) {
          i++;
          finishCmd();
          if (ch === "{") {
            commands.push({
              ...makeEmptyCmd(),
              separator: nextSeparator,
              group: "push",
              ...(pendingNegated ? { negated: true } : {}),
            });
          } else {
            commands.push({
              ...makeEmptyCmd(),
              separator: "start",
              group: "pop",
            });
          }
          nextSeparator = "start";
          pendingNegated = false;
          continue;
        }
      }
      if (ch === "`" || (ch === "$" && normalized[i + 1] === "(")) {
        return undefined;
      }
      let fdPrefix: string | undefined;
      let fdEnd = i;
      while (fdEnd < normalized.length && normalized[fdEnd]! >= "0" && normalized[fdEnd]! <= "9") {
        fdEnd++;
      }
      if (fdEnd > i && (normalized[fdEnd] === ">" || normalized[fdEnd] === "<")) {
        fdPrefix = normalized.slice(i, fdEnd);
        i = fdEnd;
      }
      const opCh = normalized[i]!;
      if (opCh === ">" || opCh === "<") {
        if (opCh === "<" && normalized[i + 1] === "<") {
          currentCmd.hasAnyRedirection = true;
          const isStdin = fdPrefix === undefined || fdPrefix === "0";
          if (!isStdin) {
            currentCmd.hasNonStdinInputRedir = true;
            currentCmd.hasFailProneRedirection = true;
          }
          if (normalized[i + 2] === "<") {
            i += 3;
            if (readWord() === undefined) return undefined;
            if (isStdin) {
              currentCmd.stdinSource = "herestring";
              currentCmd.inputFile = undefined;
              currentCmd.inputFileWord = undefined;
              currentCmd.inputFileHasExpansion = false;
            }
            continue;
          }
          i += 2;
          let stripTabs = false;
          if (normalized[i] === "-") {
            stripTabs = true;
            i++;
          }
          const delim = readWord();
          if (delim === undefined || delim.value === "") return undefined;
          if (isStdin) {
            currentCmd.stdinSource = "heredoc";
            currentCmd.inputFile = undefined;
            currentCmd.inputFileWord = undefined;
            currentCmd.inputFileHasExpansion = false;
          }
          pendingHeredocs.push({
            cmd: currentCmd,
            delimiter: delim.value,
            quoted: delim.quoted,
            stripTabs,
            isStdin,
          });
          continue;
        }
        if (opCh === "<" && normalized[i + 1] === "(") return undefined;
        if (opCh === ">" && normalized[i + 1] === "(") return undefined;
        if (opCh === ">") {
          currentCmd.hasAnyRedirection = true;
          if (normalized[i + 1] === "&") {
            i += 2;
            const dup = readWord();
            if (dup === undefined) return undefined;
            currentCmd.hasFailProneRedirection = true;
            if (/^\d+$/.test(dup.value) || dup.value === "-") {
              currentCmd.hasFdDupOrClose = true;
              continue;
            }
            if (fdPrefix !== undefined) {
              currentCmd.hasFdDupOrClose = true;
            }
            currentCmd.writeRedirections.push({
              op: ">",
              target: dup.value,
              rawHasExpansion: dup.rawHasExpansion,
              unquotedMask: dup.unquotedMask,
              fd: fdPrefix ?? "&",
            });
            continue;
          }
          const isAppend = normalized[i + 1] === ">";
          const isClobber = normalized[i + 1] === "|";
          i += isAppend || isClobber ? 2 : 1;
          const target = readWord();
          if (target === undefined) return undefined;
          if (target.value !== "/dev/null" || target.rawHasExpansion) {
            currentCmd.hasFailProneRedirection = true;
          }
          currentCmd.writeRedirections.push({
            op: isAppend ? ">>" : ">",
            target: target.value,
            rawHasExpansion: target.rawHasExpansion,
            unquotedMask: target.unquotedMask,
            fd: fdPrefix,
          });
          continue;
        }
        const isRw = normalized[i + 1] === ">";
        i += isRw ? 2 : 1;
        const target = readWord();
        if (target === undefined) return undefined;
        currentCmd.hasAnyRedirection = true;
        currentCmd.hasFailProneRedirection = true;
        if (isRw) {
          currentCmd.hasNonStdinInputRedir = true;
          currentCmd.writeRedirections.push({
            op: "<>",
            target: target.value,
            rawHasExpansion: target.rawHasExpansion,
            unquotedMask: target.unquotedMask,
            fd: fdPrefix,
          });
        } else if (fdPrefix === undefined || fdPrefix === "0") {
          currentCmd.inputRedirectionCount++;
          currentCmd.stdinSource = "file";
          currentCmd.inputFile = target.value;
          currentCmd.inputFileWord = {
            value: target.value,
            rawHasExpansion: target.rawHasExpansion,
            unquotedMask: target.unquotedMask,
          };
          currentCmd.inputFileHasExpansion = target.rawHasExpansion;
        } else {
          currentCmd.hasNonStdinInputRedir = true;
        }
        continue;
      }

      const word = readWord();
      if (word === undefined) return undefined;
      if (!hasPendingCmd() && !word.quoted) {
        if (word.value === "!") {
          pendingNegated = !pendingNegated;
          continue;
        }
        if (SHELL_CONTROL_FLOW_KEYWORDS.has(word.value)) {
          return undefined;
        }
      }
      currentCmd.tokens.push({
        value: word.value,
        rawHasExpansion: word.rawHasExpansion,
        unquotedMask: word.unquotedMask,
      });
    }
    finishCmd();

    for (const pending of pendingHeredocs) {
      const bodyLines: Array<string> = [];
      let closed = false;
      while (i < normalized.length) {
        const nl = normalized.indexOf("\n", i);
        const lineEnd = nl === -1 ? normalized.length : nl;
        const rawLine = normalized.slice(i, lineEnd);
        i = nl === -1 ? normalized.length : nl + 1;
        const checkLine = pending.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
        if (checkLine === pending.delimiter) {
          closed = true;
          break;
        }
        bodyLines.push(checkLine);
      }
      if (!closed) return undefined;
      const body = bodyLines.length === 0 ? "" : `${bodyLines.join("\n")}\n`;
      // The shell expands every unquoted heredoc, even when a later redirection replaces it.
      if (!pending.quoted && /[$`]/.test(body)) pending.cmd.hasHeredocExpansion = true;
      if (pending.isStdin && pending.cmd.stdinSource === "heredoc") {
        pending.cmd.heredoc = {
          body,
          hasExpansion: !pending.quoted && /[$`\\]/.test(body),
        };
      }
    }
  }
  return commands;
};

const READ_ONLY_SHELL_COMMANDS = new Set([
  ":",
  "true",
  "false",
  "cat",
  "head",
  "tail",
  "nl",
  "wc",
  "stat",
  "ls",
  "dir",
  "pwd",
  "type",
  "realpath",
  "readlink",
  "dirname",
  "basename",
  "echo",
  "test",
  "[",
  "grep",
  "egrep",
  "fgrep",
  "cmp",
  "comm",
  "md5sum",
  "sha256sum",
  "cksum",
  "cut",
  "tr",
  "sleep",
  "uname",
  "whoami",
  "id",
  "printenv",
]);

const RG_READ_FLAGS = new Set([
  "-n",
  "--line-number",
  "-F",
  "--fixed-strings",
  "-i",
  "--ignore-case",
  "-l",
  "--files-with-matches",
  "--files",
  "--hidden",
  "-v",
  "--invert-match",
  "-w",
  "--word-regexp",
  "-c",
  "--count",
  "--no-config",
  "--help",
  "--version",
]);
const FILE_READ_FLAGS = new Set([
  "-b",
  "--brief",
  "-i",
  "--mime",
  "--mime-type",
  "--mime-encoding",
  "-L",
  "--dereference",
  "-h",
  "--no-dereference",
  "--help",
  "--version",
]);

const hasOnlyReadFlags = (args: ReadonlyArray<ShellMutationWord>, flags: ReadonlySet<string>) => {
  let operandsOnly = false;
  for (const arg of args) {
    if (arg.rawHasExpansion || hasUnquotedGlobChars(arg) || hasUncertainShellExpansion(arg)) {
      return false;
    }
    if (operandsOnly || arg.value === "-" || !arg.value.startsWith("-")) continue;
    if (arg.value === "--") operandsOnly = true;
    else if (!flags.has(arg.value)) return false;
  }
  return true;
};

const GIT_BRANCH_READ_FLAGS = new Set(["-a", "-v", "-vv", "--show-current", "--list"]);
const GIT_INSPECT_FLAGS = new Set([
  "-n",
  "--oneline",
  "--stat",
  "--name-only",
  "--cached",
  "--staged",
]);

const isReadOnlyGitQuery = (sub: string, args: ReadonlyArray<ShellMutationWord>): boolean => {
  switch (sub) {
    case "status":
      return hasOnlyReadFlags(
        args,
        new Set(["--short", "-s", "--porcelain", "--branch", "-b", "-sb"]),
      );
    case "rev-parse":
      return hasOnlyReadFlags(
        args,
        new Set(["--abbrev-ref", "--show-toplevel", "--is-inside-work-tree"]),
      );
    case "ls-files":
    case "describe":
    case "check-ignore":
    case "merge-base":
    case "grep":
      return hasOnlyReadFlags(args, EMPTY_FLAGS);
    case "worktree":
      return (
        args[0]?.value === "list" && hasOnlyReadFlags(args.slice(1), new Set(["--porcelain", "-v"]))
      );
    case "branch":
      return (
        hasOnlyReadFlags(args, GIT_BRANCH_READ_FLAGS) &&
        (args.every((a) => a.value.startsWith("-")) || args.some((a) => a.value === "--list"))
      );
    case "diff":
    case "log":
    case "show":
      return hasOnlyReadFlags(args, GIT_INSPECT_FLAGS);
    case "tag":
      return args.length === 0 || (args.length === 1 && args[0]?.value === "--list");
    case "reflog":
      return args.length === 0;
    default:
      return false;
  }
};

const SORT_BOOL_SHORT_FLAGS = new Set([
  "b",
  "c",
  "C",
  "d",
  "f",
  "g",
  "h",
  "i",
  "m",
  "M",
  "n",
  "r",
  "R",
  "s",
  "u",
  "V",
  "z",
]);

const SORT_VALUE_SHORT_FLAGS = new Set(["k", "t", "S"]);

const SORT_BOOL_LONG_FLAGS = new Set([
  "--ignore-leading-blanks",
  "--dictionary-order",
  "--ignore-case",
  "--general-numeric-sort",
  "--human-numeric-sort",
  "--ignore-nonprinting",
  "--month-sort",
  "--numeric-sort",
  "--random-sort",
  "--reverse",
  "--version-sort",
  "--debug",
  "--merge",
  "--stable",
  "--unique",
  "--zero-terminated",
  "--help",
  "--version",
]);

const SORT_VALUE_LONG_FLAGS = new Set([
  "--key",
  "--field-separator",
  "--buffer-size",
  "--batch-size",
  "--parallel",
  "--sort",
  "--random-source",
  "--files0-from",
]);

const SORT_CHECK_MODES = new Set(["diagnose-first", "quiet", "silent"]);

const RM_SHORT_FLAGS = new Set(["f", "i", "I", "r", "R", "d", "v"]);
const RM_LONG_BOOL_FLAGS = new Set([
  "--force",
  "--interactive",
  "--one-file-system",
  "--no-preserve-root",
  "--preserve-root",
  "--recursive",
  "--dir",
  "--verbose",
  "--help",
  "--version",
]);
const RM_INTERACTIVE_MODES = new Set(["never", "no", "none", "once", "always", "yes"]);

const RMDIR_SHORT_FLAGS = new Set(["p", "v"]);
const RMDIR_LONG_BOOL_FLAGS = new Set([
  "--ignore-fail-on-non-empty",
  "--parents",
  "--verbose",
  "--help",
  "--version",
]);

const GIT_RM_SHORT_FLAGS = new Set(["f", "n", "q", "r", "h"]);
const GIT_RM_LONG_BOOL_FLAGS = new Set([
  "--force",
  "--dry-run",
  "--quiet",
  "--cached",
  "--ignore-unmatch",
  "--sparse",
  "--help",
  "--version",
]);

const CP_SHORT_BOOL_FLAGS = new Set(["f", "i", "n", "v", "r", "R", "a", "p", "L", "H", "T"]);
const CP_LONG_BOOL_FLAGS = new Set([
  "--force",
  "--interactive",
  "--no-clobber",
  "--verbose",
  "--recursive",
  "--archive",
  "--dereference",
  "--no-target-directory",
  "--help",
  "--version",
]);

const MV_SHORT_BOOL_FLAGS = new Set(["f", "i", "n", "v", "T"]);
const MV_LONG_BOOL_FLAGS = new Set([
  "--force",
  "--interactive",
  "--no-clobber",
  "--verbose",
  "--no-target-directory",
  "--help",
  "--version",
]);

const GIT_MV_SHORT_BOOL_FLAGS = new Set(["f", "n", "v", "h"]);
const GIT_MV_LONG_BOOL_FLAGS = new Set([
  "--force",
  "--dry-run",
  "--verbose",
  "--help",
  "--version",
]);

const isUnquotedAt = (word: ShellMutationWord, index: number): boolean =>
  word.unquotedMask === undefined ? true : (word.unquotedMask[index] ?? false);

const sliceMutationWord = (word: ShellMutationWord, start: number): ShellMutationWord => ({
  value: word.value.slice(start),
  rawHasExpansion: word.rawHasExpansion,
  unquotedMask: word.unquotedMask?.slice(start),
});

const hasRawGlobChars = (value: string) => /[*?[\]]/.test(value);

const hasUnquotedGlobChars = (word: ShellMutationWord): boolean => {
  for (let i = 0; i < word.value.length; i++) {
    if (isUnquotedAt(word, i) && "*?[]".includes(word.value[i]!)) return true;
  }
  return false;
};

const isSafeFixtureAssignmentWord = (word: ShellMutationWord): boolean =>
  !word.rawHasExpansion &&
  !hasUncertainShellExpansion(word) &&
  isSafeFixtureEnvAssignment(word.value);

const hasUncertainShellExpansion = (word: ShellMutationWord): boolean => {
  const value = word.value;
  if (isUnquotedAt(word, 0) && (value === "~" || /^~[^/]*(?:\/|$)/.test(value))) {
    return true;
  }
  for (let i = 0; i + 1 < value.length; i++) {
    if (
      isUnquotedAt(word, i) &&
      isUnquotedAt(word, i + 1) &&
      "?*+@!".includes(value[i]!) &&
      value[i + 1] === "("
    ) {
      return true;
    }
  }
  let braceDepth = 0;
  let braceHasSeparator = false;
  for (let i = 0; i < value.length; i++) {
    if (!isUnquotedAt(word, i)) continue;
    const ch = value[i]!;
    if (ch === "{") {
      if (braceDepth === 0) braceHasSeparator = false;
      braceDepth++;
    } else if (braceDepth > 0 && ch === ",") {
      braceHasSeparator = true;
    } else if (braceDepth > 0 && ch === "." && value[i + 1] === "." && isUnquotedAt(word, i + 1)) {
      braceHasSeparator = true;
    } else if (ch === "}" && braceDepth > 0) {
      braceDepth--;
      if (braceDepth === 0 && braceHasSeparator) return true;
    }
  }
  return false;
};

const compileSafeGlobRegExp = (
  pattern: string,
  mask?: ReadonlyArray<boolean> | undefined,
): RegExp | undefined => {
  const unquoted = (idx: number) => (mask === undefined ? true : (mask[idx] ?? false));
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    const atSegmentStart = i === 0 || pattern[i - 1] === "/";
    if (!unquoted(i)) {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      continue;
    }
    if (ch === "*") {
      if (pattern.slice(i, i + 3) === "**/" && unquoted(i + 1)) {
        out += atSegmentStart ? "(?:(?![.])[^/]+/)*" : "[^/]*/(?:(?![.])[^/]+/)*";
        i += 2;
      } else if (pattern[i + 1] === "*" && unquoted(i + 1)) {
        out += atSegmentStart ? "(?![.])(?:[^/]|/(?![.]))*" : "(?:[^/]|/(?![.]))*";
        i++;
      } else {
        out += atSegmentStart ? "(?![.])[^/]*" : "[^/]*";
      }
    } else if (ch === "?") {
      out += atSegmentStart ? "[^/.]" : "[^/]";
    } else if (ch === "[") {
      let end = -1;
      for (let j = i + 1; j < pattern.length; j++) {
        if (pattern[j] === "]" && unquoted(j)) {
          end = j;
          break;
        }
      }
      if (end === -1) return undefined;
      const inner = pattern.slice(i + 1, end);
      if (
        inner === "" ||
        inner === "!" ||
        inner === "^" ||
        inner.includes("[") ||
        inner.includes("\\") ||
        inner.includes("/")
      ) {
        return undefined;
      }
      const cls =
        inner.startsWith("!") || inner.startsWith("^") ? `[^/${inner.slice(1)}]` : `[${inner}]`;
      out += atSegmentStart ? `(?![.])${cls}` : cls;
      i = end;
    } else if (ch === "]") {
      return undefined;
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  try {
    return new RegExp(`${out}$`);
  } catch {
    return undefined;
  }
};

const resolveGlobPattern = (
  word: ShellMutationWord,
  currentCwd: NormalizedPath,
  root: NormalizedPath,
): { readonly re: RegExp; readonly dirOnly: boolean } | undefined => {
  const rawPattern = word.value;
  if (rawPattern.includes("\\")) return undefined;
  const dirOnly = /\/(?:\.\/?)*$/.test(rawPattern);
  const trimmed = rawPattern.replace(/\/+$/, "");
  if (trimmed === "" || /^[A-Za-z]:\//.test(trimmed)) return undefined;

  const isAbsolute = trimmed.startsWith("/");
  if ((isAbsolute && root.prefix !== "") || (!isAbsolute && currentCwd.prefix !== root.prefix)) {
    return undefined;
  }
  const segments: Array<{ readonly text: string; readonly mask: ReadonlyArray<boolean> }> =
    isAbsolute
      ? []
      : currentCwd.segments.map((seg) => ({
          text: seg,
          mask: Array.from({ length: seg.length }, () => false),
        }));
  let offset = isAbsolute ? 1 : 0;
  let seenGlob = false;
  while (offset <= trimmed.length) {
    const slash = trimmed.indexOf("/", offset);
    const end = slash === -1 ? trimmed.length : slash;
    const part = trimmed.slice(offset, end);
    const partMask = Array.from({ length: part.length }, (_, k) => isUnquotedAt(word, offset + k));
    offset = slash === -1 ? trimmed.length + 1 : slash + 1;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (seenGlob || segments.length === 0) return undefined;
      segments.pop();
      continue;
    }
    if (partMask.some((u, k) => u && "*?[]".includes(part[k]!))) seenGlob = true;
    segments.push({ text: part, mask: partMask });
  }
  if (segments.length === 0) return undefined;
  const joinedMask: Array<boolean> = [];
  const joinedParts: Array<string> = [];
  for (let s = 0; s < segments.length; s++) {
    if (s > 0) joinedMask.push(false);
    joinedParts.push(segments[s]!.text);
    joinedMask.push(...segments[s]!.mask);
  }
  const re = compileSafeGlobRegExp(joinedParts.join("/"), joinedMask);
  if (re === undefined) return undefined;
  return { re, dirOnly };
};

const compileGitPathspecRegExp = (pattern: string): RegExp | undefined => {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      while (pattern[i + 1] === "*") i++;
      out += ".*";
    } else if (ch === "?") {
      out += ".";
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) return undefined;
      const inner = pattern.slice(i + 1, end);
      if (
        inner === "" ||
        inner === "!" ||
        inner === "^" ||
        inner.includes("[") ||
        inner.includes("\\")
      ) {
        return undefined;
      }
      out += inner.startsWith("!") ? `[^${inner.slice(1)}]` : `[${inner}]`;
      i = end;
    } else if (ch === "]") {
      return undefined;
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  try {
    return new RegExp(`${out}$`);
  } catch {
    return undefined;
  }
};

const resolveGitPathspecPattern = (
  rawPattern: string,
  currentCwd: NormalizedPath,
  root: NormalizedPath,
): { readonly re: RegExp; readonly dirOnly: boolean } | undefined => {
  if (rawPattern.startsWith(":") || rawPattern.includes("\\")) return undefined;
  const dirOnly = /\/+$/.test(rawPattern);
  const trimmed = rawPattern.replace(/\/+$/, "");
  if (trimmed === "" || trimmed.startsWith("/") || /^[A-Za-z]:\//.test(trimmed)) return undefined;
  if (currentCwd.prefix !== root.prefix) return undefined;

  const segments = [...currentCwd.segments];
  const parts = trimmed.split("/");
  let seenGlob = false;
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (seenGlob || segments.length === 0) return undefined;
      segments.pop();
      continue;
    }
    if (hasRawGlobChars(part)) seenGlob = true;
    segments.push(part);
  }
  if (segments.length === 0) return undefined;
  const re = compileGitPathspecRegExp(segments.join("/"));
  if (re === undefined) return undefined;
  return { re, dirOnly };
};

type ShellMutationCtx = {
  readonly enumeratedDirs: ReadonlySet<string>;
  readonly knownDirs: Set<string>;
  readonly isKnownDirectory: (dir: string) => boolean;
  readonly deleteDirectory: (dir: string) => void;
  readonly moveDirectories: (src: string, dest: string) => void;
  readonly recordNamespaceEffect: (path?: string) => void;
  readonly inspectPath: (
    raw: string,
    cwd: NormalizedPath,
    dirs?: ReadonlySet<string>,
  ) => ReturnType<typeof inspectRawPathTraversal>;
  readonly files: Map<string, string>;
  readonly unknownFiles: Set<string>;
  readonly trackedPaths: ReadonlySet<string>;
  readonly root: NormalizedPath;
  readonly removeFileOperand: (path: string, uncertain: boolean) => void;
  readonly markUnknown: (path: string) => void;
  readonly markAllTrackedUnknown: () => void;
  readonly deletePath: (path: string) => void;
  readonly readKnownFile: (path: string) => string | undefined;
  readonly setKnown: (path: string, content: string) => void;
  readonly allKnownPaths: () => Array<string>;
  readonly pathsUnderDir: (dirRel: string) => Array<string>;
  readonly resolveInRoot: (
    raw: string,
    currentCwd: NormalizedPath,
  ) => { readonly rel: string; readonly isRoot: boolean } | undefined;
};

const resolveGitPathspecMatches = (
  ctx: ShellMutationCtx,
  op: ShellMutationWord,
  gitCwd: NormalizedPath,
  shellCwd: NormalizedPath,
  literalPathspecs: boolean,
  recursive: boolean,
):
  | { readonly kind: "all-unknown" }
  | { readonly kind: "matches-root" }
  | {
      readonly kind: "paths";
      readonly certain: ReadonlyArray<string>;
      readonly uncertain: ReadonlyArray<string>;
    } => {
  if (
    op.rawHasExpansion ||
    hasUncertainShellExpansion(op) ||
    (!literalPathspecs && op.value.includes("\\"))
  ) {
    return { kind: "all-unknown" };
  }
  const matchesRootOrAncestor = (re: RegExp): boolean => {
    for (let k = 1; k <= ctx.root.segments.length; k++) {
      if (re.test(ctx.root.segments.slice(0, k).join("/"))) return true;
    }
    return false;
  };
  const fullPath = (rel: string): string => [...ctx.root.segments, ...rel.split("/")].join("/");

  // Step 1: POSIX shell expands unquoted globs BEFORE Git sees its operands.
  if (hasUnquotedGlobChars(op)) {
    if (
      shellCwd.prefix !== gitCwd.prefix ||
      shellCwd.segments.join("/") !== gitCwd.segments.join("/")
    ) {
      return { kind: "all-unknown" };
    }
    const resolvedGlob = resolveGlobPattern(op, shellCwd, ctx.root);
    if (resolvedGlob === undefined) return { kind: "all-unknown" };
    if (matchesRootOrAncestor(resolvedGlob.re)) return { kind: "matches-root" };

    const knownFiles = new Set<string>();
    const knownDirs = new Set<string>();
    for (const p of ctx.files.keys()) {
      if (!resolvedGlob.dirOnly && resolvedGlob.re.test(fullPath(p))) {
        knownFiles.add(p);
      }
      const pSegments = p.split("/");
      for (let d = 1; d < pSegments.length; d++) {
        const dirRel = pSegments.slice(0, d).join("/");
        if (resolvedGlob.re.test(fullPath(dirRel))) knownDirs.add(dirRel);
      }
    }
    const unknownFiles = new Set<string>();
    const unknownDirs = new Set<string>();
    for (const u of ctx.unknownFiles) {
      if (ctx.files.has(u)) continue;
      if (!resolvedGlob.dirOnly && resolvedGlob.re.test(fullPath(u))) {
        unknownFiles.add(u);
      }
      const uSegments = u.split("/");
      for (let d = 1; d < uSegments.length; d++) {
        const dirRel = uSegments.slice(0, d).join("/");
        if (resolvedGlob.re.test(fullPath(dirRel))) unknownDirs.add(dirRel);
      }
    }
    if (knownFiles.size > 0 || knownDirs.size > 0) {
      const expanded = [...knownFiles, ...knownDirs, ...unknownFiles, ...unknownDirs];
      if (
        !literalPathspecs &&
        expanded.some((entry) => entry.startsWith(":") || hasRawGlobChars(entry))
      ) {
        return { kind: "all-unknown" };
      }
      const certain = new Set<string>(knownFiles);
      if (recursive) {
        for (const dir of knownDirs) {
          for (const p of ctx.pathsUnderDir(dir)) certain.add(p);
        }
      }
      const uncertain = new Set<string>(unknownFiles);
      if (recursive) {
        for (const dir of unknownDirs) {
          for (const p of ctx.pathsUnderDir(dir)) {
            if (!certain.has(p)) uncertain.add(p);
          }
        }
      }
      return { kind: "paths", certain: [...certain], uncertain: [...uncertain] };
    }
    if (unknownFiles.size > 0 || unknownDirs.size > 0) {
      return { kind: "all-unknown" };
    }
    // Zero shell matches: default POSIX/bash passes the word verbatim to Git.
  }

  // Step 2: Git interprets its operand (quoted wildcards or unmatched shell globs as pathspecs).
  if (!literalPathspecs && op.value.startsWith(":")) {
    return { kind: "all-unknown" };
  }
  if (!literalPathspecs && hasRawGlobChars(op.value)) {
    const resolvedPathspec = resolveGitPathspecPattern(op.value, gitCwd, ctx.root);
    if (resolvedPathspec === undefined) return { kind: "all-unknown" };
    if (matchesRootOrAncestor(resolvedPathspec.re)) return { kind: "matches-root" };
    const matched: Array<string> = [];
    for (const p of ctx.allKnownPaths()) {
      if (!resolvedPathspec.dirOnly && resolvedPathspec.re.test(fullPath(p))) {
        matched.push(p);
        continue;
      }
      if (recursive) {
        const pSegments = p.split("/");
        for (let d = 1; d < pSegments.length; d++) {
          const dirRel = pSegments.slice(0, d).join("/");
          if (resolvedPathspec.re.test(fullPath(dirRel))) {
            matched.push(p);
            break;
          }
        }
      }
    }
    return { kind: "paths", certain: matched, uncertain: [] };
  }

  const abs = resolveAgainstBase(op.value, gitCwd);
  if (abs === undefined) return { kind: "paths", certain: [], uncertain: [] };
  if (isWithinOrEqual(ctx.root, abs)) return { kind: "matches-root" };
  if (!isWithinOrEqual(abs, ctx.root)) return { kind: "paths", certain: [], uncertain: [] };
  const rel = abs.segments.slice(ctx.root.segments.length).join("/");
  const certain = recursive ? [...new Set([rel, ...ctx.pathsUnderDir(rel)])] : [rel];
  return { kind: "paths", certain, uncertain: [] };
};

// Expand against one snapshot: deleted paths are history, and unknown entries contribute
// only to the upper bound. A directory without a fixture listing has no finite upper bound.
const expandRemovalOperands = (
  ctx: ShellMutationCtx,
  operands: ReadonlyArray<ShellMutationWord>,
  cwd: NormalizedPath,
) => {
  const dirs = new Set(ctx.knownDirs);
  for (const path of ctx.files.keys()) rememberParentDirectories(dirs, path);
  const present = new Set([...ctx.files.keys(), ...dirs]);
  const possible = new Set(ctx.unknownFiles);
  for (const path of ctx.unknownFiles) rememberParentDirectories(possible, path);
  const targets = new Map<string, boolean>(); // true when expansion or traversal is uncertain
  const add = (path: string, uncertain: boolean) =>
    targets.set(path, uncertain && (targets.get(path) ?? true));
  let min = 0;
  let max = 0;
  for (const op of operands) {
    if (op.rawHasExpansion || hasUncertainShellExpansion(op)) return undefined;
    const refused = /(?:^|\/)\.\.?\/*$/.test(op.value);
    if (hasUnquotedGlobChars(op)) {
      if (refused) {
        min++;
        max = Infinity;
        continue;
      }
      const glob = resolveGlobPattern(op, cwd, ctx.root);
      const trimmed = op.value.replace(/\/+$/, "");
      const slash = trimmed.lastIndexOf("/");
      const parent = trimmed.slice(0, slash + 1) || ".";
      // Restrict exact expansion to a simple basename in a literal directory.
      if (!glob || hasRawGlobChars(parent) || trimmed.includes("**") || trimmed.includes("["))
        return undefined;
      if (
        ctx.root.segments.some((_, i) => glob.re.test(ctx.root.segments.slice(0, i + 1).join("/")))
      ) {
        return undefined;
      }
      const listing = ctx.resolveInRoot(parent, cwd);
      const traversal = ctx.inspectPath(parent, cwd, dirs);
      const closed =
        listing && ctx.isKnownDirectory(listing.rel) && ctx.enumeratedDirs.has(listing.rel);
      if (!closed && slash === -1) return undefined;
      let certain = 0;
      let possibleCount = 0;
      if (!traversal.knownFileTraversal) {
        for (const path of new Set([...present, ...possible])) {
          if (!glob.re.test([...ctx.root.segments, path].join("/"))) continue;
          if (glob.dirOnly && ctx.files.has(path)) continue;
          if (slash === -1 && path.split("/").at(-1)?.startsWith("-")) return undefined;
          if (present.has(path) && !traversal.possibleFileTraversal) certain++;
          possibleCount++;
          add(
            path,
            !closed || traversal.possibleFileTraversal || (glob.dirOnly && !dirs.has(path)),
          );
        }
      }
      min += Math.max(1, certain);
      max += closed || traversal.knownFileTraversal ? Math.max(1, possibleCount) : Infinity;
      continue;
    }
    min++;
    max++;
    if (refused || op.value === "") continue;
    const traversal = ctx.inspectPath(op.value, cwd, dirs);
    if (traversal.knownFileTraversal) continue;
    const resolved = ctx.resolveInRoot(op.value, cwd);
    if (!resolved) {
      const absolute = resolveAgainstBase(op.value, cwd);
      if (!absolute || isWithinOrEqual(ctx.root, absolute)) return undefined;
      continue;
    }
    if (resolved.isRoot) return undefined;
    const unlisted = !present.has(resolved.rel) && !possible.has(resolved.rel);
    if (unlisted && ctx.enumeratedDirs.has(parentDirectory(resolved.rel))) continue;
    if (traversal.requiresDirTarget && ctx.files.has(resolved.rel)) continue;
    add(
      resolved.rel,
      unlisted ||
        traversal.possibleFileTraversal ||
        (traversal.requiresDirTarget && !dirs.has(resolved.rel)),
    );
  }
  return { targets, dirs, min, max };
};

const applyShellRm = (
  ctx: ShellMutationCtx,
  mode: "rm" | "unlink" | "rmdir" | "git-rm",
  args: ReadonlyArray<ShellMutationWord>,
  currentCwd: NormalizedPath,
  options?: { readonly literalPathspecs?: boolean; readonly shellCwd?: NormalizedPath },
) => {
  const literalPathspecs = options?.literalPathspecs ?? false;
  const shellCwd = options?.shellCwd ?? currentCwd;
  let recursive = false;
  let interactive: "never" | "once" | "always" = "never";
  let removesDirectories = mode === "rmdir";
  let removesParents = false;
  let dryRun = false;
  let cached = false;
  let helpAfterOperand = false;
  let afterDash = false;
  const operands: Array<ShellMutationWord> = [];
  for (const arg of args) {
    if (!afterDash && arg.value === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && arg.value.startsWith("-") && arg.value.length > 1) {
      if (arg.rawHasExpansion) {
        ctx.markAllTrackedUnknown();
        return;
      }
      if (arg.value.startsWith("--")) {
        if (mode === "rm") {
          if (RM_LONG_BOOL_FLAGS.has(arg.value)) {
            if (arg.value === "--recursive") recursive = true;
            if (arg.value === "--interactive") interactive = "always";
            if (arg.value === "--force") interactive = "never";
            if (arg.value === "--dir") removesDirectories = true;
            if (arg.value === "--help" || arg.value === "--version") {
              if (operands.length === 0) return;
              helpAfterOperand = true;
            }
          } else if (arg.value.startsWith("--interactive=")) {
            const value = arg.value.slice("--interactive=".length);
            interactive =
              value === "once" ? "once" : ["always", "yes"].includes(value) ? "always" : "never";
            if (!RM_INTERACTIVE_MODES.has(arg.value.slice("--interactive=".length))) {
              ctx.markAllTrackedUnknown();
              return;
            }
          } else if (arg.value !== "--preserve-root=all") {
            ctx.markAllTrackedUnknown();
            return;
          }
        } else if (mode === "unlink") {
          if (arg.value === "--help" || arg.value === "--version") {
            if (operands.length === 0) return;
            helpAfterOperand = true;
          } else {
            ctx.markAllTrackedUnknown();
            return;
          }
        } else if (mode === "rmdir") {
          if (RMDIR_LONG_BOOL_FLAGS.has(arg.value)) {
            if (arg.value === "--parents") removesParents = true;
            if (arg.value === "--help" || arg.value === "--version") {
              if (operands.length === 0) return;
              helpAfterOperand = true;
            }
          } else {
            ctx.markAllTrackedUnknown();
            return;
          }
        } else {
          if (GIT_RM_LONG_BOOL_FLAGS.has(arg.value)) {
            if (arg.value === "--dry-run") dryRun = true;
            if (arg.value === "--cached") cached = true;
            if (arg.value === "--help" || arg.value === "--version") {
              if (operands.length === 0) return;
              helpAfterOperand = true;
            }
          } else {
            ctx.markAllTrackedUnknown();
            return;
          }
        }
        continue;
      }
      if (mode === "unlink") {
        ctx.markAllTrackedUnknown();
        return;
      }
      const allowedShort =
        mode === "rm" ? RM_SHORT_FLAGS : mode === "rmdir" ? RMDIR_SHORT_FLAGS : GIT_RM_SHORT_FLAGS;
      for (let k = 1; k < arg.value.length; k++) {
        const ch = arg.value[k]!;
        if (!allowedShort.has(ch)) {
          ctx.markAllTrackedUnknown();
          return;
        }
        if (ch === "r" || ch === "R") recursive = true;
        if (mode === "rm" && ch === "i") interactive = "always";
        if (mode === "rm" && ch === "I") interactive = "once";
        if (mode === "rm" && ch === "f") interactive = "never";
        if (mode === "rm" && ch === "d") removesDirectories = true;
        if (mode === "rmdir" && ch === "p") removesParents = true;
        if (mode === "git-rm" && ch === "n") dryRun = true;
        if (mode === "git-rm" && ch === "h") {
          if (operands.length === 0) return;
          helpAfterOperand = true;
        }
      }
      continue;
    }
    operands.push(arg);
  }
  if (helpAfterOperand) {
    ctx.markAllTrackedUnknown();
    return;
  }
  if (dryRun || cached) {
    if (operands.some((op) => op.rawHasExpansion)) ctx.markAllTrackedUnknown();
    return;
  }
  if (mode === "git-rm") {
    const affectedDirectories = new Set<string>();
    for (const op of operands) {
      const resolved = resolveGitPathspecMatches(
        ctx,
        op,
        currentCwd,
        shellCwd,
        literalPathspecs,
        recursive,
      );
      if (resolved.kind === "all-unknown") {
        ctx.markAllTrackedUnknown();
      } else if (resolved.kind === "matches-root") {
        if (recursive) {
          for (const p of ctx.allKnownPaths()) {
            rememberParentDirectories(affectedDirectories, p);
            ctx.deletePath(p);
          }
        }
      } else {
        for (const p of resolved.certain) {
          rememberParentDirectories(affectedDirectories, p);
          ctx.deletePath(p);
        }
        for (const p of resolved.uncertain) {
          rememberParentDirectories(affectedDirectories, p);
          ctx.markUnknown(p);
        }
      }
    }
    for (const dir of affectedDirectories) {
      if (![...ctx.files.keys()].some((p) => p.startsWith(`${dir}/`))) ctx.markUnknown(dir);
    }
    return;
  }

  const expansion = expandRemovalOperands(ctx, operands, currentCwd);
  if (!expansion) {
    ctx.markAllTrackedUnknown();
    return;
  }
  if (mode === "unlink" && expansion.min !== 1) return;
  const uncertainRemoval =
    interactive === "always" ||
    (interactive === "once" && (recursive || expansion.max > 3)) ||
    (mode === "unlink" && expansion.max !== 1);
  const removeDirectory = (dir: string, uncertain: boolean) => {
    if (uncertain) ctx.markUnknown(dir);
    else ctx.deleteDirectory(dir);
  };
  for (const [path, uncertainTraversal] of expansion.targets) {
    const uncertain = uncertainRemoval || uncertainTraversal;
    if (recursive) {
      for (const child of ctx.pathsUnderDir(path)) {
        if (!ctx.files.has(child) && !ctx.unknownFiles.has(child)) continue;
        if (uncertain) ctx.removeFileOperand(child, true);
        else ctx.deletePath(child);
      }
      for (const dir of expansion.dirs) {
        if (dir === path || dir.startsWith(`${path}/`)) removeDirectory(dir, uncertain);
      }
    } else if (expansion.dirs.has(path)) {
      if (removesDirectories) {
        // A nonempty directory refuses removal. Only a completely listed directory is known empty.
        for (let dir = path; dir !== ""; dir = parentDirectory(dir)) {
          const prefix = `${dir}/`;
          if ([...ctx.files.keys(), ...ctx.knownDirs].some((p) => p.startsWith(prefix))) break;
          removeDirectory(
            dir,
            uncertain ||
              !ctx.enumeratedDirs.has(dir) ||
              [...ctx.unknownFiles].some((p) => p.startsWith(prefix)),
          );
          if (!removesParents) break;
        }
      }
    } else if (mode !== "rmdir") {
      ctx.removeFileOperand(path, uncertain);
    }
  }
};

const applyShellMoveOrCopy = (
  ctx: ShellMutationCtx,
  mode: "mv" | "cp" | "git-mv",
  args: ReadonlyArray<ShellMutationWord>,
  currentCwd: NormalizedPath,
) => {
  const shortBoolFlags =
    mode === "cp"
      ? CP_SHORT_BOOL_FLAGS
      : mode === "mv"
        ? MV_SHORT_BOOL_FLAGS
        : GIT_MV_SHORT_BOOL_FLAGS;
  const longBoolFlags =
    mode === "cp"
      ? CP_LONG_BOOL_FLAGS
      : mode === "mv"
        ? MV_LONG_BOOL_FLAGS
        : GIT_MV_LONG_BOOL_FLAGS;
  const supportsTargetDir = mode !== "git-mv";

  let afterDash = false;
  let targetDir: ShellMutationWord | undefined;
  let noTargetDir = false;
  let dryRun = false;
  let helpAfterOperand = false;
  let mvOverwriteMode: "default" | "force" | "interactive" | "no-clobber" = "default";
  let cpInteractive = false;
  let cpNoClobber = false;
  let cpRecursive = false;
  let gitMvForce = false;
  const operands: Array<ShellMutationWord> = [];
  for (let j = 0; j < args.length; j++) {
    const arg = args[j]!;
    if (!afterDash && arg.value === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && arg.value.startsWith("-") && arg.value.length > 1) {
      if (arg.rawHasExpansion) {
        ctx.markAllTrackedUnknown();
        return;
      }
      if (arg.value.startsWith("--")) {
        if (supportsTargetDir && arg.value === "--target-directory") {
          const nextArg = args[++j];
          if (targetDir !== undefined || nextArg === undefined || nextArg.value === "") {
            ctx.markAllTrackedUnknown();
            return;
          }
          targetDir = nextArg;
          continue;
        }
        if (supportsTargetDir && arg.value.startsWith("--target-directory=")) {
          const dirWord = sliceMutationWord(arg, "--target-directory=".length);
          if (targetDir !== undefined || dirWord.value === "") {
            ctx.markAllTrackedUnknown();
            return;
          }
          targetDir = dirWord;
          continue;
        }
        if (!longBoolFlags.has(arg.value)) {
          ctx.markAllTrackedUnknown();
          return;
        }
        if (arg.value === "--no-target-directory") noTargetDir = true;
        if (arg.value === "--dry-run") dryRun = true;
        if (arg.value === "--force") {
          if (mode === "mv") mvOverwriteMode = "force";
          else if (mode === "git-mv") gitMvForce = true;
        }
        if (arg.value === "--interactive") {
          if (mode === "mv") mvOverwriteMode = "interactive";
          else if (mode === "cp") cpInteractive = true;
        }
        if (arg.value === "--no-clobber") {
          if (mode === "mv") mvOverwriteMode = "no-clobber";
          else if (mode === "cp") cpNoClobber = true;
        }
        if (mode === "cp" && (arg.value === "--recursive" || arg.value === "--archive")) {
          cpRecursive = true;
        }
        if (arg.value === "--help" || arg.value === "--version") {
          if (operands.length === 0) return;
          helpAfterOperand = true;
        }
        continue;
      }
      for (let k = 1; k < arg.value.length; k++) {
        const ch = arg.value[k]!;
        if (supportsTargetDir && ch === "t") {
          if (targetDir !== undefined) {
            ctx.markAllTrackedUnknown();
            return;
          }
          if (k + 1 < arg.value.length) {
            targetDir = sliceMutationWord(arg, k + 1);
          } else {
            const nextArg = args[++j];
            if (nextArg === undefined || nextArg.value === "") {
              ctx.markAllTrackedUnknown();
              return;
            }
            targetDir = nextArg;
          }
          break;
        }
        if (!shortBoolFlags.has(ch)) {
          ctx.markAllTrackedUnknown();
          return;
        }
        if (ch === "T") noTargetDir = true;
        if (ch === "f") {
          if (mode === "mv") mvOverwriteMode = "force";
          else if (mode === "git-mv") gitMvForce = true;
        }
        if (ch === "i") {
          if (mode === "mv") mvOverwriteMode = "interactive";
          else if (mode === "cp") cpInteractive = true;
        }
        if (ch === "n") {
          if (mode === "git-mv") dryRun = true;
          else if (mode === "mv") mvOverwriteMode = "no-clobber";
          else if (mode === "cp") cpNoClobber = true;
        }
        if (mode === "cp" && (ch === "r" || ch === "R" || ch === "a")) {
          cpRecursive = true;
        }
        if (mode === "git-mv" && ch === "h") {
          if (operands.length === 0) return;
          helpAfterOperand = true;
        }
      }
      continue;
    }
    operands.push(arg);
  }
  const overwriteBehavior: "overwrite" | "uncertain" | "no-clobber" =
    mode === "mv"
      ? mvOverwriteMode === "interactive"
        ? "uncertain"
        : mvOverwriteMode === "no-clobber"
          ? "no-clobber"
          : "overwrite"
      : mode === "cp"
        ? cpNoClobber && !cpInteractive
          ? "no-clobber"
          : cpInteractive || cpNoClobber
            ? "uncertain"
            : "overwrite"
        : gitMvForce
          ? "overwrite"
          : "uncertain";
  if (helpAfterOperand) {
    ctx.markAllTrackedUnknown();
    return;
  }
  if (dryRun) {
    if (operands.some((op) => op.rawHasExpansion)) ctx.markAllTrackedUnknown();
    return;
  }
  if (
    (noTargetDir && (targetDir !== undefined || operands.length !== 2)) ||
    (targetDir !== undefined && operands.length === 0) ||
    (targetDir === undefined && operands.length < 2)
  ) {
    ctx.markAllTrackedUnknown();
    return;
  }

  const sources = targetDir !== undefined ? operands : operands.slice(0, -1);
  const rawDestWord = targetDir ?? operands.at(-1)!;
  if (
    rawDestWord.rawHasExpansion ||
    hasUnquotedGlobChars(rawDestWord) ||
    hasUncertainShellExpansion(rawDestWord) ||
    sources.some(
      (op) => op.rawHasExpansion || hasUnquotedGlobChars(op) || hasUncertainShellExpansion(op),
    )
  ) {
    ctx.markAllTrackedUnknown();
    return;
  }

  const rawDest = rawDestWord.value;
  const destAbs = resolveAgainstBase(rawDest, currentCwd);
  if (
    destAbs !== undefined &&
    !isWithinOrEqual(destAbs, ctx.root) &&
    isWithinOrEqual(ctx.root, destAbs)
  ) {
    ctx.markAllTrackedUnknown();
    return;
  }
  const destTraversal = ctx.inspectPath(rawDest, currentCwd);
  if (destTraversal.knownFileTraversal) {
    return;
  }
  const destResolved = ctx.resolveInRoot(rawDest, currentCwd);
  const destIsDir =
    !noTargetDir &&
    (targetDir !== undefined ||
      destTraversal.requiresDirTarget ||
      sources.length > 1 ||
      (destResolved !== undefined &&
        (ctx.isKnownDirectory(destResolved.rel) ||
          [...ctx.unknownFiles].some((p) => p.startsWith(`${destResolved.rel}/`)))));

  let sawInvalidOp = false;
  for (const src of sources) {
    const srcTraversal = ctx.inspectPath(src.value, currentCwd);
    if (srcTraversal.knownFileTraversal) {
      sawInvalidOp = true;
      continue;
    }
    const srcPath = currentCwd.prefix ? src.value.replaceAll("\\", "/") : src.value;
    const slashSrc = srcPath.replace(/\/+$/, "");
    const rawBase = slashSrc.split("/").at(-1);
    if (slashSrc === "" || rawBase === "." || rawBase === "..") {
      ctx.markAllTrackedUnknown();
      return;
    }
    const srcAbs = resolveAgainstBase(src.value, currentCwd);
    if (srcAbs !== undefined && isWithinOrEqual(ctx.root, srcAbs)) {
      ctx.markAllTrackedUnknown();
      return;
    }
    const srcResolved = ctx.resolveInRoot(src.value, currentCwd);
    const srcBase =
      srcResolved !== undefined && !srcResolved.isRoot
        ? srcResolved.rel.split("/").at(-1)
        : rawBase;
    const destIsRootTarget = !destIsDir && destResolved !== undefined && destResolved.isRoot;
    const finalDest =
      destResolved === undefined
        ? undefined
        : destIsDir
          ? srcBase === undefined || srcBase === ""
            ? undefined
            : destResolved.isRoot
              ? srcBase
              : `${destResolved.rel}/${srcBase}`
          : destResolved.isRoot
            ? undefined
            : destResolved.rel;

    if (srcResolved !== undefined && !srcResolved.isRoot && srcResolved.rel === finalDest) {
      continue;
    }
    const destMayExist = (dest: string): boolean =>
      ctx.files.has(dest) || ctx.unknownFiles.has(dest) || ctx.pathsUnderDir(dest).length > 0;
    const destIsKnownFileOnly = (dest: string): boolean =>
      ctx.files.has(dest) &&
      !ctx.unknownFiles.has(dest) &&
      ctx.pathsUnderDir(dest).every((p) => p === dest);

    const dirChildren =
      srcResolved !== undefined && !srcResolved.isRoot
        ? [...ctx.files.keys(), ...ctx.unknownFiles].filter((p) =>
            p.startsWith(`${srcResolved.rel}/`),
          )
        : [];
    const srcIsKnownRegularFile =
      srcResolved !== undefined &&
      !srcResolved.isRoot &&
      ctx.files.has(srcResolved.rel) &&
      !ctx.unknownFiles.has(srcResolved.rel) &&
      dirChildren.length === 0;
    if (srcTraversal.requiresDirTarget && srcIsKnownRegularFile) {
      sawInvalidOp = true;
      continue;
    }
    const srcDirUncertain =
      srcTraversal.requiresDirTarget &&
      (srcResolved === undefined || (!srcResolved.isRoot && ctx.unknownFiles.has(srcResolved.rel)));
    const movingDirectory =
      mode !== "cp" && srcResolved !== undefined && ctx.isKnownDirectory(srcResolved.rel);
    const destinationChildren = finalDest === undefined ? [] : ctx.pathsUnderDir(finalDest);
    if (
      movingDirectory &&
      finalDest !== undefined &&
      (destIsKnownFileOnly(finalDest) ||
        [...ctx.knownDirs].some((dir) => dir.startsWith(`${finalDest}/`)) ||
        destinationChildren.some((path) => path !== finalDest && ctx.files.has(path)))
    ) {
      sawInvalidOp = true;
      continue;
    }
    if (
      (destIsDir && (!destResolved || !ctx.isKnownDirectory(destResolved.rel))) ||
      (finalDest !== undefined && !ctx.isKnownDirectory(parentDirectory(finalDest))) ||
      (movingDirectory &&
        (destIsRootTarget ||
          finalDest === undefined ||
          finalDest.startsWith(`${srcResolved.rel}/`) ||
          (overwriteBehavior !== "overwrite" && ctx.isKnownDirectory(finalDest)) ||
          destinationChildren.some((path) => ctx.unknownFiles.has(path)))) ||
      srcDirUncertain ||
      srcTraversal.possibleFileTraversal ||
      destTraversal.possibleFileTraversal
    ) {
      sawInvalidOp = true;
      if (mode !== "cp" && srcResolved !== undefined && !srcResolved.isRoot) {
        ctx.markUnknown(srcResolved.rel);
        for (const descendant of ctx.pathsUnderDir(srcResolved.rel)) {
          ctx.markUnknown(descendant);
        }
      }
      if (destIsRootTarget) {
        ctx.markAllTrackedUnknown();
      } else if (finalDest !== undefined) {
        ctx.markUnknown(finalDest);
        for (const descendant of ctx.pathsUnderDir(finalDest)) {
          ctx.markUnknown(descendant);
        }
      }
      continue;
    }
    const srcKnownDir =
      srcTraversal.requiresDirTarget ||
      (srcResolved !== undefined && ctx.isKnownDirectory(srcResolved.rel));
    if (mode === "cp" && !cpRecursive) {
      if (srcKnownDir) {
        sawInvalidOp = true;
        continue;
      }
      if (dirChildren.length > 0 && srcResolved !== undefined && !ctx.files.has(srcResolved.rel)) {
        sawInvalidOp = true;
        if (destIsRootTarget) {
          ctx.markAllTrackedUnknown();
        } else if (finalDest !== undefined) {
          ctx.markUnknown(finalDest);
          for (const descendant of ctx.pathsUnderDir(finalDest)) {
            ctx.markUnknown(descendant);
          }
        }
        continue;
      }
    }
    if (movingDirectory && finalDest !== undefined) {
      if (sawInvalidOp) {
        ctx.recordNamespaceEffect();
        forgetDirectory(ctx.knownDirs, srcResolved.rel);
      } else ctx.moveDirectories(srcResolved.rel, finalDest);
      for (const child of dirChildren) {
        const content = ctx.readKnownFile(child);
        const target = `${finalDest}/${child.slice(srcResolved.rel.length + 1)}`;
        ctx.deletePath(child);
        if (content === undefined || sawInvalidOp) ctx.markUnknown(target);
        else ctx.setKnown(target, content);
      }
      continue;
    }
    if (mode !== "cp" && dirChildren.length > 0) {
      ctx.markAllTrackedUnknown();
      return;
    }
    if (cpRecursive && dirChildren.length > 0 && srcResolved !== undefined) {
      if (finalDest !== undefined && destIsKnownFileOnly(finalDest)) {
        sawInvalidOp = true;
        continue;
      }
      const copyDirs = new Set(ctx.knownDirs);
      for (const child of dirChildren) {
        const suffix = child.slice(srcResolved.rel.length + 1);
        const childDest = destIsRootTarget
          ? suffix
          : finalDest !== undefined
            ? `${finalDest}/${suffix}`
            : undefined;
        if (
          childDest !== undefined &&
          overwriteBehavior !== "overwrite" &&
          destMayExist(childDest)
        ) {
          if (overwriteBehavior === "no-clobber" && destIsKnownFileOnly(childDest)) {
            continue;
          }
          ctx.markUnknown(childDest);
          for (const descendant of ctx.pathsUnderDir(childDest)) {
            ctx.markUnknown(descendant);
          }
          continue;
        }
        const childKnown = ctx.readKnownFile(child);
        if (childDest !== undefined) {
          // Recursive cp creates the source hierarchy under the validated destination.
          rememberParentDirectories(copyDirs, childDest);
          const traversal = ctx.inspectPath(childDest, ctx.root, copyDirs);
          if (traversal.knownFileTraversal || ctx.isKnownDirectory(childDest)) {
            sawInvalidOp = true;
          } else if (
            childKnown === undefined ||
            sawInvalidOp ||
            traversal.possibleFileTraversal ||
            ctx.unknownFiles.has(childDest)
          ) {
            ctx.markUnknown(childDest);
          } else {
            ctx.setKnown(childDest, childKnown);
          }
        }
      }
      continue;
    }

    if (destIsRootTarget) {
      if (mode !== "cp" && srcResolved !== undefined && !srcResolved.isRoot) {
        if (overwriteBehavior !== "overwrite") ctx.markUnknown(srcResolved.rel);
        else ctx.deletePath(srcResolved.rel);
      }
      ctx.markAllTrackedUnknown();
      continue;
    }

    if (finalDest !== undefined && ctx.isKnownDirectory(finalDest)) {
      sawInvalidOp = true;
      continue;
    }
    if (finalDest !== undefined && overwriteBehavior !== "overwrite" && destMayExist(finalDest)) {
      if (overwriteBehavior === "no-clobber" && destIsKnownFileOnly(finalDest)) {
        continue;
      }
      if (mode !== "cp" && srcResolved !== undefined && !srcResolved.isRoot) {
        ctx.markUnknown(srcResolved.rel);
      }
      ctx.markUnknown(finalDest);
      for (const descendant of ctx.pathsUnderDir(finalDest)) {
        ctx.markUnknown(descendant);
      }
      continue;
    }

    const srcKnown =
      srcResolved !== undefined && !srcResolved.isRoot
        ? ctx.readKnownFile(srcResolved.rel)
        : undefined;
    if (mode !== "cp" && srcResolved !== undefined && !srcResolved.isRoot) {
      ctx.deletePath(srcResolved.rel);
    }
    if (finalDest !== undefined) {
      if (srcKnown !== undefined && !sawInvalidOp) {
        ctx.setKnown(finalDest, srcKnown);
      } else {
        ctx.markUnknown(finalDest);
        for (const descendant of ctx.pathsUnderDir(finalDest)) {
          ctx.markUnknown(descendant);
        }
      }
    }
  }
};

const isVersionOrHelpOnly = (executable: string, cmdArgs: ReadonlyArray<ShellMutationWord>) => {
  if (cmdArgs.length !== 1) return false;
  const flag = cmdArgs[0]!.value;
  if (flag === "-v") return executable !== "python" && executable !== "python3";
  if (flag === "-V") return executable !== "node";
  return ["--version", "-h", "--help"].includes(flag);
};

const tsconfigPath = /(?:^|\/)tsconfig(?:\.[^/]*)?\.json$/i;
const compilerReadOnlyFlags = new Set([
  "--noEmit",
  "--strict",
  "--skipLibCheck",
  "--noErrorTruncation",
  "--diagnostics",
  "--extendedDiagnostics",
  "--listFiles",
  "--listFilesOnly",
  "--showConfig",
  "--explainFiles",
  "--traceResolution",
]);

const isReadOnlyTypecheck = (
  args: ReadonlyArray<string>,
  state: FixtureState,
  cwd: NormalizedPath,
  script: boolean,
): boolean => {
  if (script) {
    const selected = fixturePackageScript(state, cwd, "typecheck");
    if (selected === false) return false;
    if (selected) {
      const [runner, ...scriptArgs] = selected.tokens;
      if (
        !runner ||
        !["tsc", "tsgo", "effect-tsgo"].includes(trustedBaseName(runner, state, selected.cwd))
      )
        return false;
      const tail = args[0] === "--" ? args.slice(1) : args;
      return isReadOnlyTypecheck([...scriptArgs, ...tail], state, selected.cwd, false);
    }
  }
  for (const path of state.trackedPaths) {
    if (tsconfigPath.test(path)) {
      if (!isAuthoredFixtureUnaltered(state, path)) return false;
      const config = state.files.get(path)!;
      // Inherited options and escaped option names require a full TypeScript config resolver.
      if (/incremental|tsBuildInfoFile|composite|extends|\\/i.test(config)) return false;
    }
  }
  let noEmit = false;
  for (let i = script && args[0] === "--" ? 1 : 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--pretty") {
      if (args[i + 1] === "true" || args[i + 1] === "false") i++;
    } else if (flag === "-p" || flag === "--project") {
      const project = args[++i];
      if (!project || project.startsWith("-")) return false;
      const path = resolveAgainstBase(project, cwd);
      if (!path || !isWithinOrEqual(path, state.root)) return false;
      const rel = path.segments.slice(state.root.segments.length).join("/");
      const config =
        rel === "" ? "tsconfig.json" : state.knownDirs.has(rel) ? rel + "/tsconfig.json" : rel;
      if (!tsconfigPath.test(config) || !isAuthoredFixtureUnaltered(state, config)) return false;
    } else if (compilerReadOnlyFlags.has(flag)) {
      if (flag === "--noEmit") noEmit = true;
    } else {
      return false;
    }
  }
  return script || noEmit;
};

const lintReadOnlyFlags = new Set(["--quiet", "--no-color", "--color"]);
const formatCheckFlags = new Set(["--check"]);
const onlyFlagsAndPaths = (args: ReadonlyArray<string>, flags: ReadonlySet<string>): boolean =>
  args.every((arg) => flags.has(arg) || (arg !== "" && !/^[-@]/.test(arg)));

const isReadOnlyRunnerCommand = (
  cmdBase: string,
  cmdArgs: ReadonlyArray<ShellMutationWord>,
  state: FixtureState,
  currentCwd: NormalizedPath,
): boolean => {
  const root = state.root;
  if (
    cmdArgs.some(
      (arg) => arg.rawHasExpansion || hasUnquotedGlobChars(arg) || hasUncertainShellExpansion(arg),
    )
  )
    return false;
  const rawArgs = cmdArgs.map((arg) => arg.value);
  if (
    [
      "vitest",
      "vp",
      "pnpm",
      "npm",
      "npx",
      "yarn",
      "bun",
      "bunx",
      "tsc",
      "oxlint",
      "eslint",
      "prettier",
      "oxfmt",
    ].includes(cmdBase) &&
    isVersionOrHelpOnly(cmdBase, cmdArgs)
  ) {
    return true;
  }
  if (segmentRunsTestTarget([cmdBase, ...rawArgs], undefined, root, currentCwd, state)) {
    return true;
  }
  if (cmdBase === "tsc") return isReadOnlyTypecheck(rawArgs, state, currentCwd, false);
  if (cmdBase === "vp") {
    const [sub, ...args] = rawArgs;
    if (sub === "test" && args[0] === "list") return onlyFlagsAndPaths(args.slice(1), EMPTY_FLAGS);
    if (sub === "lint" || sub === "check") return onlyFlagsAndPaths(args, lintReadOnlyFlags);
    if (sub === "fmt") return args.includes("--check") && onlyFlagsAndPaths(args, formatCheckFlags);
    if (sub === "run" && args[0] === "typecheck") {
      return isReadOnlyTypecheck(args.slice(1), state, currentCwd, true);
    }
    return false;
  }
  if (cmdBase === "oxlint" || cmdBase === "eslint")
    return onlyFlagsAndPaths(rawArgs, lintReadOnlyFlags);
  if (cmdBase === "prettier" || cmdBase === "oxfmt") {
    return rawArgs.includes("--check") && onlyFlagsAndPaths(rawArgs, formatCheckFlags);
  }
  if (cmdBase === "pnpm" || cmdBase === "npm" || cmdBase === "yarn" || cmdBase === "bun") {
    const dirFlags =
      cmdBase === "pnpm"
        ? PNPM_DIR_FLAGS
        : cmdBase === "npm"
          ? NPM_DIR_FLAGS
          : cmdBase === "yarn"
            ? YARN_DIR_FLAGS
            : BUN_DIR_FLAGS;
    const valFlags =
      cmdBase === "pnpm" ? PNPM_VALUE_FLAGS : cmdBase === "npm" ? NPM_VALUE_FLAGS : EMPTY_FLAGS;
    const boolFlags = cmdBase === "npm" ? NPM_BOOL_FLAGS : PNPM_BOOL_FLAGS;
    const parsed = consumeAllowedPmFlags(
      rawArgs,
      0,
      root,
      currentCwd,
      dirFlags,
      valFlags,
      boolFlags,
    );
    if (parsed === undefined || parsed.idx >= rawArgs.length) return false;
    const sub = rawArgs[parsed.idx];
    const rest = cmdArgs.slice(parsed.idx + 1);
    if (
      sub === "typecheck" ||
      ((sub === "run" || (cmdBase === "npm" && sub === "run-script")) &&
        rest[0]?.value === "typecheck")
    ) {
      const tail =
        sub === "typecheck" ? rawArgs.slice(parsed.idx + 1) : rawArgs.slice(parsed.idx + 2);
      return isReadOnlyTypecheck(tail, state, parsed.cwd, true);
    }
    if (sub === "exec" || (cmdBase === "bun" && sub === "x")) {
      let nextIdx = parsed.idx + 1;
      if (rawArgs[nextIdx] === "--") nextIdx++;
      const runner = rawArgs[nextIdx];
      if (runner !== undefined) {
        const runnerBase = trustedBaseName(runner, state, parsed.cwd);
        if (["tsc", "oxlint", "eslint", "prettier", "oxfmt"].includes(runnerBase)) {
          return isReadOnlyRunnerCommand(runnerBase, cmdArgs.slice(nextIdx + 1), state, parsed.cwd);
        }
      }
    }
    return false;
  }
  if (cmdBase === "npx" || cmdBase === "bunx") {
    const boolFlags = cmdBase === "npx" ? NPX_BOOL_FLAGS : BUNX_BOOL_FLAGS;
    const parsed = consumeAllowedPmFlags(
      rawArgs,
      0,
      root,
      currentCwd,
      EMPTY_FLAGS,
      EMPTY_FLAGS,
      boolFlags,
    );
    if (parsed === undefined || parsed.idx >= rawArgs.length) return false;
    let nextIdx = parsed.idx;
    if (rawArgs[nextIdx] === "--") nextIdx++;
    const runner = rawArgs[nextIdx];
    if (runner === undefined) return false;
    const runnerBase = trustedBaseName(runner, state, parsed.cwd);
    if (["tsc", "oxlint", "eslint", "prettier", "oxfmt"].includes(runnerBase)) {
      return isReadOnlyRunnerCommand(runnerBase, cmdArgs.slice(nextIdx + 1), state, currentCwd);
    }
    return false;
  }
  return false;
};

const parseShellInvocation = (args: ReadonlyArray<ShellMutationWord>) => {
  if (args.some((arg) => arg.rawHasExpansion)) return undefined;
  let syntaxOnly = false;
  let errexit = false;
  let pipefail = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!.value;
    if (flag === "-o") {
      const option = args[++i]?.value;
      if (option === "noexec") syntaxOnly = true;
      else if (option === "errexit") errexit = true;
      else if (option === "pipefail") pipefail = true;
      else if (option !== "nounset") {
        return undefined;
      }
    } else if (flag === "--noexec") {
      syntaxOnly = true;
    } else if (/^-[ceuvxn]+$/.test(flag)) {
      syntaxOnly ||= flag.includes("n");
      errexit ||= flag.includes("e");
      if (flag.includes("c")) {
        if (args[i + 1]?.value === "--") i++;
        if (i + 2 !== args.length) return undefined;
        return { script: args[i + 1]!.value, syntaxOnly, errexit, pipefail };
      }
    } else {
      return undefined;
    }
  }
  return undefined;
};

// Conservative 3-way shell command classifier:
// 1. Explicitly known read-only commands never mutate tracked fixtures (modulo redirections).
// 2. Explicitly supported mutations update fixture state on success (and invalidate on failure).
// 3. Anything uncertain, unsupported, or write-capable invalidates affected or all tracked state.
const applyShellMutation = (
  command: string,
  state: FixtureState,
  options?: {
    readonly shellCwd?: NormalizedPath | undefined;
    readonly callFailed?: boolean | undefined;
    readonly depth?: number | undefined;
    readonly callIndex?: number | undefined;
    readonly uncertain?: boolean | undefined;
    readonly errexit?: boolean | undefined;
    readonly pipefail?: boolean | undefined;
    readonly onWrite?: ((path: string) => void) | undefined;
    readonly onRead?: ((path: string) => void) | undefined;
    readonly onNamespaceEffect?: ((path: string) => void) | undefined;
    readonly onPathLookup?: ((path: string) => void) | undefined;
  },
): ReadonlyArray<string> => {
  const callFailed = options?.callFailed ?? false;
  const depth = options?.depth ?? 0;
  const callIndex = options?.callIndex;
  const modified = new Set<string>();
  const root = state.root;
  const frameStack: ShellFrame[] = [];

  const recordWrite = (path: string) => {
    for (const frame of frameStack) frame.stageWrites.add(path);
    options?.onWrite?.(path);
  };
  // An empty path represents an effect that isn't bounded to a subtree.
  const recordNamespaceEffect = (path = "") => {
    for (const frame of frameStack) frame.stageNamespaceEffects.add(path);
    options?.onNamespaceEffect?.(path);
  };
  const recordPathLookup = (path: string) => {
    for (const frame of frameStack) frame.stagePathLookups.add(path);
    options?.onPathLookup?.(path);
  };
  const inspectPath: ShellMutationCtx["inspectPath"] = (raw, cwd, dirs = state.knownDirs) =>
    inspectRawPathTraversal(
      raw,
      cwd,
      root,
      state.files,
      state.unknownFiles,
      dirs,
      recordPathLookup,
    );
  const markUnknown = (path: string) => {
    recordWrite(path);
    if (!state.files.has(path) && !state.regularOrAbsent.has(path)) recordNamespaceEffect();
    markFixtureUnknown(state, path, callIndex);
    modified.add(path);
  };
  const markAllTrackedUnknown = () => {
    recordNamespaceEffect();
    for (const p of markAllFixtureTrackedUnknown(state, callIndex)) {
      recordWrite(p);
      modified.add(p);
    }
  };
  const deletePath = (path: string) => {
    recordWrite(path);
    if (deleteFixtureFile(state, path, callIndex)) modified.add(path);
  };
  const recordRead = (path: string) => {
    for (const frame of frameStack) frame.stageReads.add(path);
    options?.onRead?.(path);
  };
  const readKnownFile = (path: string) => {
    recordRead(path);
    return state.unknownFiles.has(path) ? undefined : state.files.get(path);
  };
  const setKnown = (path: string, content: string) => {
    recordWrite(path);
    const parent = parentDirectory(path);
    if (parent !== "" && !state.knownDirs.has(parent)) recordNamespaceEffect();
    if (setFixtureFile(state, path, content, callIndex)) modified.add(path);
  };
  const allKnownPaths = (): Array<string> => [
    ...new Set([...state.files.keys(), ...state.unknownFiles, ...state.trackedPaths]),
  ];
  const pathsUnderDir = (dirRel: string): Array<string> =>
    allKnownPaths().filter((p) => dirRel === "" || p === dirRel || p.startsWith(`${dirRel}/`));
  const resolveInRoot = (
    raw: string,
    baseCwd: NormalizedPath,
  ): { readonly rel: string; readonly isRoot: boolean } | undefined => {
    const abs = resolveAgainstBase(raw, baseCwd);
    if (abs === undefined || !isWithinOrEqual(abs, root)) return undefined;
    const rel = abs.segments.slice(root.segments.length).join("/");
    recordPathLookup(rel);
    return { rel, isRoot: rel === "" };
  };

  if (depth > 3) {
    markAllTrackedUnknown();
    return [...modified];
  }
  const parsed = parseMutationCommands(command);
  if (parsed === undefined) {
    markAllTrackedUnknown();
    return [...modified];
  }

  const isKnownDirectory = (dir: string): boolean =>
    dir === "" || state.knownDirs.has(dir) || hasKnownFileUnderDir(state, dir);
  const isKnownAbsentFile = (path: string) =>
    !state.files.has(path) &&
    !state.unknownFiles.has(path) &&
    !isKnownDirectory(path) &&
    (state.enumeratedDirs.has(parentDirectory(path)) || state.lastMutationGeneration.has(path));
  const ctx: ShellMutationCtx = {
    enumeratedDirs: state.enumeratedDirs,
    knownDirs: state.knownDirs,
    deleteDirectory: (dir) => {
      recordNamespaceEffect(dir);
      state.knownDirs.delete(dir);
      state.enumeratedDirs.delete(dir);
    },
    isKnownDirectory,
    recordNamespaceEffect,
    inspectPath,
    moveDirectories: (src, dest) => {
      recordNamespaceEffect(src);
      recordNamespaceEffect(dest);
      forgetDirectory(state.enumeratedDirs, dest);
      for (const dirs of [state.enumeratedDirs, state.knownDirs]) {
        for (const dir of dirs) {
          if (dir === src || dir.startsWith(`${src}/`)) {
            dirs.delete(dir);
            dirs.add(dest + dir.slice(src.length));
          }
        }
      }
    },
    files: state.files,
    unknownFiles: state.unknownFiles,
    trackedPaths: state.trackedPaths,
    root,
    removeFileOperand: (path, uncertain) => {
      const bounded = state.files.has(path) || state.regularOrAbsent.has(path);
      if (uncertain || (state.unknownFiles.has(path) && !bounded)) {
        markUnknown(path);
        if (bounded) state.regularOrAbsent.add(path);
      } else {
        deletePath(path);
      }
    },
    markUnknown,
    markAllTrackedUnknown,
    deletePath,
    readKnownFile,
    setKnown,
    allKnownPaths,
    pathsUnderDir,
    resolveInRoot,
  };
  // Uncertain execution may or may not have happened, so it must never restore a known hash.
  const uncertainCtx: ShellMutationCtx = {
    ...ctx,
    removeFileOperand: (path) => ctx.removeFileOperand(path, true),
    deleteDirectory: markUnknown,
    moveDirectories: (src, dest) => {
      markUnknown(src);
      markUnknown(dest);
    },
    deletePath: (path) => {
      markUnknown(path);
    },
    setKnown: (path) => {
      markUnknown(path);
    },
  };

  type ExecMode = "certain" | "uncertain" | "skipped";
  type ExitStatus = "zero" | "nonzero" | "unknown";
  type ShellFrame = {
    cwd: NormalizedPath;
    cwdUnknown: boolean;
    readonly isSubshell: boolean;
    readonly entryExec: ExecMode;
    outerExec: ExecMode;
    readonly errexit: boolean;
    lastStatusExempt: boolean;
    readonly pipefail: boolean;
    readonly followsPipe: boolean;
    lastStatus: ExitStatus;
    hadCommand: boolean;
    pipelineExec: ExecMode;
    pipelineNegated: boolean;
    pipelineHasNonzero: boolean;
    pipelineHasUnknown: boolean;
    stageReads: Set<string>;
    readonly stageWrites: Set<string>;
    stageNamespaceEffects: Set<string>;
    stagePathLookups: Set<string>;
    readonly pipelineStages: Array<{
      readonly reads: ReadonlySet<string>;
      readonly writes: ReadonlyMap<string, boolean>;
      readonly namespaceEffects: ReadonlySet<string>;
      readonly pathLookups: ReadonlySet<string>;
    }>;
  };
  const invertStatus = (status: ExitStatus): ExitStatus =>
    status === "zero" ? "nonzero" : status === "nonzero" ? "zero" : "unknown";

  const statusIsTested = (index: number) => {
    const next = parsed[index + 1]?.separator;
    return next === "&&" || next === "||" || next === "|";
  };
  const finishPipelineStage = (
    frame: ShellFrame,
    index: number,
    rawStatus: ExitStatus,
    isUncertain: boolean,
    exemptFromErrexit = false,
  ) => {
    frame.hadCommand = true;
    if (frame.pipefail) {
      frame.pipelineHasNonzero ||= rawStatus === "nonzero";
      frame.pipelineHasUnknown ||= rawStatus === "unknown";
    }
    const hasNextStage = parsed[index + 1]?.separator === "|";
    if (hasNextStage || frame.pipelineStages.length > 0) {
      frame.pipelineStages.push({
        reads: frame.stageReads,
        namespaceEffects: frame.stageNamespaceEffects,
        pathLookups: frame.stagePathLookups,
        writes: new Map(
          [...frame.stageWrites].map((path) => [
            path,
            state.files.has(path) || state.regularOrAbsent.has(path),
          ]),
        ),
      });
      if (!hasNextStage) {
        const writes = new Map<
          string,
          { firstStage: number; overlaps: boolean; bounded: boolean }
        >();
        for (const [stageIndex, stage] of frame.pipelineStages.entries()) {
          for (const [path, bounded] of stage.writes) {
            const prior = writes.get(path);
            writes.set(path, {
              firstStage: prior?.firstStage ?? stageIndex,
              overlaps: prior !== undefined,
              bounded: bounded && (prior?.bounded ?? true),
            });
          }
        }
        const racingOutputs = new Set<string>();
        for (const [stageIndex, stage] of frame.pipelineStages.entries()) {
          // A grouped stage can pass a racing read through several ordered writes of its own.
          for (const path of stage.reads) {
            const writer = writes.get(path);
            if (writer !== undefined && (writer.overlaps || writer.firstStage !== stageIndex)) {
              for (const output of stage.writes.keys()) racingOutputs.add(output);
              break;
            }
          }
        }
        const racingDirectories = new Set<string>();
        const markStageRacing = (stage: ShellFrame["pipelineStages"][number]) => {
          for (const output of stage.writes.keys()) racingOutputs.add(output);
          for (const dir of stage.namespaceEffects) {
            if (dir !== "") racingDirectories.add(dir);
          }
        };
        const atOrBelow = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
        for (const [index, stage] of frame.pipelineStages.entries()) {
          for (const [otherIndex, other] of frame.pipelineStages.entries()) {
            if (index === otherIndex) continue;
            for (const dir of other.namespaceEffects) {
              const competes =
                dir === ""
                  ? stage.writes.size > 0 || stage.namespaceEffects.size > 0
                  : [...stage.writes.keys(), ...stage.namespaceEffects].some(
                      (path) => path === "" || atOrBelow(path, dir) || atOrBelow(dir, path),
                    );
              if (competes) {
                markStageRacing(stage);
                markStageRacing(other);
              } else if (
                dir !== "" &&
                [...stage.pathLookups, ...stage.reads].some((path) => atOrBelow(path, dir))
              ) {
                // A path such as src/../backup still depends on src even though backup is outside it.
                markStageRacing(stage);
              }
            }
          }
        }
        for (const dir of racingDirectories) markUnknown(dir);
        for (const [path, write] of writes) {
          if (write.overlaps || racingOutputs.has(path)) {
            markUnknown(path);
            if (write.bounded) state.regularOrAbsent.add(path);
          }
        }
        frame.pipelineStages.length = 0;
      }
      frame.stageReads = new Set();
    } else {
      frame.stageReads.clear();
    }
    frame.stageWrites.clear();
    frame.stageNamespaceEffects = new Set();
    frame.stagePathLookups = new Set();
    if (hasNextStage) return;

    let pipelineStatus = rawStatus;
    if (frame.pipelineHasNonzero) pipelineStatus = "nonzero";
    else if (frame.pipelineHasUnknown) pipelineStatus = "unknown";
    frame.lastStatusExempt = frame.pipelineNegated || statusIsTested(index) || exemptFromErrexit;
    frame.lastStatus = isUncertain
      ? "unknown"
      : frame.pipelineNegated
        ? invertStatus(pipelineStatus)
        : pipelineStatus;
  };

  // A conditional tests the whole group, suppressing errexit inside its body.
  const testedGroups = new Set<number>();
  if (options?.errexit) {
    const starts: number[] = [];
    for (const [index, segment] of parsed.entries()) {
      if (segment.group === "push" || segment.subshell === "push") starts.push(index);
      if (segment.group === "pop" || segment.subshell === "pop") {
        const start = starts.pop();
        if (start !== undefined && statusIsTested(index)) testedGroups.add(start);
      }
    }
  }

  const initialExec: ExecMode = options?.uncertain ? "uncertain" : "certain";
  frameStack.push({
    cwd: options?.shellCwd ?? root,
    cwdUnknown: false,
    isSubshell: false,
    entryExec: initialExec,
    outerExec: initialExec,
    errexit: options?.errexit ?? false,
    lastStatusExempt: false,
    pipefail: options?.pipefail ?? false,
    followsPipe: false,
    lastStatus: "zero",
    hadCommand: false,
    pipelineExec: initialExec,
    pipelineNegated: false,
    pipelineHasNonzero: false,
    pipelineHasUnknown: false,
    stageReads: new Set(),
    stageWrites: new Set(),
    stageNamespaceEffects: new Set(),
    stagePathLookups: new Set(),
    pipelineStages: [],
  });

  const invalidateWriteTarget = (
    rawTarget: ShellMutationWord | undefined,
    baseCwd: NormalizedPath,
    baseCwdUnknown: boolean,
  ) => {
    if (
      baseCwdUnknown ||
      rawTarget === undefined ||
      rawTarget.value === "" ||
      rawTarget.rawHasExpansion ||
      hasUnquotedGlobChars(rawTarget) ||
      hasUncertainShellExpansion(rawTarget)
    ) {
      markAllTrackedUnknown();
      return;
    }
    const resolved = resolveInRoot(rawTarget.value, baseCwd);
    if (resolved === undefined) return;
    if (resolved.isRoot) {
      markAllTrackedUnknown();
      return;
    }
    markUnknown(resolved.rel);
  };

  const invalidateReferencedOrAll = (
    args: ReadonlyArray<ShellMutationWord>,
    baseCwd: NormalizedPath,
    baseCwdUnknown: boolean,
  ) => {
    recordNamespaceEffect();
    if (baseCwdUnknown) {
      markAllTrackedUnknown();
      return;
    }
    let narrowed = false;
    for (const arg of args) {
      if (arg.rawHasExpansion || hasUnquotedGlobChars(arg) || hasUncertainShellExpansion(arg)) {
        markAllTrackedUnknown();
        return;
      }
      const candidates = [arg.value];
      const eqIdx = arg.value.indexOf("=");
      if (eqIdx !== -1 && eqIdx + 1 < arg.value.length) {
        candidates.push(arg.value.slice(eqIdx + 1));
      } else if (arg.value.startsWith("-") && !arg.value.startsWith("--") && arg.value.length > 2) {
        for (let k = 2; k < arg.value.length; k++) {
          candidates.push(arg.value.slice(k));
        }
      }
      for (const candidate of candidates) {
        const abs = resolveAgainstBase(candidate, baseCwd);
        if (abs !== undefined && isWithinOrEqual(root, abs)) {
          markAllTrackedUnknown();
          return;
        }
        const resolved = resolveInRoot(candidate, baseCwd);
        if (resolved === undefined) continue;
        if (resolved.isRoot) {
          markAllTrackedUnknown();
          return;
        }
        for (const p of pathsUnderDir(resolved.rel)) {
          if (state.trackedPaths.has(p)) {
            markUnknown(p);
            narrowed = true;
          }
        }
      }
    }
    if (!narrowed) markAllTrackedUnknown();
  };

  for (let segIdx = 0; segIdx < parsed.length; segIdx++) {
    const seg = parsed[segIdx]!;
    const frame = frameStack.at(-1)!;
    if (seg.subshell === "pop" || seg.group === "pop") {
      const expectSubshell = seg.subshell === "pop";
      if (frameStack.length <= 1 || frame.isSubshell !== expectSubshell) {
        markAllTrackedUnknown();
        return [...modified];
      }
      const inner = frameStack.pop()!;
      const parent = frameStack.at(-1)!;
      if (inner.entryExec !== "skipped") {
        if (!inner.isSubshell) {
          if (inner.entryExec === "certain") {
            parent.cwd = inner.cwd;
            parent.cwdUnknown = inner.cwdUnknown;
          } else if (inner.cwdUnknown || inner.cwd !== parent.cwd) {
            parent.cwdUnknown = true;
          }
        }
        finishPipelineStage(
          parent,
          segIdx,
          inner.hadCommand ? inner.lastStatus : "unknown",
          inner.entryExec === "uncertain",
          !inner.followsPipe && !inner.isSubshell && inner.lastStatusExempt,
        );
      }
      continue;
    }

    let stepExec: ExecMode;
    if (frame.outerExec === "skipped") {
      stepExec = "skipped";
    } else if (
      seg.separator === "start" ||
      seg.separator === ";" ||
      seg.separator === "\n" ||
      seg.separator === "&"
    ) {
      if (frame.errexit && frame.hadCommand && !frame.lastStatusExempt) {
        if (frame.lastStatus === "nonzero") frame.outerExec = "skipped";
        else if (frame.lastStatus === "unknown") frame.outerExec = "uncertain";
      }
      stepExec = frame.outerExec;
    } else if (seg.separator === "&&") {
      stepExec =
        frame.lastStatus === "zero"
          ? frame.outerExec
          : frame.lastStatus === "nonzero"
            ? "skipped"
            : "uncertain";
    } else if (seg.separator === "||") {
      stepExec =
        frame.lastStatus === "nonzero"
          ? frame.outerExec
          : frame.lastStatus === "zero"
            ? "skipped"
            : "uncertain";
    } else {
      stepExec = frame.pipelineExec;
    }
    if (seg.separator !== "|") {
      frame.pipelineExec = stepExec;
      frame.pipelineNegated = seg.negated === true;
      frame.pipelineHasNonzero = false;
      frame.pipelineHasUnknown = false;
    }

    if (seg.subshell === "push" || seg.group === "push") {
      const groupExec: ExecMode =
        seg.asyncBackground && stepExec === "certain" ? "uncertain" : stepExec;
      frameStack.push({
        cwd: frame.cwd,
        cwdUnknown: frame.cwdUnknown,
        isSubshell: seg.subshell === "push",
        entryExec: groupExec,
        outerExec: groupExec,
        errexit: frame.errexit && !frame.pipelineNegated && !testedGroups.has(segIdx),
        lastStatusExempt: false,
        pipefail: frame.pipefail,
        followsPipe: seg.separator === "|",
        lastStatus: "zero",
        hadCommand: false,
        pipelineExec: groupExec,
        pipelineNegated: false,
        pipelineHasNonzero: false,
        pipelineHasUnknown: false,
        stageReads: new Set(),
        stageWrites: new Set(),
        stageNamespaceEffects: new Set(),
        stagePathLookups: new Set(),
        pipelineStages: [],
      });
      continue;
    }

    if (stepExec === "skipped") continue;

    const isUncertain = stepExec === "uncertain" || seg.asyncBackground === true;
    const inPipeline = seg.separator === "|" || parsed[segIdx + 1]?.separator === "|";
    const finishSegmentStatus = (rawStatus: ExitStatus) =>
      finishPipelineStage(frame, segIdx, rawStatus, isUncertain);

    let idx = 0;
    let effectiveCwd = frame.cwd;
    let effectiveCwdUnknown = frame.cwdUnknown;
    let wrapperActive = false;
    let wrapperHelpOrVersion = false;
    let wrapperUnsupported = false;
    while (idx < seg.tokens.length) {
      const tok = seg.tokens[idx]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
        if (!isSafeFixtureAssignmentWord(tok)) {
          wrapperUnsupported = true;
          break;
        }
        idx++;
        continue;
      }
      if (trustedBaseName(tok.value, state, effectiveCwd) === "env") {
        wrapperActive = true;
        idx++;
        while (idx < seg.tokens.length) {
          const envWord = seg.tokens[idx]!;
          const envTok = envWord.value;
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(envTok)) {
            if (!isSafeFixtureAssignmentWord(envWord)) {
              wrapperUnsupported = true;
              break;
            }
            idx++;
            continue;
          }
          if (envTok === "--") {
            idx++;
            break;
          }
          if (envTok === "-") {
            idx++;
            continue;
          }
          if (!envTok.startsWith("-")) break;
          if (envWord.rawHasExpansion) {
            wrapperUnsupported = true;
            break;
          }
          if (envTok.startsWith("--")) {
            if (envTok === "--help" || envTok === "--version") {
              wrapperHelpOrVersion = true;
              break;
            }
            if (envTok === "--ignore-environment" || envTok === "--null" || envTok === "--debug") {
              idx++;
              continue;
            }
            if (envTok === "--unset") {
              const nameWord = seg.tokens[idx + 1];
              if (
                !nameWord ||
                nameWord.rawHasExpansion ||
                !SAFE_FIXTURE_ENV_VARS.has(nameWord.value)
              ) {
                wrapperUnsupported = true;
                break;
              }
              idx += 2;
              continue;
            }
            if (envTok.startsWith("--unset=")) {
              if (!SAFE_FIXTURE_ENV_VARS.has(envTok.slice("--unset=".length))) {
                wrapperUnsupported = true;
                break;
              }
              idx++;
              continue;
            }
            if (envTok === "--chdir" || envTok.startsWith("--chdir=")) {
              const dirWord =
                envTok === "--chdir"
                  ? seg.tokens[idx + 1]
                  : sliceMutationWord(envWord, "--chdir=".length);
              if (
                dirWord === undefined ||
                dirWord.value === "" ||
                dirWord.rawHasExpansion ||
                hasUnquotedGlobChars(dirWord) ||
                hasUncertainShellExpansion(dirWord)
              ) {
                wrapperUnsupported = true;
                break;
              }
              if (!effectiveCwdUnknown) {
                const next = resolveAgainstBase(dirWord.value, effectiveCwd);
                if (next !== undefined) effectiveCwd = next;
                else effectiveCwdUnknown = true;
              }
              idx += envTok === "--chdir" ? 2 : 1;
              continue;
            }
            wrapperUnsupported = true;
            break;
          }
          for (let k = 1; k < envTok.length; k++) {
            const ch = envTok[k]!;
            if (ch === "i" || ch === "0" || ch === "v") continue;
            if (ch === "u") {
              const attached = k + 1 < envTok.length;
              const nameWord = attached ? sliceMutationWord(envWord, k + 1) : seg.tokens[idx + 1];
              if (
                !nameWord ||
                nameWord.rawHasExpansion ||
                !SAFE_FIXTURE_ENV_VARS.has(nameWord.value)
              ) {
                wrapperUnsupported = true;
              } else if (!attached) {
                idx++;
              }
              break;
            }
            if (ch === "C") {
              const dirWord =
                k + 1 < envTok.length ? sliceMutationWord(envWord, k + 1) : seg.tokens[idx + 1];
              if (
                dirWord === undefined ||
                dirWord.value === "" ||
                dirWord.rawHasExpansion ||
                hasUnquotedGlobChars(dirWord) ||
                hasUncertainShellExpansion(dirWord)
              ) {
                wrapperUnsupported = true;
                break;
              }
              if (!effectiveCwdUnknown) {
                const next = resolveAgainstBase(dirWord.value, effectiveCwd);
                if (next !== undefined) effectiveCwd = next;
                else effectiveCwdUnknown = true;
              }
              if (k + 1 >= envTok.length) idx++;
              break;
            }
            wrapperUnsupported = true;
            break;
          }
          if (wrapperUnsupported) break;
          idx++;
        }
        if (wrapperUnsupported || wrapperHelpOrVersion) break;
        continue;
      }
      break;
    }

    const cmdTok = seg.tokens[idx];
    const cmdBase =
      cmdTok === undefined ? undefined : trustedBaseName(cmdTok.value, state, effectiveCwd);
    const cmdArgs = cmdTok === undefined ? [] : seg.tokens.slice(idx + 1);

    // Phase A: POSIX shell opens/truncates all write redirection targets BEFORE the command runs or reads inputs.
    const isStdoutFd = (fd: string | undefined): boolean =>
      fd === undefined || fd === "1" || fd === "&";
    const mayBeDirectory = (rel: string): boolean => {
      for (const p of allKnownPaths()) {
        if (p.startsWith(`${rel}/`)) return true;
      }
      return false;
    };
    const hasKnownFileAncestor = (rel: string): boolean => {
      const parts = rel.split("/");
      for (let k = 1; k < parts.length; k++) {
        if (state.files.has(parts.slice(0, k).join("/"))) return true;
      }
      return false;
    };
    const mayHaveFileAncestor = (rel: string): boolean => {
      const parts = rel.split("/");
      for (let k = 1; k < parts.length; k++) {
        if (state.unknownFiles.has(parts.slice(0, k).join("/"))) return true;
      }
      return false;
    };
    const hasInputRedir = seg.inputRedirectionCount > 0 || seg.hasNonStdinInputRedir;
    const isSingleFileCatStdin =
      cmdBase === "cat" &&
      seg.stdinSource === "file" &&
      seg.inputRedirectionCount === 1 &&
      !seg.hasNonStdinInputRedir;
    const singleFileCatStdinKnown = (() => {
      if (
        !isSingleFileCatStdin ||
        frame.cwdUnknown ||
        seg.inputFile === undefined ||
        seg.inputFileWord === undefined ||
        seg.inputFileWord.rawHasExpansion ||
        hasUnquotedGlobChars(seg.inputFileWord) ||
        hasUncertainShellExpansion(seg.inputFileWord)
      ) {
        return false;
      }
      const inTraversal = inspectPath(seg.inputFile, frame.cwd);
      if (
        inTraversal.requiresDirTarget ||
        inTraversal.knownFileTraversal ||
        inTraversal.possibleFileTraversal
      ) {
        return false;
      }
      const inResolved = resolveInRoot(seg.inputFile, frame.cwd);
      return (
        inResolved !== undefined &&
        !inResolved.isRoot &&
        readKnownFile(inResolved.rel) !== undefined
      );
    })();
    let effectiveStdoutRedirIndex = -1;
    let redirKnownFailed = false;
    let redirMayHaveFailed = seg.hasFdDupOrClose || (hasInputRedir && !singleFileCatStdinKnown);
    const resolvedRedirs: Array<{
      readonly rIdx: number;
      readonly op: ">" | ">>" | "<>";
      readonly target: string;
      readonly fd: string | undefined;
    }> = [];
    for (let rIdx = 0; rIdx < seg.writeRedirections.length; rIdx++) {
      const redir = seg.writeRedirections[rIdx]!;
      const targetWord: ShellMutationWord = {
        value: redir.target,
        rawHasExpansion: redir.rawHasExpansion,
        unquotedMask: redir.unquotedMask,
      };
      if (
        frame.cwdUnknown ||
        redir.rawHasExpansion ||
        hasUnquotedGlobChars(targetWord) ||
        hasUncertainShellExpansion(targetWord)
      ) {
        redirMayHaveFailed = true;
        markAllTrackedUnknown();
        if (isStdoutFd(redir.fd)) effectiveStdoutRedirIndex = -1;
        continue;
      }
      const targetTraversal = inspectPath(redir.target, frame.cwd);
      if (
        redir.target === "" ||
        targetTraversal.requiresDirTarget ||
        targetTraversal.knownFileTraversal
      ) {
        redirKnownFailed = true;
        if (isStdoutFd(redir.fd)) effectiveStdoutRedirIndex = -1;
        break;
      }
      if (targetTraversal.possibleFileTraversal) {
        redirMayHaveFailed = true;
        markAllTrackedUnknown();
        if (isStdoutFd(redir.fd)) effectiveStdoutRedirIndex = -1;
        continue;
      }
      const targetResolved = resolveInRoot(redir.target, frame.cwd);
      if (targetResolved === undefined) {
        if (redir.target !== "/dev/null") redirMayHaveFailed = true;
        if (isStdoutFd(redir.fd)) {
          effectiveStdoutRedirIndex = redir.op === "<>" ? -1 : rIdx;
        }
        continue;
      }
      if (
        targetResolved.isRoot ||
        isKnownDirectory(targetResolved.rel) ||
        hasKnownFileAncestor(targetResolved.rel)
      ) {
        redirKnownFailed = true;
        if (isStdoutFd(redir.fd)) effectiveStdoutRedirIndex = -1;
        break;
      }
      const target = targetResolved.rel;
      if (
        redir.op === "<>" ||
        (state.unknownFiles.has(target) && !state.regularOrAbsent.has(target)) ||
        mayBeDirectory(target) ||
        mayHaveFileAncestor(target) ||
        !isKnownDirectory(parentDirectory(target))
      ) {
        redirMayHaveFailed = true;
      }
      if (isStdoutFd(redir.fd)) {
        effectiveStdoutRedirIndex = redir.op === "<>" ? -1 : rIdx;
      }
      if (isUncertain || redirMayHaveFailed) {
        markUnknown(target);
      } else if (redir.op === ">" || (redir.op === ">>" && isKnownAbsentFile(target))) {
        setKnown(target, "");
      }
      resolvedRedirs.push({ rIdx, op: redir.op, target, fd: redir.fd });
    }
    if (redirMayHaveFailed) {
      effectiveStdoutRedirIndex = -1;
      for (const { target } of resolvedRedirs) markUnknown(target);
    }
    if (seg.hasHeredocExpansion) {
      markAllTrackedUnknown();
      frame.cwdUnknown = true;
      finishSegmentStatus("unknown");
      continue;
    }
    if (redirKnownFailed) {
      finishSegmentStatus("nonzero");
      continue;
    }
    const cmdUncertain = isUncertain || seg.hasFailProneRedirection || redirMayHaveFailed;
    const activeCtx = cmdUncertain ? uncertainCtx : ctx;

    // Phase B: Apply command output to redirected targets after truncation has already occurred.
    for (const redir of resolvedRedirs) {
      const { rIdx, target, fd } = redir;
      if (redir.op === "<>") continue;
      if (isUncertain || redirMayHaveFailed) {
        markUnknown(target);
        continue;
      }
      const redirEnvClean = !redirMayHaveFailed;
      if (callFailed) {
        if (
          parsed.length === 1 &&
          redir.op === ">" &&
          redirEnvClean &&
          !hasInputRedir &&
          (cmdBase === undefined || cmdBase === ":" || cmdBase === "true" || cmdBase === "false")
        ) {
          // Already truncated to "" in Phase A.
          setKnown(target, "");
        } else {
          markUnknown(target);
        }
        continue;
      }
      if ((cmdBase === undefined || cmdBase === ":" || cmdBase === "true") && redir.op === ">") {
        if (redirEnvClean && !hasInputRedir) {
          setKnown(target, "");
        } else {
          markUnknown(target);
        }
      } else if (
        rIdx === effectiveStdoutRedirIndex &&
        cmdBase === "cat" &&
        seg.heredoc !== undefined &&
        seg.stdinSource === "heredoc" &&
        !seg.heredoc.hasExpansion &&
        !hasInputRedir &&
        cmdArgs.every((arg) => arg.value === "-")
      ) {
        if (redir.op === ">") setKnown(target, seg.heredoc.body);
        else if (!state.unknownFiles.has(target) && state.files.has(target)) {
          setKnown(target, `${state.files.get(target)!}${seg.heredoc.body}`);
        } else markUnknown(target);
      } else if (
        rIdx === effectiveStdoutRedirIndex &&
        cmdBase === "cat" &&
        seg.heredoc === undefined &&
        !wrapperUnsupported &&
        !wrapperHelpOrVersion &&
        !seg.hasNonStdinInputRedir &&
        ((cmdArgs.length === 1 &&
          !cmdArgs[0]!.value.startsWith("-") &&
          !cmdArgs[0]!.rawHasExpansion &&
          !hasUnquotedGlobChars(cmdArgs[0]!) &&
          !hasUncertainShellExpansion(cmdArgs[0]!) &&
          seg.inputRedirectionCount === 0) ||
          ((cmdArgs.length === 0 || (cmdArgs.length === 1 && cmdArgs[0]!.value === "-")) &&
            seg.stdinSource === "file" &&
            seg.inputFileWord !== undefined &&
            !seg.inputFileWord.rawHasExpansion &&
            !hasUnquotedGlobChars(seg.inputFileWord) &&
            !hasUncertainShellExpansion(seg.inputFileWord) &&
            seg.inputRedirectionCount === 1))
      ) {
        const useArgFile = cmdArgs.length === 1 && cmdArgs[0]!.value !== "-";
        const rawSrc = useArgFile ? cmdArgs[0]!.value : seg.inputFile!;
        const srcBaseCwd = useArgFile ? effectiveCwd : frame.cwd;
        const srcCwdUnknown = useArgFile ? effectiveCwdUnknown : frame.cwdUnknown;
        const srcTraversal = srcCwdUnknown ? undefined : inspectPath(rawSrc, srcBaseCwd);
        if (
          srcTraversal !== undefined &&
          (srcTraversal.requiresDirTarget ||
            srcTraversal.knownFileTraversal ||
            srcTraversal.possibleFileTraversal)
        ) {
          markUnknown(target);
          continue;
        }
        const srcResolved = srcCwdUnknown ? undefined : resolveInRoot(rawSrc, srcBaseCwd);
        if (
          redir.op === ">>" &&
          srcResolved !== undefined &&
          !srcResolved.isRoot &&
          srcResolved.rel === target
        ) {
          markUnknown(target);
          continue;
        }
        const srcKnown =
          srcResolved !== undefined && !srcResolved.isRoot
            ? readKnownFile(srcResolved.rel)
            : undefined;
        if (srcKnown !== undefined) {
          if (redir.op === ">") setKnown(target, srcKnown);
          else if (!state.unknownFiles.has(target) && state.files.has(target)) {
            setKnown(target, `${state.files.get(target)!}${srcKnown}`);
          } else markUnknown(target);
        } else markUnknown(target);
      } else if (
        cmdBase === "cat" &&
        redir.op === ">" &&
        rIdx !== effectiveStdoutRedirIndex &&
        fd !== "2" &&
        fd !== "0" &&
        redirEnvClean &&
        (!hasInputRedir || isSingleFileCatStdin)
      ) {
        // Non-stdout, non-stderr truncation (e.g. `cat backup 3>target` or overridden `>a >b`):
        // preserve the Phase A truncation without assigning stdout contents.
        setKnown(target, "");
      } else {
        markUnknown(target);
      }
    }

    if (wrapperUnsupported) {
      markAllTrackedUnknown();
      finishSegmentStatus("unknown");
      continue;
    }
    if (wrapperHelpOrVersion) {
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === undefined) {
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "cd") {
      if (wrapperActive) {
        markAllTrackedUnknown();
      } else if (inPipeline) {
        // Pipeline subshell cd does not persist to the parent shell.
      } else if (
        !cmdUncertain &&
        !callFailed &&
        !frame.cwdUnknown &&
        cmdArgs.length === 1 &&
        !cmdArgs[0]!.rawHasExpansion &&
        !hasUnquotedGlobChars(cmdArgs[0]!) &&
        !hasUncertainShellExpansion(cmdArgs[0]!) &&
        cmdArgs[0]!.value !== "-"
      ) {
        const next = resolveAgainstBase(cmdArgs[0]!.value, frame.cwd);
        if (next !== undefined) frame.cwd = next;
        else frame.cwdUnknown = true;
      } else {
        frame.cwdUnknown = true;
      }
      finishSegmentStatus("unknown");
      continue;
    }

    // Category 1: Explicitly known read-only commands (safe on both success and failure).
    if (
      (idx === 0 &&
        (READ_ONLY_SHELL_COMMANDS.has(cmdBase) ||
          (cmdBase === "rg" && hasOnlyReadFlags(cmdArgs, RG_READ_FLAGS)) ||
          (cmdBase === "file" && hasOnlyReadFlags(cmdArgs, FILE_READ_FLAGS)) ||
          (["ag", "less", "more"].includes(cmdBase) &&
            cmdArgs.length === 1 &&
            ["--help", "--version"].includes(cmdArgs[0]!.value)))) ||
      (cmdBase === "command" && (cmdArgs[0]?.value === "-v" || cmdArgs[0]?.value === "-V")) ||
      ((cmdBase === "node" || cmdBase === "python" || cmdBase === "python3") &&
        isVersionOrHelpOnly(cmdBase, cmdArgs)) ||
      (!effectiveCwdUnknown && isReadOnlyRunnerCommand(cmdBase, cmdArgs, state, effectiveCwd))
    ) {
      const noRedirOrExpansion =
        !wrapperActive && !seg.hasAnyRedirection && !seg.tokens.some((tok) => tok.rawHasExpansion);
      const rawStatus: ExitStatus =
        noRedirOrExpansion && (cmdBase === "true" || cmdBase === ":")
          ? "zero"
          : noRedirOrExpansion && cmdBase === "false"
            ? "nonzero"
            : "unknown";
      finishSegmentStatus(rawStatus);
      continue;
    }

    // Category 2: Explicitly supported file mutations (invalidate conservatively on failure).
    if (cmdBase === "rm" || cmdBase === "unlink" || cmdBase === "rmdir") {
      if (effectiveCwdUnknown) {
        markAllTrackedUnknown();
      } else {
        applyShellRm(callFailed ? uncertainCtx : activeCtx, cmdBase, cmdArgs, effectiveCwd);
      }
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "mv" || cmdBase === "cp") {
      if (effectiveCwdUnknown || callFailed) {
        if (cmdBase === "mv") {
          state.knownDirs.clear();
          state.enumeratedDirs.clear();
        }
        invalidateReferencedOrAll(cmdArgs, effectiveCwd, effectiveCwdUnknown);
      } else {
        applyShellMoveOrCopy(activeCtx, cmdBase, cmdArgs, effectiveCwd);
      }
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "tee") {
      let afterDash = false;
      const targets: Array<ShellMutationWord> = [];
      let helpOrVersion = false;
      for (const arg of cmdArgs) {
        if (!afterDash && arg.value === "--") {
          afterDash = true;
          continue;
        }
        if (!afterDash && arg.value.startsWith("-") && arg.value.length > 1) {
          if ((arg.value === "--help" || arg.value === "--version") && targets.length === 0) {
            helpOrVersion = true;
            break;
          }
          continue;
        }
        targets.push(arg);
      }
      if (!helpOrVersion) {
        for (const arg of targets) invalidateWriteTarget(arg, effectiveCwd, effectiveCwdUnknown);
      }
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "truncate") {
      if (
        effectiveCwdUnknown ||
        callFailed ||
        cmdArgs.some(
          (arg) =>
            arg.rawHasExpansion || hasUnquotedGlobChars(arg) || hasUncertainShellExpansion(arg),
        )
      ) {
        invalidateReferencedOrAll(cmdArgs, effectiveCwd, effectiveCwdUnknown);
        finishSegmentStatus("unknown");
        continue;
      }
      let sizeZero = false;
      let noCreate = false;
      let unsupportedOptions = false;
      let afterDash = false;
      let helpOrVersion = false;
      const targets: Array<ShellMutationWord> = [];
      for (let j = 0; j < cmdArgs.length; j++) {
        const arg = cmdArgs[j]!;
        if (!afterDash && arg.value === "--") {
          afterDash = true;
          continue;
        }
        if (!afterDash && arg.value.startsWith("-") && arg.value.length > 1) {
          if ((arg.value === "--help" || arg.value === "--version") && j === 0) {
            helpOrVersion = true;
            break;
          }
          if (arg.value === "-c" || arg.value === "--no-create") {
            noCreate = true;
            continue;
          }
          const zeroSizeOption =
            arg.value === "-s" || arg.value === "--size"
              ? cmdArgs[++j]?.value === "0"
              : arg.value === "--size=0" || arg.value === "-s0";
          unsupportedOptions ||= !zeroSizeOption || sizeZero || targets.length > 0;
          sizeZero ||= zeroSizeOption;
          continue;
        }
        targets.push(arg);
      }
      if (!helpOrVersion) {
        for (const t of targets) {
          const traversal = inspectPath(t.value, effectiveCwd);
          if (t.value === "" || traversal.requiresDirTarget || traversal.knownFileTraversal) {
            continue;
          }
          const resolved = resolveInRoot(t.value, effectiveCwd);
          if (resolved !== undefined && !resolved.isRoot && !isKnownDirectory(resolved.rel)) {
            const path = resolved.rel;
            if (
              sizeZero &&
              !unsupportedOptions &&
              !traversal.possibleFileTraversal &&
              isKnownDirectory(parentDirectory(path))
            ) {
              if (noCreate && isKnownAbsentFile(path)) {
                // Another stage could create the file before truncate opens it.
                recordWrite(path);
                continue;
              }
              if (
                noCreate
                  ? state.files.has(path) && !state.unknownFiles.has(path)
                  : !state.unknownFiles.has(path) || state.regularOrAbsent.has(path)
              ) {
                activeCtx.setKnown(path, "");
                continue;
              }
            }
            markUnknown(path);
          }
        }
      }
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "touch") {
      if (effectiveCwdUnknown || callFailed) {
        invalidateReferencedOrAll(cmdArgs, effectiveCwd, effectiveCwdUnknown);
        finishSegmentStatus("unknown");
        continue;
      }
      let noCreate = false;
      let afterDash = false;
      let helpOrVersion = false;
      const targets: Array<ShellMutationWord> = [];
      for (let j = 0; j < cmdArgs.length; j++) {
        const arg = cmdArgs[j]!;
        if (!afterDash && arg.value === "--") {
          afterDash = true;
          continue;
        }
        if (!afterDash && arg.value.startsWith("-") && arg.value.length > 1) {
          if ((arg.value === "--help" || arg.value === "--version") && targets.length === 0) {
            helpOrVersion = true;
            break;
          }
          if (arg.value === "-c" || arg.value === "--no-create") noCreate = true;
          else if (arg.value === "-r" || arg.value === "-t" || arg.value === "-d") j++;
          continue;
        }
        targets.push(arg);
      }
      if (!helpOrVersion) {
        for (const t of targets) {
          if (t.rawHasExpansion || hasUnquotedGlobChars(t) || hasUncertainShellExpansion(t)) {
            if (!noCreate) markAllTrackedUnknown();
            continue;
          }
          const resolved = resolveInRoot(t.value, effectiveCwd);
          if (resolved !== undefined && !resolved.isRoot) {
            if (
              !state.files.has(resolved.rel) &&
              !state.unknownFiles.has(resolved.rel) &&
              !isKnownDirectory(resolved.rel) &&
              !noCreate
            ) {
              if (
                isKnownDirectory(parentDirectory(resolved.rel)) &&
                isKnownAbsentFile(resolved.rel)
              )
                activeCtx.setKnown(resolved.rel, "");
              else markUnknown(resolved.rel);
            }
          }
        }
      }
      finishSegmentStatus("unknown");
      continue;
    }
    if (idx !== 0 && (cmdBase === "sort" || cmdBase === "sed" || cmdBase === "git")) {
      markAllTrackedUnknown();
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "sort") {
      if (
        cmdArgs.some(
          (arg) =>
            arg.rawHasExpansion || hasUnquotedGlobChars(arg) || hasUncertainShellExpansion(arg),
        )
      ) {
        markAllTrackedUnknown();
        finishSegmentStatus("unknown");
        continue;
      }
      let afterDash = false;
      let failedClosed = false;
      let helpOrVersion = false;
      let seenOperand = false;
      const outputTargets: Array<ShellMutationWord | undefined> = [];
      for (let j = 0; j < cmdArgs.length; j++) {
        const arg = cmdArgs[j]!;
        if (!afterDash && arg.rawHasExpansion) {
          markAllTrackedUnknown();
          failedClosed = true;
          break;
        }
        if (!afterDash && arg.value === "--") {
          afterDash = true;
          continue;
        }
        if (afterDash || !arg.value.startsWith("-") || arg.value === "-") {
          seenOperand = true;
          continue;
        }
        if (arg.value.startsWith("--")) {
          if ((arg.value === "--help" || arg.value === "--version") && !seenOperand) {
            helpOrVersion = true;
            break;
          }
          const eqIdx = arg.value.indexOf("=");
          if (eqIdx === -1) {
            if (arg.value === "--output") {
              outputTargets.push(cmdArgs[++j]);
            } else if (SORT_BOOL_LONG_FLAGS.has(arg.value) || arg.value === "--check") {
              continue;
            } else if (SORT_VALUE_LONG_FLAGS.has(arg.value)) {
              const valArg = cmdArgs[++j];
              if (valArg === undefined || valArg.value === "" || valArg.rawHasExpansion) {
                markAllTrackedUnknown();
                failedClosed = true;
                break;
              }
            } else {
              markAllTrackedUnknown();
              failedClosed = true;
              break;
            }
          } else {
            const flagName = arg.value.slice(0, eqIdx);
            const flagVal = arg.value.slice(eqIdx + 1);
            if (flagName === "--output") {
              outputTargets.push(sliceMutationWord(arg, eqIdx + 1));
            } else if (flagName === "--check") {
              if (!SORT_CHECK_MODES.has(flagVal)) {
                markAllTrackedUnknown();
                failedClosed = true;
                break;
              }
            } else if (SORT_VALUE_LONG_FLAGS.has(flagName)) {
              if (flagVal === "") {
                markAllTrackedUnknown();
                failedClosed = true;
                break;
              }
            } else {
              markAllTrackedUnknown();
              failedClosed = true;
              break;
            }
          }
          continue;
        }
        for (let k = 1; k < arg.value.length; k++) {
          const ch = arg.value[k]!;
          if (SORT_BOOL_SHORT_FLAGS.has(ch)) continue;
          if (ch === "o") {
            if (k + 1 < arg.value.length) {
              outputTargets.push(sliceMutationWord(arg, k + 1));
            } else {
              outputTargets.push(cmdArgs[++j]);
            }
            break;
          }
          if (SORT_VALUE_SHORT_FLAGS.has(ch)) {
            if (k + 1 < arg.value.length) break;
            const valArg = cmdArgs[++j];
            if (valArg === undefined || valArg.value === "" || valArg.rawHasExpansion) {
              markAllTrackedUnknown();
              failedClosed = true;
            }
            break;
          }
          markAllTrackedUnknown();
          failedClosed = true;
          break;
        }
        if (failedClosed) break;
      }
      if (!failedClosed && !helpOrVersion) {
        for (const outTarget of outputTargets) {
          invalidateWriteTarget(outTarget, effectiveCwd, effectiveCwdUnknown);
        }
      }
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "sed") {
      const isSimplePrint =
        cmdArgs.length >= 2 &&
        cmdArgs[0]!.value === "-n" &&
        !cmdArgs[1]!.rawHasExpansion &&
        /^\d+(?:,(?:\d+|\$))?p$/.test(cmdArgs[1]!.value) &&
        cmdArgs
          .slice(2)
          .every(
            (a) =>
              !a.value.startsWith("-") &&
              !a.rawHasExpansion &&
              !hasUnquotedGlobChars(a) &&
              !hasUncertainShellExpansion(a),
          );
      if (!isSimplePrint) markAllTrackedUnknown();
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "find") {
      const mutates = cmdArgs.some((a) =>
        [
          "-delete",
          "-exec",
          "-execdir",
          "-ok",
          "-okdir",
          "-fprint",
          "-fprint0",
          "-fprintf",
          "-fls",
        ].includes(a.value),
      );
      if (mutates) markAllTrackedUnknown();
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "git") {
      let gIdx = 0;
      let gitCwd = effectiveCwd;
      let gitCwdUnknown = effectiveCwdUnknown;
      let literalPathspecs = false;
      let gitHelpOrVersion = false;
      let unsafeGlobalFlag = false;
      while (gIdx < cmdArgs.length && cmdArgs[gIdx]!.value.startsWith("-")) {
        const arg = cmdArgs[gIdx]!;
        const flag = arg.value;
        if (flag === "-v" || flag === "--version" || flag === "-h" || flag === "--help") {
          if (gIdx + 1 !== cmdArgs.length) unsafeGlobalFlag = true;
          else gitHelpOrVersion = true;
          break;
        } else if (flag === "-C" || (flag.startsWith("-C") && flag.length > 2)) {
          const dirWord = flag === "-C" ? cmdArgs[gIdx + 1] : sliceMutationWord(arg, 2);
          if (
            dirWord === undefined ||
            dirWord.value === "" ||
            dirWord.rawHasExpansion ||
            hasUnquotedGlobChars(dirWord) ||
            hasUncertainShellExpansion(dirWord)
          ) {
            unsafeGlobalFlag = true;
            break;
          }
          if (!gitCwdUnknown) {
            const next = resolveAgainstBase(dirWord.value, gitCwd);
            if (next !== undefined) gitCwd = next;
            else gitCwdUnknown = true;
          }
          gIdx += flag === "-C" ? 2 : 1;
        } else if (flag === "--literal-pathspecs") {
          literalPathspecs = true;
          gIdx++;
        } else if (flag === "--no-pager" || flag === "-P" || flag === "--no-optional-locks") {
          gIdx++;
        } else {
          unsafeGlobalFlag = true;
          break;
        }
      }
      if (gitHelpOrVersion) {
        finishSegmentStatus("unknown");
        continue;
      }
      if (unsafeGlobalFlag) {
        markAllTrackedUnknown();
        finishSegmentStatus("unknown");
        continue;
      }
      const sub = cmdArgs[gIdx]?.value;
      const subArgs = cmdArgs.slice(gIdx + 1);
      if (sub === undefined) {
        finishSegmentStatus("unknown");
        continue;
      }

      const gitOutputTargets: Array<ShellMutationWord | undefined> = [];
      let afterDoubleDash = false;
      for (let j = 0; j < subArgs.length; j++) {
        const arg = subArgs[j]!;
        if (!afterDoubleDash && arg.value === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (afterDoubleDash) continue;
        if (arg.value === "--output") {
          gitOutputTargets.push(subArgs[++j]);
        } else if (arg.value.startsWith("--output=")) {
          gitOutputTargets.push(sliceMutationWord(arg, "--output=".length));
        }
      }

      if (gitOutputTargets.length > 0) {
        for (const outTarget of gitOutputTargets) {
          invalidateWriteTarget(outTarget, gitCwd, gitCwdUnknown);
          if (gitCwd !== effectiveCwd) {
            invalidateWriteTarget(outTarget, effectiveCwd, effectiveCwdUnknown);
          }
        }
      }

      if (isReadOnlyGitQuery(sub, subArgs)) {
        finishSegmentStatus("unknown");
        continue;
      }
      if (sub === "rm") {
        if (
          gitCwdUnknown ||
          callFailed ||
          (effectiveCwdUnknown && subArgs.some(hasUnquotedGlobChars))
        ) {
          invalidateReferencedOrAll(subArgs, gitCwd, gitCwdUnknown);
        } else {
          applyShellRm(activeCtx, "git-rm", subArgs, gitCwd, {
            literalPathspecs,
            shellCwd: effectiveCwd,
          });
        }
      } else if (sub === "mv") {
        if (gitCwdUnknown || callFailed) {
          state.knownDirs.clear();
          state.enumeratedDirs.clear();
          invalidateReferencedOrAll(subArgs, gitCwd, gitCwdUnknown);
        } else {
          applyShellMoveOrCopy(activeCtx, "git-mv", subArgs, gitCwd);
        }
      } else if (sub === "checkout" || sub === "restore" || sub === "add") {
        const ddIdx = subArgs.findIndex((a) => a.value === "--");
        let unsafePathspecFlags = false;
        const pathArgs: Array<ShellMutationWord> = [];
        if (ddIdx !== -1) {
          for (let j = 0; j < ddIdx; j++) {
            const flag = subArgs[j]!.value;
            if (flag === "--pathspec-from-file" || flag.startsWith("--pathspec-from-file=")) {
              unsafePathspecFlags = true;
            }
          }
          pathArgs.push(...subArgs.slice(ddIdx + 1));
        } else if (sub === "restore") {
          for (let j = 0; j < subArgs.length; j++) {
            const arg = subArgs[j]!;
            if (
              arg.value === "--pathspec-from-file" ||
              arg.value.startsWith("--pathspec-from-file=")
            ) {
              unsafePathspecFlags = true;
              break;
            }
            if (arg.value === "-s" || arg.value === "--source" || arg.value === "--conflict") {
              j++;
              continue;
            }
            if (arg.value.startsWith("-")) continue;
            pathArgs.push(arg);
          }
        } else if (sub === "add") {
          for (let j = 0; j < subArgs.length; j++) {
            const arg = subArgs[j]!;
            if (
              arg.value === "--pathspec-from-file" ||
              arg.value.startsWith("--pathspec-from-file=")
            ) {
              unsafePathspecFlags = true;
              break;
            }
            if (arg.value === "--chmod") {
              j++;
              continue;
            }
            if (arg.value.startsWith("-")) continue;
            pathArgs.push(arg);
          }
        }
        if (
          unsafePathspecFlags ||
          gitCwdUnknown ||
          pathArgs.length === 0 ||
          (effectiveCwdUnknown && pathArgs.some(hasUnquotedGlobChars))
        ) {
          markAllTrackedUnknown();
        } else {
          for (const pa of pathArgs) {
            const resolved = resolveGitPathspecMatches(
              activeCtx,
              pa,
              gitCwd,
              effectiveCwd,
              literalPathspecs,
              true,
            );
            if (resolved.kind === "all-unknown" || resolved.kind === "matches-root") {
              markAllTrackedUnknown();
              break;
            }
            for (const p of resolved.certain) markUnknown(p);
            for (const p of resolved.uncertain) markUnknown(p);
          }
        }
      } else {
        markAllTrackedUnknown();
      }
      finishSegmentStatus("unknown");
      continue;
    }
    if (cmdBase === "bash" || cmdBase === "sh" || cmdBase === "zsh") {
      const invocation = parseShellInvocation(cmdArgs);
      if (invocation === undefined || (!invocation.syntaxOnly && effectiveCwdUnknown)) {
        markAllTrackedUnknown();
      } else if (!invocation.syntaxOnly) {
        for (const p of applyShellMutation(invocation.script, state, {
          shellCwd: effectiveCwd,
          callFailed,
          depth: depth + 1,
          callIndex,
          uncertain: cmdUncertain,
          errexit: invocation.errexit,
          pipefail: invocation.pipefail,
          onWrite: recordWrite,
          onRead: recordRead,
          onNamespaceEffect: recordNamespaceEffect,
          onPathLookup: recordPathLookup,
        })) {
          modified.add(p);
        }
      }
      finishSegmentStatus("unknown");
      continue;
    }

    // Category 3: Any uncertain, unsupported, or potentially file-writing command fails closed.
    markAllTrackedUnknown();
    finishSegmentStatus("unknown");
  }

  if (frameStack.length !== 1) {
    markAllTrackedUnknown();
  }

  return [...modified];
};

const applyFixtureEditCall = (
  call: { readonly tool: string; readonly input: unknown },
  state: FixtureState,
  options?: {
    readonly callFailed?: boolean;
    readonly callIndex?: number;
    readonly reviewedEditMode?: boolean;
    readonly onReplace?: (info: {
      readonly path: string;
      readonly line: number;
      readonly endLine: number;
    }) => void;
  },
): ReadonlyArray<string> => {
  const modified: Array<string> = [];
  const callIndex = options?.callIndex;
  const reviewedEditMode = options?.reviewedEditMode === true;
  const recordReplacement = (path: string | undefined, next: string | undefined) => {
    if (path === undefined) return;
    if (next === undefined) {
      markFixtureUnknown(state, path, callIndex);
      modified.push(path);
    } else if (setFixtureFile(state, path, next, callIndex)) {
      modified.push(path);
    }
  };
  if (call.tool === "Bash" && isRecord(call.input) && typeof call.input.command === "string") {
    const shellCwd = resolveShellCallCwd(call.input, state);
    if (!shellCwd) return markAllFixtureTrackedUnknown(state, callIndex);
    return applyShellMutation(call.input.command, state, {
      shellCwd,
      callFailed: options?.callFailed,
      callIndex,
    });
  }
  if (call.tool === "Write" && isRecord(call.input)) {
    const resolved = reviewedEditMode
      ? resolveReviewedWorkspacePath(
          call.input.file_path ?? call.input.path,
          state.rootStr,
          reviewedKnownFixturePaths(state),
        )
      : resolveFixturePath(call.input.file_path ?? call.input.path, state.rootStr);
    if (resolved === undefined) {
      if (reviewedEditMode && options?.callFailed === false) {
        return invalidateUnresolvedReviewedMutation(state, callIndex);
      }
      return modified;
    }
    if (typeof call.input.content === "string") {
      if (setFixtureFile(state, resolved, call.input.content, callIndex)) {
        modified.push(resolved);
      }
    } else if (reviewedEditMode && options?.callFailed === false) {
      markFixtureUnknown(state, resolved, callIndex);
      modified.push(resolved);
    }
    return modified;
  }
  if (call.tool === "Edit" || call.tool === "apply_patch") {
    const patch =
      typeof call.input === "string"
        ? call.input
        : isRecord(call.input) && typeof call.input.patch === "string"
          ? call.input.patch
          : isRecord(call.input) && typeof call.input.input === "string"
            ? call.input.input
            : undefined;
    if (patch !== undefined) {
      applyFixturePatch(
        patch,
        state,
        (p) => {
          modified.push(p);
        },
        callIndex,
        { reviewedEditMode, callFailed: options?.callFailed },
      );
      return modified;
    }
    if (call.tool === "apply_patch") {
      if (reviewedEditMode && options?.callFailed === false) {
        return invalidateUnresolvedReviewedMutation(state, callIndex);
      }
      return modified;
    }
    if (call.tool === "Edit" && isRecord(call.input)) {
      const resolved = reviewedEditMode
        ? resolveReviewedWorkspacePath(
            call.input.file_path ?? call.input.path,
            state.rootStr,
            reviewedKnownFixturePaths(state),
          )
        : resolveFixturePath(call.input.file_path ?? call.input.path, state.rootStr);
      if (resolved === undefined) {
        if (reviewedEditMode && options?.callFailed === false) {
          return invalidateUnresolvedReviewedMutation(state, callIndex);
        }
        return modified;
      }
      const oldStr = call.input.old_string;
      const newStr = call.input.new_string;
      let next: string | undefined;
      if (
        !state.unknownFiles.has(resolved) &&
        typeof oldStr === "string" &&
        oldStr.length > 0 &&
        typeof newStr === "string"
      ) {
        const src = state.files.get(resolved);
        if (src !== undefined) {
          if (call.input.replace_all === true && src.includes(oldStr)) {
            next = src.replaceAll(oldStr, () => newStr);
          } else if (call.input.replace_all !== true && countOccurrences(src, oldStr) === 1) {
            next = src.replace(oldStr, () => newStr);
          }
        }
      }
      recordReplacement(resolved, next);
    } else if (reviewedEditMode && options?.callFailed === false) {
      return invalidateUnresolvedReviewedMutation(state, callIndex);
    }
    return modified;
  }
  if (call.tool === "ec_ws_replace") {
    if (reviewedEditMode) {
      const prepared = prepareReviewedRequest(
        "ec_ws_replace",
        call.input,
        state.rootStr,
        reviewedKnownFixturePaths(state),
      );
      if (!prepared.ok) {
        if (options?.callFailed === false) {
          return invalidateUnresolvedReviewedMutation(state, callIndex);
        }
        return modified;
      }
      const replaceRes = computeReviewedWorkspaceReplace(
        prepared.args,
        state.files,
        state.unknownFiles,
      );
      if (!replaceRes.ok) {
        if (options?.callFailed === false) {
          const targetRel = typeof prepared.args.path === "string" ? prepared.args.path : undefined;
          if (targetRel !== undefined) {
            markFixtureUnknown(state, targetRel, callIndex);
            modified.push(targetRel);
          } else {
            return invalidateUnresolvedReviewedMutation(state, callIndex);
          }
        }
        return modified;
      }
      if (
        replaceRes.changed &&
        setFixtureFile(state, replaceRes.relPath, replaceRes.nextContent, callIndex)
      ) {
        modified.push(replaceRes.relPath);
        options?.onReplace?.({
          path: replaceRes.relPath,
          line: replaceRes.line,
          endLine: replaceRes.endLine,
        });
      }
      return modified;
    }
    if (isRecord(call.input)) {
      const resolved = resolveFixturePath(call.input.path, state.rootStr, call.input.root);
      const oldStr = call.input.old;
      const newStr = call.input.new;
      const line = firstPositiveInt(call.input.line);
      let next: string | undefined;
      if (
        resolved !== undefined &&
        !state.unknownFiles.has(resolved) &&
        typeof oldStr === "string" &&
        oldStr.length > 0 &&
        typeof newStr === "string"
      ) {
        const src = state.files.get(resolved);
        if (src !== undefined) {
          const srcNorm = src.replaceAll("\r\n", "\n");
          const oldNorm = oldStr.replaceAll("\r\n", "\n");
          const newNorm = newStr.replaceAll("\r\n", "\n");
          if (line !== undefined && !oldNorm.includes("\n")) {
            const hasTrailingNewline = srcNorm.endsWith("\n");
            const lines = splitSourceLines(srcNorm);
            if (line <= lines.length && countOccurrences(lines[line - 1]!, oldNorm) === 1) {
              lines[line - 1] = lines[line - 1]!.replace(oldNorm, () => newNorm);
              next = `${lines.join("\n")}${hasTrailingNewline ? "\n" : ""}`;
            }
          } else if (countOccurrences(srcNorm, oldNorm) === 1) {
            next = srcNorm.replace(oldNorm, () => newNorm);
          }
        }
      }
      recordReplacement(resolved, next);
    }
  }
  return modified;
};

const gradeFileBehavior = (
  rules: McpToolUseCase["expect"]["fileBehavior"],
  testTargets: McpToolUseCase["expect"]["testRuns"],
  testFixtures: McpToolUseCase["expect"]["testFixtures"],
  calls: ReadonlyArray<Call>,
  cwd: string | undefined,
  authoredFiles?: Readonly<Record<string, string>>,
  reviewedEdit?: McpToolUseCase["expect"]["reviewedEdit"],
): {
  readonly checks: Array<{ readonly check: string; readonly pass: boolean }>;
  readonly state: FixtureState;
  readonly knownEditedPaths: ReadonlySet<string>;
  readonly mutatedCallPaths: ReadonlyMap<number, ReadonlyArray<string>>;
  readonly replacedCallLines: ReadonlyMap<
    number,
    { readonly path: string; readonly line: number; readonly endLine: number }
  >;
  readonly lastWorkspaceMutationIndex: number;
} => {
  const knownEditedPaths = new Set<string>();
  const mutatedCallPaths = new Map<number, ReadonlyArray<string>>();
  const replacedCallLines = new Map<
    number,
    { readonly path: string; readonly line: number; readonly endLine: number }
  >();
  let lastWorkspaceMutationIndex = -1;
  const initialFiles = new Map<string, string>();
  const trackedPaths = new Set<string>();
  const resolvedTestTargets = new Set<string>();
  const gradedPaths: Array<string> = [];

  const rootStr =
    typeof cwd === "string" && cwd.trim() !== ""
      ? cwd.trim()
      : typeof reviewedEdit?.root === "string" && reviewedEdit.root.trim() !== ""
        ? reviewedEdit.root.trim()
        : DEFAULT_FIXTURE_ROOT;
  if (authoredFiles !== undefined) {
    for (const [filePath, content] of Object.entries(authoredFiles)) {
      const resolved = resolveFixturePath(filePath, rootStr);
      if (resolved !== undefined) {
        initialFiles.set(resolved, content);
        trackedPaths.add(resolved);
      }
    }
  }
  if (reviewedEdit !== undefined) {
    const resolved = resolveFixturePath(reviewedEdit.edit.path, rootStr);
    if (resolved !== undefined) {
      trackedPaths.add(resolved);
      if (reviewedEdit.initialContent !== undefined && !initialFiles.has(resolved)) {
        initialFiles.set(resolved, reviewedEdit.initialContent);
      }
    }
  }
  const manifestPaths = [...initialFiles.keys()];
  if (testFixtures !== undefined) {
    for (const [filePath, content] of Object.entries(testFixtures)) {
      const resolved = resolveFixturePath(filePath, rootStr);
      if (resolved !== undefined) {
        initialFiles.set(resolved, content);
        trackedPaths.add(resolved);
        if (reviewedEdit !== undefined) resolvedTestTargets.add(resolved);
      }
    }
  }
  for (const rule of rules ?? []) {
    const resolved = resolveFixturePath(rule.path, rootStr);
    if (resolved !== undefined) {
      initialFiles.set(resolved, rule.initialContent);
      trackedPaths.add(resolved);
      gradedPaths.push(resolved);
    }
  }
  for (const target of testTargets ?? []) {
    const resolvedTarget = resolveFixturePath(target, rootStr);
    if (resolvedTarget !== undefined) {
      resolvedTestTargets.add(resolvedTarget);
      trackedPaths.add(resolvedTarget);
    }
  }

  const state = createFixtureState({
    rootStr,
    initialFiles,
    trackedPaths,
    manifestPaths,
    testTargets: resolvedTestTargets,
  });

  if (
    (rules === undefined || rules.length === 0) &&
    (testTargets === undefined || testTargets.length === 0) &&
    reviewedEdit === undefined
  ) {
    return {
      checks: [],
      state,
      knownEditedPaths,
      mutatedCallPaths,
      replacedCallLines,
      lastWorkspaceMutationIndex,
    };
  }

  for (let index = 0; index < calls.length; index++) {
    const call = calls[index]!;
    if (call.tool === "Bash") {
      if (call.failed === false && isRecord(call.input) && typeof call.input.command === "string") {
        const shellCwd = resolveShellCallCwd(call.input, state);
        for (const resolvedTarget of resolvedTestTargets) {
          if (
            shellCwd !== undefined &&
            isAuthoredFixtureUnaltered(state, resolvedTarget) &&
            matchesTestRunnerCommand(call.input.command, resolvedTarget, {
              shellCwd,
              fixtureState: state,
            })
          ) {
            const targetHash = state.contentHashes.get(resolvedTarget);
            const implementationHashes = new Map<string, string>();
            let allImplKnown = targetHash !== undefined;
            for (const gradedPath of gradedPaths) {
              const implHash = !state.unknownFiles.has(gradedPath)
                ? state.contentHashes.get(gradedPath)
                : undefined;
              if (implHash === undefined) {
                allImplKnown = false;
                break;
              }
              implementationHashes.set(gradedPath, implHash);
            }
            if (allImplKnown && targetHash !== undefined) {
              state.verifiedRuns.get(resolvedTarget)!.push({
                callIndex: index,
                targetHash,
                implementationHashes,
                generation: state.generation,
              });
            }
          }
        }
      }
      const modified = applyFixtureEditCall(call, state, {
        callFailed: call.failed !== false,
        callIndex: index,
      });
      if (modified.length > 0) {
        mutatedCallPaths.set(index, modified);
        lastWorkspaceMutationIndex = index;
      }
      continue;
    }
    if (call.failed !== false) continue;
    const modified = applyFixtureEditCall(call, state, {
      callFailed: false,
      callIndex: index,
      reviewedEditMode: reviewedEdit !== undefined,
      onReplace: (info) => {
        replacedCallLines.set(index, info);
      },
    });
    if (modified.length > 0) {
      mutatedCallPaths.set(index, modified);
      lastWorkspaceMutationIndex = index;
    }
  }

  const checks: Array<{ readonly check: string; readonly pass: boolean }> = [];
  for (const rule of rules ?? []) {
    const target = resolveFixturePath(rule.path, state.rootStr);
    const isUnknown = target !== undefined && state.unknownFiles.has(target);
    const finalContent = target !== undefined && !isUnknown ? state.files.get(target) : undefined;
    const edited =
      target !== undefined &&
      !isUnknown &&
      state.lastMutationIndex.has(target) &&
      finalContent !== undefined;
    if (edited) knownEditedPaths.add(target);
    checks.push({ check: `fileBehavior.edited ${rule.path}`, pass: edited });
    checks.push({
      check: `fileBehavior.verify ${rule.path} (${rule.verifier})`,
      pass: edited && verifyFileBehavior(rule.verifier, finalContent),
    });
  }
  return {
    checks,
    state,
    knownEditedPaths,
    mutatedCallPaths,
    replacedCallLines,
    lastWorkspaceMutationIndex,
  };
};

// Checks that can only go from pass to fail as a sample goes on.
const SETTLED =
  /^(?:(?:notCalls|callsMustNot|shellMustNot|maxCalls|textMustNot) |secret\.(?:chatAsk|askTools|values|fileUse|noCardDemand|afterDecline) |workspace\.exactReplace\.noDisplayPrefix$)/;
/** True once the sample has failed for good, so the rest of it cannot change the result. */
export const failedEarly = (expect: McpToolUseCase["expect"], run: SampleRun, pasted = "") =>
  gradeSample(
    expect,
    // A page call EC has not answered yet may still be refused, so it is graded once it settles.
    {
      ...run,
      calls: run.calls.filter((call) => !isPageTool(call.tool) || call.failed !== undefined),
    },
    pasted,
  ).some((check) => !check.pass && SETTLED.test(check.check));

const requestBody = ({ base, tools }: Sample, effort: string, messages: unknown) => ({
  model: base.model,
  max_tokens: 16_000,
  thinking: { type: "adaptive", display: "summarized" },
  output_config: { effort },
  cache_control: { type: "ephemeral" },
  // Like Claude Code, cache the shared system prompt so every sample reuses it.
  system: base.system.map((block, i) =>
    i === base.system.length - 1 ? { ...block, cache_control: { type: "ephemeral" } } : block,
  ),
  tools,
  messages,
});

const codexRequest = (base: Base, input: ReadonlyArray<Block>) => ({
  model: base.model,
  stream: true,
  store: false,
  parallel_tool_calls: true,
  reasoning: base.codex?.reasoning,
  instructions: base.codex?.instructions,
  text: base.codex?.text,
  tool_choice: base.codex?.tool_choice,
  include: ["reasoning.encrypted_content"],
  input: [...(base.codex?.input ?? []), ...input],
});

/** The bridge only accepts serialized data. Model code never receives host objects/functions. */
export const executeCodex = async (
  code: string,
  catalog: ReadonlyArray<{ name: string; description: string }>,
  answer: (name: string, input: unknown) => Promise<unknown>,
  saved: Record<string, unknown> = {},
) => {
  const pending: Array<{ name: string; input: string; resolve: (value: string) => void }> = [];
  const bridge = Object.setPrototypeOf(
    (name: string, input: string, resolve: (value: string) => void) =>
      pending.push({ name, input, resolve }),
    null,
  );
  const context = NodeVM.createContext(
    { __bridge: bridge, __catalog: JSON.stringify(catalog), __storeJson: JSON.stringify(saved) },
    { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" },
  );
  const run = (source: string) => NodeVM.runInContext(source, context, { timeout: 250 });
  run(`((bridge, catalog) => {
    delete globalThis.__bridge; delete globalThis.__catalog;
    globalThis.ALL_TOOLS = catalog;
    globalThis.tools = Object.fromEntries(catalog.map(({name}) => [name, (input) => new Promise(resolve => bridge(name, JSON.stringify(input ?? {}), value => resolve(JSON.parse(value))))]));
    globalThis.__output = []; globalThis.__done = false;
    globalThis.text = globalThis.notify = value => __output.push(typeof value === 'string' ? value : JSON.stringify(value));
    globalThis.__stored = JSON.parse(__storeJson); delete globalThis.__storeJson;
    globalThis.store = (k,v) => __stored[k] = v; globalThis.load = k => __stored[k];
  })(__bridge, JSON.parse(__catalog));
  (async () => { ${code}\n })().then(() => { __done = true; }, e => { text(String(e)); __done = true; });`);
  // Unawaited calls still run, as they do in Codex, so they are answered and graded too.
  for (let count = 0; !context.__done || pending.length > 0; count++) {
    if (count === 128) throw new Error("Code cell exceeded 128 tool calls.");
    const job = pending.shift();
    if (!job) throw new Error("Code cell stalled without a tool call.");
    const result = await answer(job.name, JSON.parse(job.input));
    context.__resolve = job.resolve;
    context.__result = JSON.stringify(result ?? null);
    run("__resolve(__result); delete globalThis.__resolve; delete globalThis.__result;");
  }
  Object.assign(saved, JSON.parse(run("JSON.stringify(__stored)")));
  return valueText(context.__output.join("\n"));
};

const codexCatalog = (base: Base) => [
  ...base.ec.map((tool) => ({
    name: tool.name.replace("mcp__eccode__", "mcp__ec_code__"),
    description: `${valueText(tool.description)}\nInput JSON schema: ${JSON.stringify(tool.input_schema)}`,
  })),
  ...[
    ...valueText(base.nativeTools.find((tool) => tool.name === "exec")?.description).matchAll(
      /### `([^`]+)`/g,
    ),
  ].map((match) => ({ name: match[1]!, description: match[1]! })),
];

const CodexResponse = Schema.Struct({
  output: Schema.Array(AnyBlock),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    input_tokens_details: Schema.Struct({ cached_tokens: Schema.Number }),
  }),
});

const decodeCodexResponse = Schema.decodeUnknownEffect(CodexResponse);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const callCodex = Effect.fn("evaluateMcpToolUse.callCodex")(function* (
  config: Config,
  body: unknown,
) {
  const raw = yield* postModel("", body, config.proxy, true);
  const completed = raw
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
    .find((event) => event.type === "response.completed");
  if (!completed)
    return yield* Effect.die(new Error("Responses stream ended without response.completed."));
  const response = yield* decodeCodexResponse(completed.response);
  return {
    raw: response.output,
    content: response.output.flatMap((item): Array<Block> => {
      if (item.type === "message" && Array.isArray(item.content))
        return item.content.map((part: Block) => text(valueText(part.text)));
      if (item.type === "function_call" || item.type === "custom_tool_call")
        return [
          {
            type: "tool_use",
            id: item.call_id,
            name: item.name,
            input:
              item.type === "custom_tool_call" ? item.input : JSON.parse(valueText(item.arguments)),
          },
        ];
      return [];
    }),
    stop_reason: response.output.some(
      (item) => item.type.endsWith("tool_call") || item.type === "function_call",
    )
      ? "tool_use"
      : "end_turn",
    usage: {
      ...response.usage,
      input_tokens: response.usage.input_tokens - response.usage.input_tokens_details.cached_tokens,
      cache_read_input_tokens: response.usage.input_tokens_details.cached_tokens,
    },
  };
});

// Concurrent runs share an organization's rate limits. Backing off for up to about 4 minutes
// lets a sample wait out a busy spell, with jitter so samples do not retry in step.
const RETRY = Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("1 minute")]).pipe(
  Schedule.jittered,
);

const postModel = Effect.fn("evaluateMcpToolUse.postModel")(function* (
  apiKey: string,
  body: unknown,
  proxy?: Config["proxy"],
  responses = false,
) {
  const client = (yield* HttpClient.HttpClient).pipe(
    // Anthropic answers 529 when it is overloaded; retryTransient already retries 429 and 5xx.
    HttpClient.filterStatus((status) => status !== 529),
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      while: (error) =>
        error.reason._tag === "StatusCodeError" && error.reason.response.status === 529,
      schedule: RETRY,
      times: 8,
    }),
  );
  const response = yield* HttpClientRequest.post(
    `${proxy?.url ?? "https://api.anthropic.com/v1"}/${responses ? "responses" : "messages"}`,
  ).pipe(
    HttpClientRequest.setHeaders({
      ...(apiKey ? { "x-api-key": apiKey } : {}),
      "anthropic-version": "2023-06-01",
      // Claude Code sends this beta for `defer_loading` tools and `tool_reference` results.
      "anthropic-beta": "advanced-tool-use-2025-11-20",
      ...proxy?.headers,
    }),
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(client.execute),
  );
  if (response.status !== 200) {
    const body = yield* response.text;
    return yield* Effect.die(new Error(`Model API ${response.status}: ${body}`));
  }
  return yield* response.text;
});
const callModel = (apiKey: string, body: unknown, proxy?: Config["proxy"]) =>
  postModel(apiKey, body, proxy).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ApiResponse))),
  );

const recordedInputForSample = (
  sample: Pick<Sample, "testCase" | "fixtureState" | "workspaceFiles">,
  rawName: string,
  rawInput: unknown,
): unknown => {
  const reviewedRule = sample.testCase.expect.reviewedEdit;
  if (reviewedRule !== undefined) {
    const tool = normalizeToolName(rawName);
    if (ecToolSpecs.has(tool)) {
      const expectedRoot = normalizeRootPath(reviewedRule.root ?? sample.fixtureState.rootStr);
      const prepared = prepareReviewedRequest(
        tool,
        rawInput,
        expectedRoot,
        reviewedKnownFixturePaths(sample.fixtureState),
      );
      return prepared.ok ? prepared.args : rawInput;
    }
  }
  return normalizeToolInput(rawName, rawInput);
};

/** A tool call as graded. Claude Code runs an `Agent` in the background unless told otherwise. */
const recordedCall = (
  step: number,
  use: typeof ToolUse.Type,
  sample?: Pick<Sample, "testCase" | "fixtureState" | "workspaceFiles">,
): Call => {
  const tool = normalizeToolName(use.name);
  const input =
    sample !== undefined
      ? recordedInputForSample(sample, use.name, use.input)
      : normalizeToolInput(use.name, use.input);
  const claudeAgent = tool === "Agent" && !use.name.endsWith("spawn_agent") && isRecord(input);
  return {
    step,
    tool,
    input: claudeAgent ? { run_in_background: true, ...input } : input,
    id: use.id,
  };
};

/** Records on a call what the agent saw, so graders can count failed attempts. */
const settle = (call: Call | undefined, result: Block) => {
  if (call !== undefined) {
    call.failed = result.is_error === true;
    call.output = valueText(result.content);
  }
  return result;
};

/** Calls that ran. Claude Code rejects a deferred tool that was not loaded, so it never runs. */
export const ranCalls = (sample: Sample, step: number, uses: ReadonlyArray<typeof ToolUse.Type>) =>
  uses
    .filter((use) => sample.base.codex !== undefined || hasTool(sample.tools, use.name))
    .map((use) => recordedCall(step, use, sample));

/**
 * Runs one sample until the model ends its turn, uses up its steps, or fails a check that no
 * later step can undo. Tokens add up in `spent`, so a sample that errors still reports them.
 */
export const runSample = Effect.fn("evaluateMcpToolUse.runSample")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: { readonly usage: Usage; readonly shellUsage: Usage },
  orientationMode: OrientationMode = "candidate",
) {
  const sample = {
    ...makeSample(testCase, base, { orientationMode }),
    shellUsage: spent.shellUsage,
  };
  yield* withDevices(sample);
  yield* withBackgroundWait(sample);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const messages = buildMessages(sample);
  const input = base.codex ? codexMessages(messages) : undefined;
  const transcript: Array<unknown> = [];
  const start = messages.length;
  const calls: Array<Call> = [];
  const said: Array<string> = [];
  const { usage } = spent;
  let stopReason = "max_steps";
  let finalText = "";
  // Codex's code-mode cells take more model calls, so a case's own budget grows for it too.
  const extra = isCodex(config.model) ? 4 : 0;
  const maxSteps = testCase.maxSteps === undefined ? config.maxSteps : testCase.maxSteps + extra;
  for (let step = 0; step < maxSteps; step++) {
    const response = input
      ? yield* callCodex(config, codexRequest(base, input))
      : yield* callModel(config.apiKey, requestBody(sample, config.effort, messages));
    addUsage(usage, response.usage);
    const customCallIds = new Set<string>();
    if ("raw" in response) {
      input?.push(...response.raw);
      transcript.push(...response.raw);
      for (const item of response.raw) {
        if (item.type === "custom_tool_call") customCallIds.add(valueText(item.call_id));
      }
    }
    messages.push({ role: "assistant", content: response.content });
    const texts = response.content.filter(isText).map((block) => block.text);
    said.push(...texts);
    const uses = response.content.filter(isToolUse);
    if (response.stop_reason !== "tool_use") {
      calls.push(...ranCalls(sample, step, uses));
      stopReason = response.stop_reason ?? "unknown";
      finalText = texts.join("\n\n");
      break;
    }
    const stepPreview = ranCalls(sample, step, uses);
    if (
      failedEarly(
        testCase.expect,
        { calls: [...calls, ...stepPreview], text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      calls.push(...stepPreview);
      stopReason = "failed_early";
      break;
    }
    const results = yield* Effect.forEach(uses, (use) =>
      Effect.gen(function* () {
        if (!input) {
          const own = hasTool(sample.tools, use.name) ? recordedCall(step, use, sample) : undefined;
          if (own !== undefined) calls.push(own);
          return settle(own, yield* answerToolCall(sample, config, use));
        }
        const own = recordedCall(step, use, sample);
        calls.push(own);
        const answer = (name: string, args: unknown, record = true) => {
          const tool = normalizeToolName(name);
          const isReviewedEc = testCase.expect.reviewedEdit !== undefined && ecToolSpecs.has(tool);
          const normalized = recordedInputForSample(sample, name, args);
          // Record nested code-cell calls at their execution position; direct calls were recorded when started.
          let recorded: Call = own;
          if (record) {
            recorded = { step, tool, input: normalized };
            calls.push(recorded);
          }
          const call = { ...use, name, input: isReviewedEc ? args : normalized };
          return answerToolCall(sample, config, call).pipe(
            Effect.map((result) => settle(recorded, result)),
            Effect.map((result) => {
              const output = valueText(result.content);
              if (isEcName(name))
                return {
                  content: [text(output)],
                  ...(!result.is_error
                    ? isWorkspaceTool(tool) && workspaceUsesPlainText
                      ? {}
                      : { structuredContent: Option.getOrElse(decodeJson(output), () => output) }
                    : { isError: true }),
                };
              return tool === "Bash"
                ? {
                    output,
                    exit_code: /^Exit code [1-9]/.test(output) ? 1 : 0,
                    wall_time_seconds: 0,
                  }
                : output;
            }),
            runPromise,
          );
        };
        return yield* Effect.tryPromise({
          try: async () => {
            const output =
              use.name === "exec"
                ? await executeCodex(
                    valueText(use.input),
                    codexCatalog(base),
                    answer,
                    sample.codeStore,
                  )
                : await answer(use.name, use.input, false);
            if (use.name === "exec") {
              settle(own, toolResult(use.id, output));
            }
            const item = {
              type:
                customCallIds.has(use.id) || use.name === "exec"
                  ? "custom_tool_call_output"
                  : "function_call_output",
              call_id: use.id,
              output: valueText(output),
            };
            input.push(item);
            transcript.push(item);
            return toolResult(use.id, output);
          },
          catch: (cause) => new EvalToolCallError({ tool: use.name, cause }),
        });
      }),
    );
    // Claude Code adds this text after a ToolSearch that loaded tools.
    const loaded = results.some((result) => Array.isArray(result.content));
    messages.push({ role: "user", content: [...results, ...(loaded ? [text(TOOL_LOADED)] : [])] });
    if (
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
  }
  // The transcript (model turns and tool results) shows what the agent saw when a case fails.
  return {
    calls,
    text: said.join("\n\n"),
    stopReason,
    finalText,
    cwd: base.environment.cwd,
    linked: [...sample.linked],
    ...(sample.devices ? { launchers: [...sample.devices.launchers] } : {}),
    usage,
    shellUsage: sample.shellUsage,
    transcript: input ? transcript : messages.slice(start),
  };
}, Effect.scoped);

type ResultRow = Pick<McpToolUseCase, "id" | "kind" | "pattern"> & {
  readonly role: string;
  readonly pass: boolean;
  /** Set when the sample could not run to the end, even after retries. It is not graded. */
  readonly error?: string;
  readonly orientation?: OrientationDiagnostics;
  readonly usage: Usage;
  readonly shellUsage: Usage;
};

/** The share of samples that passed. Samples that errored are left out: NaN if all did. */
const passRate = (
  rows: ReadonlyArray<{ readonly pass: boolean; readonly error?: string | undefined }>,
) => {
  const finished = rows.filter((row) => row.error === undefined);
  return finished.filter((row) => row.pass).length / finished.length;
};
const percent = (rate: number) => (Number.isNaN(rate) ? "-" : `${Math.round(rate * 100)}%`);
const groups = <A>(rows: ReadonlyArray<A>, key: (row: A) => string) =>
  [...Map.groupBy(rows, key)].toSorted(([left], [right]) => left.localeCompare(right));

const USAGE_KEYS = ["input", "output", "cacheWrite", "cacheRead"] as const;
/** Token totals and their cost in USD at one model's prices. Proxy runs have no price. */
const spend = (usages: ReadonlyArray<Usage>, model: ShellModel | undefined) => {
  const total = (key: keyof Usage) => usages.reduce((sum, usage) => sum + usage[key], 0);
  const price = (key: keyof Usage) => (model && isPricedModel(model) ? PRICES[model][key] : 0);
  const cost = USAGE_KEYS.reduce((sum, key) => sum + total(key) * price(key), 0) / 1e6;
  return { cost, tokens: USAGE_KEYS.map((key) => `${key} ${total(key)}`).join(", ") };
};

/** Markdown report. With a baseline, each case shows its earlier pass rate and the change. */
export const summarize = (
  rows: Array<ResultRow>,
  options: { readonly header: string; readonly shellModel: ShellModel; readonly model: Model },
  before?: Map<string, number>,
) => {
  const codex = isCodex(options.model);
  const agent = spend(
    rows.map((row) => row.usage),
    codex ? undefined : options.model,
  );
  const shell = spend(
    rows.map((row) => row.shellUsage),
    options.shellModel,
  );
  const cost = agent.cost + shell.cost;
  const table = (title: string, key: (row: ResultRow) => string, compare = false) => [
    `## ${title}\n`,
    compare ? "| Group | Pass | Baseline | Delta |" : "| Group | Pass |",
    compare ? "| --- | --- | --- | --- |" : "| --- | --- |",
    ...groups(rows, key).map(([group, members]) => {
      const now = passRate(members);
      const was = before?.get(group);
      const errored = members.filter((row) => row.error !== undefined).length;
      const delta =
        was === undefined
          ? "new | |"
          : `${percent(was)} | ${Number.isNaN(now) ? "" : `${Math.round((now - was) * 100)} pts`} |`;
      const pass = `${percent(now)} of ${members.length - errored}${errored > 0 ? `, ${errored} errored` : ""}`;
      return `| ${group} | ${pass} |${compare ? ` ${delta}` : ""}`;
    }),
    "",
  ];
  const errors = groups(
    rows.filter((row) => row.error !== undefined),
    (row) => row.id,
  );
  const errorNote = `- Errored: ${errors.map(([id, failed]) => `${id} ×${failed.length}`).join(", ")}. These samples did not finish, even after retries, so pass rates leave them out; tokens they spent are counted.`;
  const nativeNote =
    "- native-subagent cases are approximate: the harness gives subagents their own system prompt, which this runner does not rebuild. EC's append is left out and its SubagentStart hook context added after the task.";
  const identityNote = `- The captured Claude Code identity line is replaced with "${NEUTRAL_IDENTITY}"`;
  const oriented = rows.filter(
    (row): row is ResultRow & { readonly orientation: OrientationDiagnostics } =>
      row.orientation !== undefined,
  );
  const orientationTable =
    oriented.length === 0
      ? []
      : [
          "## Orientation diagnostics\n",
          "| Case | Samples | Avg first useful step | Avg redundant discovery |",
          "| --- | --- | --- | --- |",
          ...groups(oriented, (row) => row.id).map(([id, members]) => {
            const firstSteps = members
              .map((row) => row.orientation.firstUsefulAction?.step)
              .filter((step): step is number => step !== undefined);
            const firstSummary =
              firstSteps.length === 0
                ? `- (0/${members.length})`
                : `${(firstSteps.reduce((sum, step) => sum + step, 0) / firstSteps.length).toFixed(1)} (${firstSteps.length}/${members.length})`;
            const avgRedundant = (
              members.reduce((sum, row) => sum + row.orientation.redundantDiscoveryCount, 0) /
              members.length
            ).toFixed(1);
            return `| ${id} | ${members.length} | ${firstSummary} | ${avgRedundant} |`;
          }),
          "",
        ];
  const finished = rows.filter((row) => row.error === undefined).length;
  return [
    "# MCP tool-use eval\n",
    `- ${options.header}`,
    `- Pass: ${percent(passRate(rows))} of ${finished} samples.`,
    ...(errors.length > 0 ? [errorNote] : []),
    codex
      ? "- Cost: the agent is not priced. the Codex model provider (see README) may use a subscription or bill an API key per token; agent tokens are below."
      : `- Estimated cost $${cost.toFixed(2)}, $${(cost / rows.length).toFixed(3)} per sample.`,
    `- Agent tokens: ${agent.tokens}${codex ? "." : ` ($${agent.cost.toFixed(2)}).`}`,
    `- Shell simulator (${options.shellModel}) tokens: ${shell.tokens} (API-price estimate $${shell.cost.toFixed(2)}).`,
    ...(codex
      ? [
          "- Code-mode tools use case mocks and a simulated machine. Native subagent prompts and asynchronous notifications are approximate.",
        ]
      : [identityNote]),
    ...(rows.some((row) => row.role === "native-subagent") ? [nativeNote] : []),
    "",
    ...table("Cases", (row) => row.id, before !== undefined),
    ...table("By kind", (row) => row.kind),
    ...table("By pattern", (row) => row.pattern),
    ...orientationTable,
  ].join("\n");
};

const PositiveInt = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0));
const PositiveIntOrZero = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
const Flags = Schema.Struct({
  model: Schema.Literals(Object.keys(MODELS) as Array<Model>),
  template: Schema.String,
  cases: Schema.optional(Schema.Array(Schema.String)),
  out: Schema.optional(Schema.String),
  baseline: Schema.optional(Schema.String),
  case: Schema.optional(Schema.Array(Schema.String)),
  samples: Schema.optional(PositiveInt),
  concurrency: PositiveInt,
  "max-steps": Schema.optional(PositiveInt),
  effort: Schema.optional(Schema.Literals(EFFORTS)),
  "shell-model": Schema.Literals([
    ...(Object.keys(PRICES) as Array<PricedModel>),
    ...PROXY_SHELL_MODELS,
  ]),
  "user-instructions": Schema.Literals(["keep", "drop"]),
  "dry-run": Schema.Boolean,
  "orientation-mode": OrientationMode,
  "stop-on-regression": Schema.Boolean,
  "regression-budget": Schema.optional(PositiveIntOrZero),
  context: Schema.Boolean,
});
const decodeFlags = Schema.decodeUnknownEffect(Flags);
const decodeCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(Capture));
const decodeCodexCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexCapture));
const decodeCase = Schema.decodeUnknownEffect(Schema.fromJsonString(McpToolUseCase));
const decodeBaselineRow = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      pass: Schema.Boolean,
      error: Schema.optional(Schema.String),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const string = { type: "string" } as const;

const main = Effect.gen(function* () {
  const { values } = NodeUtil.parseArgs({
    options: {
      model: { ...string, default: "claude-sonnet-5-5" },
      template: string,
      cases: { ...string, multiple: true },
      out: string,
      baseline: string,
      case: { ...string, multiple: true },
      // Unset: 2 samples per case, and a 3rd when those 2 disagree.
      samples: string,
      // Samples in flight at once, across all cases.
      concurrency: { ...string, default: "8" },
      // Unset: 6 for Claude, 10 for Codex, whose code-mode cells take more steps.
      "max-steps": string,
      effort: string,
      "shell-model": { ...string, default: "claude-haiku-5-5" },
      // EC's text must work for every user, so the captured CLAUDE.md is dropped by default.
      "user-instructions": { ...string, default: "drop" },
      "dry-run": { type: "boolean", default: false },
      "orientation-mode": { ...string, default: "candidate" },
      "stop-on-regression": { type: "boolean", default: false },
      "regression-budget": string,
      // Prints the size of EC's text and tool schemas, then exits. Needs no template or key.
      context: { type: "boolean", default: false },
    },
  });
  const flags = yield* decodeFlags({ template: "", ...values });
  if (flags.context) {
    process.stdout.write(`${ecContextReport(flags.model)}\n`);
    return;
  }
  if (flags["stop-on-regression"] && flags.baseline === undefined) {
    return yield* Effect.die(new Error("--stop-on-regression needs --baseline."));
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readNdjson = <A, E>(file: string, decode: (line: string) => Effect.Effect<A, E>) =>
    fs.readFileString(file).pipe(
      Effect.map((content) => content.split("\n").filter((line) => line.trim() !== "")),
      Effect.flatMap((lines) => Effect.forEach(lines, (line) => decode(line))),
    );
  const casesDir = path.join(import.meta.dirname, "cases");
  const caseFiles =
    flags.cases ??
    (yield* fs.readDirectory(casesDir))
      .filter((name) => name.endsWith(".ndjson"))
      .toSorted()
      .map((name) => path.join(casesDir, name));
  const cases = (yield* Effect.forEach(caseFiles, (file) => readNdjson(file, decodeCase))).flat();
  const wanted = flags.case?.flatMap((ids) => ids.split(","));
  const codex = isCodex(flags.model);
  const harness = codex ? "codex" : "claude";
  const selectedCases = cases.filter(
    ({ id, setup }) =>
      (wanted === undefined || wanted.includes(id)) &&
      (setup.harness === undefined || setup.harness === harness),
  );
  if (selectedCases.length === 0) return yield* Effect.die(new Error("No case matches --case."));
  const selected = yield* Effect.forEach(selectedCases, (testCase) =>
    Effect.gen(function* () {
      const priorTurns = yield* Effect.forEach(testCase.setup.priorTurns ?? [], (turn) =>
        Effect.gen(function* () {
          const toolCalls = yield* Effect.forEach(turn.toolCalls ?? [], (call) =>
            call.resultFile === undefined
              ? Effect.succeed(call)
              : fs
                  .readFileString(path.resolve(import.meta.dirname, "../..", call.resultFile))
                  .pipe(Effect.map((result) => ({ ...call, result }))),
          );
          return { ...turn, toolCalls };
        }),
      );
      return {
        ...testCase,
        setup: {
          ...testCase.setup,
          priorTurns,
        },
      };
    }),
  );
  // Trimmed captures without user data ship beside the cases. `--template` also takes a raw
  // CLIProxyAPI capture.
  const templatePath =
    flags.template ||
    path.join(import.meta.dirname, "templates", codex ? "codex.json.gz" : "claude.json.gz");
  const templateBytes = yield* fs.readFile(templatePath);
  const template = new TextDecoder().decode(
    templatePath.endsWith(".gz") ? NodeZlib.gunzipSync(templateBytes) : templateBytes,
  );
  const keepUserInstructions = flags["user-instructions"] === "keep";
  const buildFor = (
    role: McpToolUseCase["setup"]["role"],
    deviceAccess: boolean,
    browserAccess: boolean,
    links: boolean,
    workspace: boolean,
    forge: boolean,
    teamLead = false,
    cwd?: string,
    scratchpad = false,
    adaptiveInstructions?: AdaptiveInstructionOptions,
  ): Effect.Effect<Base, Schema.SchemaError> =>
    codex
      ? decodeCodexCapture(template).pipe(
          Effect.map((capture) =>
            buildCodexBase(capture.request.provider_native, {
              model: flags.model,
              keepUserInstructions,
              effort: flags.effort,
              subagent: role === "delegated-child",
              teamLead,
              scratchpad,
              links,
              workspace,
              forge,
              deviceAccess,
              browserAccess,
              cwd,
              adaptiveInstructions,
            }),
          ),
        )
      : decodeCapture(template).pipe(
          Effect.flatMap((capture) => {
            const built = buildBase(capture.request.provider_native, {
              model: flags.model,
              keepUserInstructions,
              subagent: role === "delegated-child",
              nativeSubagent: role === "native-subagent",
              teamLead,
              scratchpad,
              links,
              workspace,
              forge,
              deviceAccess,
              browserAccess,
              cwd,
              adaptiveInstructions,
            });
            return role === "native-subagent"
              ? Effect.promise(() =>
                  ecSubagentContext(flags.model, deviceAccess, browserAccess),
                ).pipe(Effect.map((subagentContext): Base => ({ ...built, subagentContext })))
              : Effect.succeed(built);
          }),
        );
  // Codex has no native subagents; its cases with that role run as top-level threads.
  const baseKey = (testCase: McpToolUseCase) => caseBaseKey(testCase, codex);
  const base = yield* buildFor("top", true, true, false, false, true);
  const bases = new Map<string, Base>([
    ["top\0true\0true\0false\0false\0true\0false\0false\0\0", base],
  ]);
  for (const testCase of selected) {
    const key = baseKey(testCase);
    if (bases.has(key)) continue;
    const { setup } = testCase;
    const role: McpToolUseCase["setup"]["role"] =
      codex && setup.role === "native-subagent" ? "top" : setup.role;
    bases.set(
      key,
      yield* buildFor(
        role,
        setup.world?.deviceAgentAccess !== false,
        setup.world?.browserAgentAccess !== false,
        setup.linkedEnvironments === true,
        setup.workspaceTools === true,
        setup.forge !== false,
        setup.teamLead === true,
        setup.world?.cwd,
        setup.scratchpadTools === true,
        adaptiveInstructionsFromSetup(setup),
      ),
    );
  }
  const baseFor = (testCase: McpToolUseCase) => bases.get(baseKey(testCase)) ?? base;
  const schemaContractErrors = selected.flatMap((testCase) =>
    validateAdvertisedCallExpectations(testCase, baseFor(testCase)),
  );
  if (schemaContractErrors.length > 0) {
    return yield* Effect.die(
      new Error(
        `Advertised MCP tool schema mismatch:\n${schemaContractErrors.map((err) => `- ${err}`).join("\n")}`,
      ),
    );
  }
  const effort = flags.effort ?? base.codex?.reasoning.effort ?? "high";
  if (flags["dry-run"]) {
    // One JSON line per case. Without --case this also checks that every case builds.
    for (const testCase of selected) {
      const sample = makeSample(testCase, baseFor(testCase), {
        orientationMode: flags["orientation-mode"],
      });
      yield* Effect.scoped(Effect.andThen(withDevices(sample), withBackgroundWait(sample)));
      const messages = buildMessages(sample);
      const body = sample.base.codex
        ? codexRequest(sample.base, codexMessages(messages))
        : requestBody(sample, effort, messages);
      process.stdout.write(`${yield* encodeJson(body)}\n`);
    }
    return;
  }
  const apiKey = yield* Config.String("ANTHROPIC_API_KEY").pipe(Config.withDefault(""));
  const out = flags.out;
  if ((!apiKey && !codex) || out === undefined) {
    const message =
      "Set ANTHROPIC_API_KEY and pass --out <directory>. ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL are never used.";
    return yield* Effect.die(new Error(message));
  }
  const config: Config = {
    apiKey,
    model: flags.model,
    ...(codex || !isPricedModel(flags["shell-model"]) ? { proxy: proxyConfig() } : {}),
    effort,
    maxSteps: flags["max-steps"] ?? (codex ? 10 : 6),
    shellModel: flags["shell-model"],
  };
  const previous =
    flags.baseline === undefined ? [] : yield* readNdjson(flags.baseline, decodeBaselineRow);
  const baseline = new Map(
    groups(previous, (row) => row.id)
      .map(([id, r]) => [id, passRate(r)] as const)
      .filter(([, rate]) => !Number.isNaN(rate)),
  );
  // Only a case that passed every baseline sample can stop a run; flaky ones are just reported.
  const passedBefore = (id: string) => baseline.get(id) === 1;
  // Before the paid runs, so a missing git cannot lose their results.
  const commit = yield* Effect.sync(() =>
    Option.getOrElse(
      Option.liftThrowable(() =>
        NodeChildProcess.execFileSync("git", ["describe", "--always", "--dirty"], {
          encoding: "utf8",
        }).trim(),
      )(),
      () => "unknown",
    ),
  );
  const inFlight = yield* Semaphore.make(flags.concurrency);
  const runOne = (testCase: McpToolUseCase) => {
    const { id, kind, pattern } = testCase;
    const identity = { id, kind, pattern, role: testCase.setup.role };
    const usage = { usage: emptyUsage(), shellUsage: emptyUsage() };
    const privateValues = [config.apiKey, ...Object.values(config.proxy?.headers ?? {})]
      .flatMap((value) => [value, value.replace(/^Bearer /i, "")])
      .filter(Boolean);
    return runSample(testCase, config, baseFor(testCase), usage, flags["orientation-mode"]).pipe(
      inFlight.withPermits(1),
      Effect.matchCause({
        // Not graded: a sample that errors is left out of pass rates, with its tokens so far.
        onFailure: (cause) => ({
          ...identity,
          ...usage,
          pass: false,
          error: privateValues.reduce(
            (message, value) => message.replaceAll(value, "[redacted]"),
            Cause.pretty(cause),
          ),
        }),
        onSuccess: (sample) => {
          const checks = gradeSample(
            testCase.expect,
            sample,
            pastedText(testCase),
            worldFilePaths(testCase),
            worldFileContents(testCase),
          );
          const { orientation, secret } = testCase.expect;
          return {
            ...identity,
            pass: checks.every((check) => check.pass),
            checks,
            // Not graded: how the agent handled a secret it needed, for a person reading the run.
            ...(secret ? { secret: secretDiagnostics(sample, secret) } : {}),
            ...(orientation
              ? {
                  orientation: orientationDiagnostics(
                    sample,
                    orientation,
                    testCase.expect.reviewedEdit,
                  ),
                }
              : {}),
            ...sample,
          };
        },
      }),
      Effect.tap((row) =>
        Effect.log(`${row.id}: ${"error" in row ? "ERROR" : row.pass ? "pass" : "FAIL"}`),
      ),
    );
  };
  // Without --samples, a case whose 2 samples disagree gets a 3rd to settle it.
  const runCase = Effect.fn("evaluateMcpToolUse.runCase")(function* (testCase: McpToolUseCase) {
    const samples = Array.from({ length: flags.samples ?? 2 }, () => testCase);
    const first = yield* Effect.forEach(samples, runOne, { concurrency: "unbounded" });
    const split = flags.samples === undefined && new Set(first.map((row) => row.pass)).size > 1;
    return split ? [...first, yield* runOne(testCase)] : first;
  });
  // --stop-on-regression runs cases that passed in the baseline first and stops once more than
  // --regression-budget of them fail, so a copy change that breaks passing cases fails fast.
  // A budget lets a quirky model miss a case or two without ending the run.
  const stopEarly = flags["stop-on-regression"];
  const budget = flags["regression-budget"] ?? 0;
  const ordered = stopEarly
    ? selected.toSorted((a, b) => Number(passedBefore(b.id)) - Number(passedBefore(a.id)))
    : selected;
  const rows: Array<Effect.Success<ReturnType<typeof runOne>>> = [];
  const regressions: Array<string> = [];
  yield* Effect.forEach(
    ordered,
    (testCase) =>
      runCase(testCase).pipe(
        Effect.flatMap((caseRows) => {
          rows.push(...caseRows);
          // A case whose samples all errored has no rate, so it is no regression either.
          if (!stopEarly || !passedBefore(testCase.id) || !(passRate(caseRows) <= 0.5)) {
            return Effect.void;
          }
          regressions.push(testCase.id);
          return regressions.length > budget ? Effect.fail(testCase.id) : Effect.void;
        }),
      ),
    { concurrency: flags.concurrency, discard: true },
  ).pipe(Effect.ignore);
  const samples = flags.samples === undefined ? "2-3 (adaptive)" : flags.samples;
  const orientationSuffix =
    flags["orientation-mode"] === "candidate" ? "" : `, orientation ${flags["orientation-mode"]}`;
  const header = `Commit \`${commit}\`, ${flags.model} at ${effort} effort, user instructions ${flags["user-instructions"]}, ${samples} samples per case, template \`${path.basename(templatePath)}\`${orientationSuffix}`;
  const finished = new Set(rows.map((row) => row.id)).size;
  const stopped =
    regressions.length === 0
      ? []
      : [
          `- Regressions (passed every baseline sample, now fail): ${regressions.map((id) => `\`${id}\``).join(", ")}.${regressions.length > budget ? ` Stopped with ${finished} of ${selected.length} cases finished.` : ""}`,
        ];
  const summary = summarize(
    rows,
    {
      header: [header, ecContextReport(flags.model), ...stopped].join("\n"),
      shellModel: config.shellModel,
      model: config.model,
    },
    flags.baseline === undefined ? undefined : baseline,
  );
  yield* fs.makeDirectory(out, { recursive: true });
  const lines = yield* Effect.forEach(rows, (row) => encodeJson(row));
  yield* fs.writeFileString(path.join(out, "results.jsonl"), `${lines.join("\n")}\n`);
  yield* fs.writeFileString(path.join(out, "summary.md"), summary);
  yield* Effect.log(`Wrote ${rows.length} samples to ${out}.\n\n${summary}`);
});

if (import.meta.main) {
  main.pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
