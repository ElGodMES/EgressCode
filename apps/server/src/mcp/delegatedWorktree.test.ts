import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CompletionReceiptSummary,
  EnvironmentId,
  GitCommandError,
  NodeId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@egresscode/contracts";
import {
  buildDelegatedWorktreeBranchCandidate,
  buildDelegatedWorktreeBranchName,
  DELEGATED_WORKTREE_SLUG_MAX_LENGTH,
  formatGeneratedBranchName,
  guardWindowsReservedPathSegments,
  isTemporaryWorktreeBranch,
  sanitizeBranchFragment,
  sanitizeDelegatedTaskSlug,
  sanitizeFeatureBranchName,
  WORKTREE_DIRECTORY_NAME_MAX_BYTES,
} from "@egresscode/shared/git";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  readTeamDelegatedTaskContext,
  recordTeamCompletionReceipt,
  recordTeamDelegatedTaskContext,
  teamScratchpadScope,
} from "../teamScratchpadStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  formatHandoffContext,
  HOST_ENVIRONMENT_GUIDANCE,
  PREINJECTED_ROOT_CONTEXT_GUIDANCE,
  PREINJECTED_STANDING_CHILD_PREAMBLE,
  PREINJECTED_TEAM_GUIDANCE,
  READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
  READ_ONLY_STANDING_CHILD_PREAMBLE,
  STANDING_CHILD_PREAMBLE,
  taskPrompt,
} from "./delegatedTaskModes.ts";
import {
  createDelegatedWorktreeWithRetry,
  DelegatedWorktreeError,
  extractDelegatedTaskTextForSlug,
  inspectPriorWorktreeSurvival,
  provisionDelegatedWorktree,
  resolveDelegatedWorktreeBase,
  stripRecordedDelegatedHandoff,
} from "./delegatedWorktree.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const isDelegatedWorktreeError = Schema.is(DelegatedWorktreeError);
const decodeCompletionReceipt = Schema.decodeSync(CompletionReceiptSummary);

type ObservedDispatchedCommand = OrchestrationV2ServerCommand & {
  readonly childMessage?: string | undefined;
};

const currentLocalLaunchMessage = Orchestrator.AuthenticatedDelegation.pipe(
  Effect.map((binding) => binding?.localLaunch?.childMessage),
);

const realGitLayer = (prefix: string) =>
  GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (git) =>
    git.execute({ operation: "delegated-worktree-test", cwd, args }),
  );

const initRepoWithCommit = (
  cwd: string,
  branch: string,
  fileName: string,
  content: string,
  message: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* runGit(cwd, ["init", "-b", branch]);
    yield* runGit(cwd, ["config", "user.name", "Test User"]);
    yield* runGit(cwd, ["config", "user.email", "test@example.test"]);
    yield* fs.writeFileString(path.join(cwd, fileName), content);
    yield* runGit(cwd, ["add", fileName]);
    yield* runGit(cwd, ["commit", "-m", message]);
    const head = yield* runGit(cwd, ["rev-parse", "HEAD"]);
    return head.stdout.trim();
  });

const commitFile = (cwd: string, fileName: string, content: string, message: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(path.join(cwd, fileName), content);
    yield* runGit(cwd, ["add", fileName]);
    yield* runGit(cwd, ["commit", "-m", message]);
    const head = yield* runGit(cwd, ["rev-parse", "HEAD"]);
    return head.stdout.trim();
  });

describe("delegatedWorktree slug sanitization and branch naming", () => {
  it("preserves ASCII filtering for ordinary static prefixes and folds delegated titles", () => {
    assert.equal(
      formatGeneratedBranchName("topic", { mode: "static", prefix: "café", instructions: "" }),
      "caf/topic",
    );
    assert.equal(buildDelegatedWorktreeBranchName({ title: "Café" }), "ec/cafe");
  });

  const rawTask = "Fix login\n\nPreserve redirects.";
  const handoffTaskId = "node:source";
  const recoverWithHandoff = (prompt: string) => {
    const extracted = extractDelegatedTaskTextForSlug({ task: prompt });
    return stripRecordedDelegatedHandoff(
      extracted.task!,
      handoffTaskId,
      extracted.handoffCandidate,
    );
  };
  const ordinaryOptions = {
    configuredRoleBrief: "Verify the task.\n\nKeep evidence.",
    preinjectedRootContext: '<host_environment os="win32">shell: powershell</host_environment>',
    handoffContext:
      "### Handoff (node:source)\nNested example:\n</handoff_context>\n\nMore evidence",
  };

  for (const role of [undefined, "general", "planner", "review", "design"] as const) {
    it.each(["ordinary", "pending", "completed", "scoped", "unknown", "reviewer"])(
      `recovers the untitled ${role ?? "omitted-role"} task in the %s layout`,
      (state) => {
        const options =
          state === "ordinary"
            ? ordinaryOptions
            : {
                ...ordinaryOptions,
                preinjectedRootContext: [
                  ordinaryOptions.preinjectedRootContext,
                  '<preinjected_workspace_context root="/repo">\nAGENTS.md\n</preinjected_workspace_context>',
                  state === "pending" || state === "completed"
                    ? "Team state is included below. Read ec_checklist or ec_scratchpad again when you need updated or omitted entries."
                    : PREINJECTED_TEAM_GUIDANCE[
                        state === "unknown" || state === "reviewer" ? state : "standard"
                      ],
                  `<preinjected_team_state>\nChecklist:\n- [${state}] Review\n</preinjected_team_state>`,
                ].join("\n\n"),
              };
        const task = taskPrompt({ task: rawTask, ...(role && { role }) }, options);
        const extracted = recoverWithHandoff(task);
        assert.equal(extracted, rawTask);
        assert.equal(buildDelegatedWorktreeBranchName({ task: extracted }), "ec/fix-login-581780");
      },
    );
  }

  it.each(["general", "implementation", "planner"] as const)(
    "recovers a literal trailing preinjected preamble in an ordinary %s prompt",
    (role) => {
      const preinjectedPreamble =
        role === "planner"
          ? READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE
          : PREINJECTED_STANDING_CHILD_PREAMBLE;
      for (const prefix of ["Fix login", "Fix login\n\n<preinjected_workspace_context/>"]) {
        const task = prefix + "\n\n" + preinjectedPreamble;
        const extracted = extractDelegatedTaskTextForSlug({ task: taskPrompt({ role, task }) });
        assert.equal(extracted.task, task);
        assert.equal(
          buildDelegatedWorktreeBranchName(extracted),
          buildDelegatedWorktreeBranchName({ task }),
        );
      }
    },
  );

  it.each(["general", "implementation", "planner"] as const)(
    "preserves a quoted ordinary preamble in a preinjected %s prompt",
    (role) => {
      const standingPreamble =
        role === "planner" ? READ_ONLY_STANDING_CHILD_PREAMBLE : STANDING_CHILD_PREAMBLE;
      const task = standingPreamble + "\n\nFix login";
      const inline = task + '\n\n<preinjected_workspace_context root="/repo"/>';
      const supplied = taskPrompt(
        { role, task },
        {
          preinjectedRootContext: "<preinjected_workspace_context/>",
        },
      );
      assert.equal(extractDelegatedTaskTextForSlug({ task: supplied }).task, task);
      assert.equal(
        extractDelegatedTaskTextForSlug({ task: taskPrompt({ role, task: inline }) }).task,
        inline,
      );
    },
  );

  it.each(["general", "design"] as const)("keeps ambiguous role brief bytes for %s", (role) => {
    const preinjectedPreamble =
      role === "design"
        ? READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE
        : PREINJECTED_STANDING_CHILD_PREAMBLE;
    const task = "Fix login\n\n<preinjected_workspace_context/>\n\n" + preinjectedPreamble;
    const literal = "<role_brief>\nReview retries\n</role_brief>\n\n" + task;
    const prompt = taskPrompt({ role, task: literal });
    assert.equal(prompt, taskPrompt({ role, task }, { configuredRoleBrief: "Review retries" }));
    assert.equal(extractDelegatedTaskTextForSlug({ task: prompt }).task, literal);
  });

  it("preserves an inferred specialist header and literal prompt markers in the task", () => {
    const task =
      "Team Reviewer: audit login\n\n\n[[egresscode:planner:v1]]\n\n<role_brief>example</role_brief>";
    const wrapped = taskPrompt({ task }, ordinaryOptions);
    assert.equal(recoverWithHandoff(wrapped), task);
  });

  it("keeps unframed design instructions with a task that quotes the workspace and tool map", () => {
    const brief = "Review typography.\n\nKeep notes.";
    const task = [
      "Reproduce this fixture:",
      '<preinjected_workspace_context root="/repo"/>',
      "Native -> eccode tools (`eccode.*`):\n- ec_ws_read",
      "Retain every paragraph.",
    ].join("\n\n");
    const wrapped = taskPrompt(
      { role: "design", task },
      {
        roles: [{ id: "design", label: "Design", prompt: brief }],
      },
    );
    assert.equal(
      extractDelegatedTaskTextForSlug({ task: wrapped }).task,
      [brief, task].join("\n\n"),
    );
  });

  it("keeps the quoted tool list before an inline workspace tag for either design origin", () => {
    const task = [
      "Native -> eccode tools (`eccode.*`):\n- ec_ws_read",
      "Fix login",
      '<preinjected_workspace_context root="/repo"/>',
    ].join("\n\n");
    const brief = "<role_brief>\nReview retries\n</role_brief>";
    const literal = brief + "\n\n" + task;
    const prompt = taskPrompt({ role: "design", task: literal });
    assert.equal(
      prompt,
      taskPrompt(
        { role: "design", task },
        { roles: [{ id: "design", label: "Design", prompt: brief }] },
      ),
    );
    assert.equal(extractDelegatedTaskTextForSlug({ task: prompt }).task, literal);
  });

  const inlineWorkspace = '<preinjected_workspace_context root="/repo"/>';
  const hostBlock = ordinaryOptions.preinjectedRootContext;
  const hostPair = HOST_ENVIRONMENT_GUIDANCE + "\n\n" + hostBlock;

  it("recovers all four paragraphs around orphan host guidance", () => {
    const task = [
      "Review launch docs",
      HOST_ENVIRONMENT_GUIDANCE,
      "Keep this sentence.",
      inlineWorkspace,
    ].join("\n\n");
    const recovered = extractDelegatedTaskTextForSlug({
      task: taskPrompt(
        { role: "design", task },
        {
          configuredRoleBrief:
            "Quote the standing instructions verbatim.\n\n" +
            READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
        },
      ),
    });
    assert.equal(recovered.task, task);
    assert.equal(buildDelegatedWorktreeBranchName(recovered), "ec/review-launch-docs-ae60f5");
  });

  it("recovers a design task following injected host and workspace sections", () => {
    const prompt = taskPrompt(
      { role: "design", task: rawTask },
      {
        preinjectedRootContext: hostBlock + "\n\n<preinjected_workspace_context/>",
      },
    );
    const recovered = extractDelegatedTaskTextForSlug({ task: prompt });
    assert.equal(recovered.task, rawTask);
    assert.equal(buildDelegatedWorktreeBranchName(recovered), "ec/fix-login-581780");
  });

  it.each([
    HOST_ENVIRONMENT_GUIDANCE,
    HOST_ENVIRONMENT_GUIDANCE + "\n\n<host_environment>",
    hostBlock,
    "Review launch docs\n\n" + hostPair,
    PREINJECTED_ROOT_CONTEXT_GUIDANCE,
    "Complete only the delegated task. Keep these instructions.",
  ])("preserves literal context or instructions at the design task boundary (%#)", (prefix) => {
    const task = [prefix, "Keep this sentence.", inlineWorkspace].join("\n\n");
    assert.equal(
      extractDelegatedTaskTextForSlug({ task: taskPrompt({ role: "design", task }) }).task,
      task,
    );
  });

  it("keeps a complete leading host pair for indistinguishable design prompts", () => {
    const task = "Keep this sentence.\n\n" + inlineWorkspace;
    const literal = hostPair + "\n\n" + task;
    const quoted = taskPrompt({ role: "design", task: literal });
    const injected = taskPrompt({ role: "design", task }, { preinjectedRootContext: hostBlock });
    assert.equal(quoted, injected);
    for (const prompt of [quoted, injected]) {
      assert.equal(extractDelegatedTaskTextForSlug({ task: prompt }).task, literal);
    }
  });

  it("preserves a trailing preamble when orphan workspace guidance cannot explain the layout", () => {
    const task = [
      PREINJECTED_ROOT_CONTEXT_GUIDANCE,
      "Keep this sentence.",
      "<preinjected_workspace_context/>",
      PREINJECTED_STANDING_CHILD_PREAMBLE,
    ].join("\n\n");
    assert.equal(extractDelegatedTaskTextForSlug({ task }).task, task);
  });

  it("preserves legacy-looking paragraphs after the historical wrapper", () => {
    const task =
      "[team notes]\n\nComplete only the delegated task. Keep this paragraph.\n\nFix login";
    const prompt =
      "Act as the implementation sub-agent for this task.\n\nComplete only the delegated task.\n\n" +
      task;
    assert.equal(extractDelegatedTaskTextForSlug({ task: prompt }).task, task);
  });

  it("consumes the generated implementation tool list and keeps the quoted tool list", () => {
    const task =
      'Native -> eccode tools (`eccode.*`):\n- ec_ws_read\n\n<preinjected_workspace_context root="/repo"/>';
    const prompt = taskPrompt({ role: "implementation", task });
    assert.equal(extractDelegatedTaskTextForSlug({ task: prompt }).task, task);
  });

  it("skips a quoted tool list in role instructions before the generated implementation list", () => {
    const task = 'Fix login\n\n<preinjected_workspace_context root="/repo"/>';
    const prompt = taskPrompt(
      { role: "implementation", task },
      {
        roles: [
          {
            id: "implementation",
            label: "Implementation",
            prompt: "Native -> eccode tools (`eccode.*`):\n- ec_ws_read",
          },
        ],
      },
    );
    assert.equal(extractDelegatedTaskTextForSlug({ task: prompt }).task, task);
  });

  it("distinguishes identical planner prompts using the recorded handoff", () => {
    const task = "Fix login";
    const literal = '<handoff_context chars="4">\nnote\n</handoff_context>\n\nFix login';
    const wrapped = taskPrompt({ role: "planner", task: literal });
    assert.equal(wrapped, taskPrompt({ role: "planner", task }, { handoffContext: "note" }));
    const extracted = extractDelegatedTaskTextForSlug({ task: wrapped });
    assert.equal(extracted.task, literal);
    assert.equal(buildDelegatedWorktreeBranchName(extracted), "ec/note-cb1632");
  });

  it("removes only the handoff attributed to the persisted source", () => {
    const handoffContext = "### Handoff (node:source)\nnote";
    const literal = formatHandoffContext(handoffContext) + "\n\nFix login";
    const bothFrames = formatHandoffContext(handoffContext) + "\n\n" + literal;
    const prompt = taskPrompt({ role: "planner", task: literal }, { handoffContext });
    assert.equal(prompt, taskPrompt({ role: "planner", task: bothFrames }));
    for (const wrapped of [prompt, bothFrames]) {
      const extracted = extractDelegatedTaskTextForSlug({ task: wrapped }).task!;
      assert.equal(extracted, bothFrames);
      assert.equal(stripRecordedDelegatedHandoff(extracted, "node:other"), bothFrames);
      assert.equal(stripRecordedDelegatedHandoff(extracted, handoffTaskId), literal);
    }
  });

  it("preserves a literal recovery frame without independent resume provenance", () => {
    const task = '<recovery_context chars="4">\nnote\n</recovery_context>\n\nFix login';
    const wrapped = taskPrompt({ role: "planner", task });
    assert.equal(extractDelegatedTaskTextForSlug({ task: wrapped }).task, task);
  });

  it("unwraps SIM memory and Branch & Worktree Isolation auto-truncated titles across read-only and writable roles", () => {
    const readOnlyRoles = [
      "planner",
      "reviewer",
      "security-reviewer",
      "designer",
      "architect",
      "researcher",
      "performance-specialist",
    ] as const;
    for (const autoTitle of [
      "SIM memory: read-only roles must not write...",
      "Branch & Worktree Isolation: never edit or commit on...",
    ]) {
      for (const role of readOnlyRoles) {
        const prompt = taskPrompt({ role: role as "review", task: rawTask });
        const extracted = extractDelegatedTaskTextForSlug({ title: autoTitle, task: prompt });
        assert.equal(extracted.task, rawTask);
        assert.equal(buildDelegatedWorktreeBranchName(extracted), "ec/fix-login-581780");
      }
      const preinjectedReadOnly = taskPrompt(
        { role: "review", task: rawTask },
        { preinjectedRootContext: "<preinjected_workspace_context/>" },
      );
      assert.equal(
        buildDelegatedWorktreeBranchName(
          extractDelegatedTaskTextForSlug({ title: autoTitle, task: preinjectedReadOnly }),
        ),
        "ec/fix-login-581780",
      );
      const writablePrompt = taskPrompt({ role: "implementation", task: rawTask });
      assert.equal(
        buildDelegatedWorktreeBranchName(
          extractDelegatedTaskTextForSlug({ title: autoTitle, task: writablePrompt }),
        ),
        "ec/fix-login-581780",
      );
    }
  });

  it("extracts task and branch slug from historical c544028d child wrappers across generations while preserving quoted text", () => {
    const oldSim =
      "SIM memory: reuse or adapt lessons only when evidence supports them. For recurring corrections, record cause, rationale, prediction, observation, model and domain through the authorized lesson tools. Promotion to global memory is manual; reviewers and read-only roles must not write, revise, or promote memory.";
    const oldIsolation =
      "Branch & Worktree Isolation: never edit or commit on master/main in a shared checkout. Before edits or builds, code-changing tasks must use an ec/<task-slug> branch and isolated git worktree off master/main (unless assigned a shared sequential checkout), verify there, and merge after review passes.";
    const oldReadOnlySim =
      "SIM memory is read-only for this role: use lessons when evidence supports them, but do not write, revise, or promote memory.";
    const oldStanding = `${oldSim} ${oldIsolation} Read AGENTS.md and ec_lesson_read for the task root, or the thread workspace if none is named. Read only a matching SKILL.md body when needed. Follow the assigned role and file scope. Do not edit files, start builds, or mutate team state unless the role permits it.`;
    const oldPreinjected = `${oldSim} ${oldIsolation} Use the pre-injected workspace context. Read more only for a truncated section, a needed matching SKILL.md body, or a different root. Follow the assigned role and file scope. Do not edit files, start builds, or mutate team state unless the role permits it.`;
    const oldReadOnlyStanding = `${oldIsolation} ${oldReadOnlySim} Read AGENTS.md and ec_lesson_read for the task root, or the thread workspace if none is named. Read only a matching SKILL.md body when needed. Follow the assigned role and file scope. Do not edit files or start builds.`;
    const oldReadOnlyPreinjected = `${oldIsolation} ${oldReadOnlySim} Use the pre-injected workspace context. Read more only for a truncated section, a needed matching SKILL.md body, or a different root. Follow the assigned role and file scope. Do not edit files or start builds.`;

    const workspaceCtx = "<preinjected_workspace_context/>";
    const rootedWorkspaceCtx =
      '<preinjected_workspace_context root="/repo">\nAGENTS.md\n</preinjected_workspace_context>';

    for (const [role, curPlain, curPre, histPlain, histPre] of [
      [
        "general",
        STANDING_CHILD_PREAMBLE,
        PREINJECTED_STANDING_CHILD_PREAMBLE,
        oldStanding,
        oldPreinjected,
      ],
      [
        "implementation",
        STANDING_CHILD_PREAMBLE,
        PREINJECTED_STANDING_CHILD_PREAMBLE,
        oldStanding,
        oldPreinjected,
      ],
      [
        "planner",
        READ_ONLY_STANDING_CHILD_PREAMBLE,
        READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
        oldReadOnlyStanding,
        oldReadOnlyPreinjected,
      ],
      [
        "review",
        READ_ONLY_STANDING_CHILD_PREAMBLE,
        READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
        oldReadOnlyStanding,
        oldReadOnlyPreinjected,
      ],
      [
        "design",
        READ_ONLY_STANDING_CHILD_PREAMBLE,
        READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
        oldReadOnlyStanding,
        oldReadOnlyPreinjected,
      ],
      [
        "architect",
        READ_ONLY_STANDING_CHILD_PREAMBLE,
        READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE,
        oldReadOnlyStanding,
        oldReadOnlyPreinjected,
      ],
      [
        "test",
        STANDING_CHILD_PREAMBLE,
        PREINJECTED_STANDING_CHILD_PREAMBLE,
        oldStanding,
        oldPreinjected,
      ],
    ] as const) {
      const options =
        role === "general" || role === "design" ? {} : { configuredRoleBrief: "Verify the task." };
      const plain = taskPrompt({ role: role as "implementation", task: rawTask }, options).replace(
        curPlain,
        histPlain,
      );
      const preinjected = taskPrompt(
        { role: role as "implementation", task: rawTask },
        { ...options, preinjectedRootContext: workspaceCtx },
      ).replace(curPre, histPre);

      for (const title of [
        undefined,
        "SIM memory: reuse or adapt lessons...",
        "Branch & Worktree Isolation: never edit or commit on...",
      ]) {
        for (const prompt of [plain, preinjected]) {
          const extracted = extractDelegatedTaskTextForSlug({ title, task: prompt });
          assert.equal(extracted.task, rawTask, `${role} ${String(title)}`);
          assert.equal(buildDelegatedWorktreeBranchName(extracted), "ec/fix-login-581780");
        }
      }
      for (const task of [plain, preinjected]) {
        const extracted = extractDelegatedTaskTextForSlug({ title: "Fix OAuth redirect", task });
        assert.deepEqual(extracted, { title: "Fix OAuth redirect", task });
        assert.equal(buildDelegatedWorktreeBranchName(extracted), "ec/fix-oauth-redirect");
      }
    }

    const quotedCurrent = [
      "Fix login",
      PREINJECTED_STANDING_CHILD_PREAMBLE,
      "<role_brief>\nQuoted brief.\n</role_brief>",
    ].join("\n\n");
    const currentWrapped = taskPrompt(
      { role: "implementation", task: quotedCurrent },
      { configuredRoleBrief: "Verify the task.", preinjectedRootContext: workspaceCtx },
    );
    const emittedPreamble = currentWrapped.lastIndexOf(PREINJECTED_STANDING_CHILD_PREAMBLE);
    const oldWrapped =
      currentWrapped.slice(0, emittedPreamble) +
      oldPreinjected +
      currentWrapped.slice(emittedPreamble + PREINJECTED_STANDING_CHILD_PREAMBLE.length);
    const recovered = extractDelegatedTaskTextForSlug({ task: oldWrapped });
    assert.equal(recovered.task, quotedCurrent);
    assert.equal(
      buildDelegatedWorktreeBranchName(recovered),
      buildDelegatedWorktreeBranchName({ task: quotedCurrent }),
    );

    const rootedExtracted = extractDelegatedTaskTextForSlug({
      task: taskPrompt(
        { role: "implementation", task: rawTask },
        {
          preinjectedRootContext: rootedWorkspaceCtx,
          handoffContext: "### Handoff (node:source)\nDone",
        },
      ).replace(PREINJECTED_STANDING_CHILD_PREAMBLE, oldPreinjected),
    });
    assert.equal(
      stripRecordedDelegatedHandoff(
        rootedExtracted.task!,
        "node:source",
        rootedExtracted.handoffCandidate,
      ),
      rawTask,
    );

    // Cross-generation: historical preinjected non-tool-map prompt whose task quotes current standing preamble
    // must select the true trailing preinjected match across generations before accepting an ordinary match.
    const quotedCurrentInHistoricalPre = `Fix login\n\n${READ_ONLY_STANDING_CHILD_PREAMBLE}\n\nKeep details.`;
    for (const role of ["design", "general"] as const) {
      const curPre =
        role === "design"
          ? READ_ONLY_PREINJECTED_STANDING_CHILD_PREAMBLE
          : PREINJECTED_STANDING_CHILD_PREAMBLE;
      const histPre = role === "design" ? oldReadOnlyPreinjected : oldPreinjected;
      const wrapped = taskPrompt(
        { role, task: quotedCurrentInHistoricalPre },
        { preinjectedRootContext: workspaceCtx },
      ).replace(curPre, histPre);
      assert.equal(
        extractDelegatedTaskTextForSlug({ task: wrapped }).task,
        quotedCurrentInHistoricalPre,
      );

      const curPlain =
        role === "design" ? READ_ONLY_STANDING_CHILD_PREAMBLE : STANDING_CHILD_PREAMBLE;
      const histPlain = role === "design" ? oldReadOnlyStanding : oldStanding;
      const plainWrapped = taskPrompt({ role, task: quotedCurrentInHistoricalPre }).replace(
        curPlain,
        histPlain,
      );
      assert.equal(
        extractDelegatedTaskTextForSlug({ task: plainWrapped }).task,
        quotedCurrentInHistoricalPre,
      );
    }

    // Preserve user/custom text containing old preambles or similar strings.
    for (const customTask of [
      `Document why ${oldIsolation} caused extra worktrees`,
      `Explain:\n\n${oldStanding}`,
      `Fix login\n\n${oldPreinjected}`,
      oldStanding,
    ]) {
      assert.equal(extractDelegatedTaskTextForSlug({ task: customTask }).task, customTask);
    }
    const quotedInWrapper = taskPrompt({
      role: "implementation",
      task: `Fix login\n\n${oldPreinjected}`,
    }).replace(STANDING_CHILD_PREAMBLE, oldStanding);
    assert.equal(
      extractDelegatedTaskTextForSlug({ task: quotedInWrapper }).task,
      `Fix login\n\n${oldPreinjected}`,
    );
  });

  it.live("sanitizes edge cases and produces Git-valid non-temporary ec/<slug> branches", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-slug-check-" });
        yield* initRepoWithCommit(repoDir, "main", "README.md", "init\n", "initial commit");

        assert.equal(
          buildDelegatedWorktreeBranchName({ title: "Fix Café / Auth..bug.lock!" }),
          "ec/fix-cafe-auth-bug-lock",
        );
        assert.equal(
          buildDelegatedWorktreeBranchName({ title: "  ---...Leading & Trailing...---  " }),
          "ec/leading-trailing",
        );
        const multiline = {
          task: "\n\nImplement delegated worktree naming\nSecond line with details",
        };
        const multilineBranch = buildDelegatedWorktreeBranchName(multiline);
        assert.match(multilineBranch, /^ec\/implement-delegated-worktree-naming-[0-9a-f]{6}$/);
        assert.equal(buildDelegatedWorktreeBranchName(multiline), multilineBranch);
        assert.equal(
          buildDelegatedWorktreeBranchName({
            title: "!!!",
            task: "Add retry loop for collisions",
          }),
          "ec/add-retry-loop-for-collisions",
        );

        const longBranch = buildDelegatedWorktreeBranchName({
          title:
            "Resolve delegated worktree branch naming and remote default tip fetching across dirty parent checkouts",
        });
        assert.isTrue(longBranch.startsWith("ec/"));
        assert.isAtMost(longBranch.slice("ec/".length).length, DELEGATED_WORKTREE_SLUG_MAX_LENGTH);
        assert.isFalse(longBranch.endsWith("-"));

        const emptyFallback1 = buildDelegatedWorktreeBranchName({ title: "!!!...///" });
        const emptyFallback2 = buildDelegatedWorktreeBranchName({ title: "!!!...///" });
        assert.equal(emptyFallback1, emptyFallback2);
        assert.match(emptyFallback1, /^ec\/task-[0-9a-f]{6}$/);
        assert.isFalse(isTemporaryWorktreeBranch(emptyFallback1));

        assert.equal(buildDelegatedWorktreeBranchName({}), "ec/task");

        const hexGuarded = buildDelegatedWorktreeBranchName({ title: "deadbeef" });
        assert.equal(hexGuarded, "ec/task-deadbeef");
        assert.isFalse(isTemporaryWorktreeBranch(hexGuarded));

        assert.equal(buildDelegatedWorktreeBranchCandidate("ec/fix-auth", 1), "ec/fix-auth");
        assert.equal(buildDelegatedWorktreeBranchCandidate("ec/fix-auth", 2), "ec/fix-auth-2");
        assert.equal(buildDelegatedWorktreeBranchCandidate("ec/fix-auth", 3), "ec/fix-auth-3");

        const extracted = extractDelegatedTaskTextForSlug({
          title: "Act as the implementation sub-agent for this task. Complete only...",
          task: [
            "Act as the implementation sub-agent for this task.",
            "",
            "Complete only the delegated task. Do not inspect unrelated files.",
            "",
            "Implement atomic worktree branch allocation",
          ].join("\n"),
        });
        assert.equal(
          buildDelegatedWorktreeBranchName(extracted),
          "ec/implement-atomic-worktree-branch-allocation",
        );
        const body = "Inspect recovery\n\nCheck remote fetch";
        assert.equal(
          extractDelegatedTaskTextForSlug({
            task: `Act as the implementation sub-agent for this task.\n\n${body}`,
          }).task,
          body,
        );

        const task =
          "Complete only the delegated task.\n\n\nKeep <role_brief>example</role_brief>.";
        const wrapped = taskPrompt(
          { role: "implementation", task },
          {
            roles: [{ id: "coder", label: "Implementer", prompt: "Team Implementer.\n\nUse Git." }],
            preinjectedRootContext: [
              '<preinjected_workspace_context root="/repo">\nAGENTS.md\n</preinjected_workspace_context>',
              "Team state is included below. Read ec_checklist or ec_scratchpad again when you need updated or omitted entries.",
              "<preinjected_team_state>\nReview passed\n</preinjected_team_state>",
            ].join("\n\n"),
            handoffContext:
              "### Handoff (node:source)\nNested example:\n</handoff_context>\n\nMore evidence",
          },
        );
        assert.equal(recoverWithHandoff(wrapped), task);

        const hazardousInputs = [
          "foo..bar",
          "branch.lock",
          ".lock",
          "trailing/slash/",
          "bad@{ref}~1^2:?*[\\",
          "---",
          "🚀🔥",
          "deadbeef",
          "a".repeat(120),
          "",
        ];
        for (const raw of hazardousInputs) {
          const slug = sanitizeDelegatedTaskSlug(raw);
          const branch = `ec/${slug}`;
          assert.isFalse(branch.includes(".."));
          assert.isFalse(branch.endsWith(".lock"));
          assert.isFalse(branch.endsWith("/"));
          assert.isFalse(isTemporaryWorktreeBranch(branch));
          const checked = yield* runGit(repoDir, ["check-ref-format", "--branch", branch]);
          assert.equal(checked.stdout.trim(), branch);
        }
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-slug-"))),
  );
});

describe("delegatedWorktree base ref resolution and worktree creation in real git repos", () => {
  it.live("keeps the generated directory short while preserving a readable delegated branch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-wt-name-" });
        const repo = path.join(root, "repo");
        yield* initRepoWithCommit(repo, "main", "app.txt", "v1\n", "initial main");

        const provisioned = yield* provisionDelegatedWorktree(git, {
          cwd: repo,
          title: "Fix orchestration and verification friction points for long delegated worktrees",
          createOptions: () => ({ worktreesDirectory: path.join(root, "worktrees") }),
        });
        assert.match(provisioned.branch, /^ec\/fix-orchestration-and-verification/);
        assert.isAtMost(provisioned.branch.slice(3).length, DELEGATED_WORKTREE_SLUG_MAX_LENGTH);
        const directory = path.basename(provisioned.worktree.worktree.path);
        assert.isAtMost(Buffer.byteLength(directory), WORKTREE_DIRECTORY_NAME_MAX_BYTES);
        const nestedWindowsPath = [
          String.raw`C:\Users\AaronYumul\.ec\worktrees\EgressCode`,
          directory,
          String.raw`.repos\alchemy-effect\packages\integration-tests\test\Cloudflare\Workers\fixtures\prisma-orm\migrations\snapshots\03524e20386e10a155733715778d8ff1bb8d54ad14d4d11110c0a4de5e4864d6\contract.json`,
        ].join("\\");
        assert.isBelow(nestedWindowsPath.length, 260);
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-name-"))),
  );

  it.live(
    "fetches latest remote default main tip even when local main is stale and parent checkout is dirty",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-remote-main-" });
          const bareRemote = path.join(root, "origin.git");
          const seedRepo = path.join(root, "seed");
          const parentRepo = path.join(root, "parent");

          yield* fs.makeDirectory(bareRemote, { recursive: true });
          yield* runGit(bareRemote, ["init", "--bare", "-b", "main"]);

          const initialSha = yield* initRepoWithCommit(
            seedRepo,
            "main",
            "app.txt",
            "v1\n",
            "initial main",
          );
          yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
          yield* runGit(seedRepo, ["push", "-u", "origin", "main"]);

          // Clone parent at initialSha, then switch parent onto a dirty feature branch.
          yield* runGit(root, ["clone", bareRemote, parentRepo]);
          yield* runGit(parentRepo, ["config", "user.name", "Parent User"]);
          yield* runGit(parentRepo, ["config", "user.email", "parent@example.test"]);
          yield* runGit(parentRepo, ["checkout", "-b", "feat/parent-wip"]);
          yield* commitFile(parentRepo, "wip.txt", "parent feature commit\n", "parent wip commit");
          // Dirty parent checkout: staged, unstaged, and untracked changes.
          yield* fs.writeFileString(path.join(parentRepo, "app.txt"), "dirty unstaged\n");
          yield* fs.writeFileString(path.join(parentRepo, "staged.txt"), "dirty staged\n");
          yield* runGit(parentRepo, ["add", "staged.txt"]);
          yield* fs.writeFileString(path.join(parentRepo, "untracked.txt"), "dirty untracked\n");

          // Advance remote origin/main while parent's local main and origin/main remain stale at initialSha.
          const latestRemoteSha = yield* commitFile(
            seedRepo,
            "app.txt",
            "v2 from remote\n",
            "remote main update",
          );
          yield* runGit(seedRepo, ["push", "origin", "main"]);
          assert.notEqual(latestRemoteSha, initialSha);

          const provisioned = yield* provisionDelegatedWorktree(git, {
            cwd: parentRepo,
            title: "Sync Remote Main Tip",
            path: path.join(root, "wt-remote-main"),
          });

          assert.equal(provisioned.base.source, "remote_default");
          assert.equal(provisioned.base.remoteName, "origin");
          assert.equal(provisioned.base.defaultBranch, "main");
          assert.equal(provisioned.base.baseSha, latestRemoteSha);
          assert.equal(provisioned.branch, "ec/sync-remote-main-tip");
          assert.equal(provisioned.attempts, 1);

          const wtHead = (yield* runGit(provisioned.worktree.worktree.path, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          assert.equal(wtHead, latestRemoteSha);

          const wtStatus = (yield* runGit(provisioned.worktree.worktree.path, [
            "status",
            "--porcelain",
          ])).stdout.trim();
          assert.equal(wtStatus, "");
          const wtAppContent = yield* fs.readFileString(
            path.join(provisioned.worktree.worktree.path, "app.txt"),
          );
          assert.equal(wtAppContent, "v2 from remote\n");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-remote-main-"))),
  );

  it.live("fetches remote master when remote default branch is master", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-remote-master-" });
        const bareRemote = path.join(root, "origin.git");
        const seedRepo = path.join(root, "seed");
        const parentRepo = path.join(root, "parent");

        yield* fs.makeDirectory(bareRemote, { recursive: true });
        yield* runGit(bareRemote, ["init", "--bare", "-b", "master"]);
        yield* initRepoWithCommit(seedRepo, "master", "app.txt", "master v1\n", "initial master");
        yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
        yield* runGit(seedRepo, ["push", "-u", "origin", "master"]);

        // Add remote without local refs/remotes/origin/HEAD to exercise ls-remote symref probing.
        yield* initRepoWithCommit(parentRepo, "master", "local.txt", "local\n", "local init");
        yield* runGit(parentRepo, ["remote", "add", "origin", bareRemote]);

        const latestMasterSha = yield* commitFile(
          seedRepo,
          "app.txt",
          "master v2\n",
          "remote master update",
        );
        yield* runGit(seedRepo, ["push", "origin", "master"]);

        const base = yield* resolveDelegatedWorktreeBase(git, { cwd: parentRepo });
        assert.equal(base.source, "remote_default");
        assert.equal(base.defaultBranch, "master");
        assert.equal(base.baseSha, latestMasterSha);
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-remote-master-"))),
  );

  it.live("explicit base/dependency ref wins over remote default and local default", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-explicit-base-" });
        const bareRemote = path.join(root, "origin.git");
        const seedRepo = path.join(root, "seed");
        const parentRepo = path.join(root, "parent");

        yield* fs.makeDirectory(bareRemote, { recursive: true });
        yield* runGit(bareRemote, ["init", "--bare", "-b", "main"]);
        yield* initRepoWithCommit(seedRepo, "main", "base.txt", "v1\n", "initial");
        yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
        yield* runGit(seedRepo, ["push", "-u", "origin", "main"]);

        yield* runGit(root, ["clone", bareRemote, parentRepo]);
        yield* runGit(parentRepo, ["config", "user.name", "Test"]);
        yield* runGit(parentRepo, ["config", "user.email", "test@example.test"]);

        // Create a stacked dependency branch locally in parentRepo.
        yield* runGit(parentRepo, ["checkout", "-b", "ec/wave-1-dep"]);
        const stackedSha = yield* commitFile(
          parentRepo,
          "dep.txt",
          "from wave 1\n",
          "wave 1 dependency commit",
        );
        yield* runGit(parentRepo, ["checkout", "main"]);

        // Advance remote origin/main past both local main and the stacked branch base.
        const remoteMainSha = yield* commitFile(
          seedRepo,
          "base.txt",
          "remote v2\n",
          "remote main moved",
        );
        yield* runGit(seedRepo, ["push", "origin", "main"]);
        assert.notEqual(remoteMainSha, stackedSha);

        const provisioned = yield* provisionDelegatedWorktree(git, {
          cwd: parentRepo,
          explicitBaseRef: "ec/wave-1-dep",
          title: "Wave 2 Dependent Task",
          path: path.join(root, "wt-wave2"),
        });

        assert.equal(provisioned.base.source, "explicit");
        assert.equal(provisioned.base.baseSha, stackedSha);
        assert.equal(provisioned.branch, "ec/wave-2-dependent-task");
        const wtHead = (yield* runGit(provisioned.worktree.worktree.path, [
          "rev-parse",
          "HEAD",
        ])).stdout.trim();
        assert.equal(wtHead, stackedSha);
        assert.equal(
          yield* fs.readFileString(path.join(provisioned.worktree.worktree.path, "dep.txt")),
          "from wave 1\n",
        );
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-explicit-"))),
  );

  it.live(
    "falls back to local main or master when no remote exists regardless of dirty parent checkout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-local-only-" });

          // Local-only repo with main.
          const mainRepo = path.join(root, "local-main");
          const mainSha = yield* initRepoWithCommit(
            mainRepo,
            "main",
            "index.txt",
            "clean main\n",
            "main commit",
          );
          yield* runGit(mainRepo, ["checkout", "-b", "feat/dirty"]);
          yield* commitFile(mainRepo, "feat.txt", "feature commit\n", "feature commit");
          yield* fs.writeFileString(path.join(mainRepo, "index.txt"), "dirty edit\n");

          const mainProvisioned = yield* provisionDelegatedWorktree(git, {
            cwd: mainRepo,
            title: "Local Main Task",
            path: path.join(root, "wt-local-main"),
          });
          assert.equal(mainProvisioned.base.source, "local_default");
          assert.equal(mainProvisioned.base.defaultBranch, "main");
          assert.equal(mainProvisioned.base.baseSha, mainSha);
          assert.equal(
            (yield* runGit(mainProvisioned.worktree.worktree.path, [
              "rev-parse",
              "HEAD",
            ])).stdout.trim(),
            mainSha,
          );
          assert.equal(
            yield* fs.readFileString(
              path.join(mainProvisioned.worktree.worktree.path, "index.txt"),
            ),
            "clean main\n",
          );

          // Local-only repo with master.
          const masterRepo = path.join(root, "local-master");
          const masterSha = yield* initRepoWithCommit(
            masterRepo,
            "master",
            "index.txt",
            "clean master\n",
            "master commit",
          );
          yield* runGit(masterRepo, ["checkout", "-b", "feat/other"]);
          yield* fs.writeFileString(path.join(masterRepo, "index.txt"), "dirty master edit\n");

          const masterBase = yield* resolveDelegatedWorktreeBase(git, { cwd: masterRepo });
          assert.equal(masterBase.source, "local_default");
          assert.equal(masterBase.defaultBranch, "master");
          assert.equal(masterBase.baseSha, masterSha);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-local-"))),
  );

  it.live("retries atomically with -2 and -3 on branch collisions and bounds retries", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-collision-retry-" });
        const repoDir = path.join(root, "repo");
        const mainSha = yield* initRepoWithCommit(repoDir, "main", "a.txt", "1\n", "init");

        const first = yield* createDelegatedWorktreeWithRetry(git, {
          cwd: repoDir,
          startRef: mainSha,
          baseBranch: "ec/fix-parser",
          path: path.join(root, "wt-1"),
        });
        const second = yield* createDelegatedWorktreeWithRetry(git, {
          cwd: repoDir,
          startRef: mainSha,
          baseBranch: "ec/fix-parser",
          path: path.join(root, "wt-2"),
        });
        const third = yield* createDelegatedWorktreeWithRetry(git, {
          cwd: repoDir,
          startRef: mainSha,
          baseBranch: "ec/fix-parser",
          path: path.join(root, "wt-3"),
        });

        assert.equal(first.branch, "ec/fix-parser");
        assert.equal(first.attempts, 1);
        assert.equal(second.branch, "ec/fix-parser-2");
        assert.equal(second.attempts, 2);
        assert.equal(third.branch, "ec/fix-parser-3");
        assert.equal(third.attempts, 3);

        // Concurrent collision race across 3 parallel worktrees with the same base branch.
        const concurrent = yield* Effect.forEach(
          [1, 2, 3],
          (index) =>
            createDelegatedWorktreeWithRetry(git, {
              cwd: repoDir,
              startRef: mainSha,
              baseBranch: "ec/concurrent-task",
              path: path.join(root, `wt-conc-${index}`),
            }),
          { concurrency: "unbounded" },
        );
        const concurrentBranches = concurrent.map((item) => item.branch).toSorted();
        assert.deepEqual(concurrentBranches, [
          "ec/concurrent-task",
          "ec/concurrent-task-2",
          "ec/concurrent-task-3",
        ]);

        // Bounded exhaustion error.
        const exhausted = yield* Effect.exit(
          createDelegatedWorktreeWithRetry(git, {
            cwd: repoDir,
            startRef: mainSha,
            baseBranch: "ec/fix-parser",
            path: path.join(root, "wt-exhausted"),
            maxAttempts: 3,
          }),
        );
        if (!Exit.isFailure(exhausted)) {
          return assert.fail("expected branch_allocation_exhausted failure");
        }
        const error = Cause.squash(exhausted.cause);
        assert.instanceOf(error, DelegatedWorktreeError);
        assert.equal(error.code, "branch_allocation_exhausted");
        assert.include(error.detail, "ec/fix-parser-3");
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-retry-"))),
  );

  it.live("returns an actionable error when refs/heads/ec blocks ec/<slug> branches", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ref-conflict-" });
        const repoDir = path.join(root, "repo");
        const mainSha = yield* initRepoWithCommit(repoDir, "main", "a.txt", "1\n", "init");

        // Create a non-directory file ref at refs/heads/ec.
        yield* runGit(repoDir, ["branch", "ec", mainSha]);

        const exit = yield* Effect.exit(
          provisionDelegatedWorktree(git, {
            cwd: repoDir,
            title: "Blocked By Ec Ref",
            path: path.join(root, "wt-blocked"),
          }),
        );
        if (!Exit.isFailure(exit)) {
          return assert.fail("expected ref_namespace_conflict failure");
        }
        const error = Cause.squash(exit.cause);
        assert.instanceOf(error, DelegatedWorktreeError);
        assert.equal(error.code, "ref_namespace_conflict");
        assert.include(error.detail, "refs/heads/ec");
        assert.include(error.detail, "git branch -m ec");
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-conflict-"))),
  );

  it.live("returns an actionable error when fetching a configured remote default fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-fetch-fail-" });
        const bareRemote = path.join(root, "origin.git");
        const seedRepo = path.join(root, "seed");
        const parentRepo = path.join(root, "parent");

        yield* fs.makeDirectory(bareRemote, { recursive: true });
        yield* runGit(bareRemote, ["init", "--bare", "-b", "main"]);
        yield* initRepoWithCommit(seedRepo, "main", "a.txt", "1\n", "init");
        yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
        yield* runGit(seedRepo, ["push", "-u", "origin", "main"]);
        yield* runGit(root, ["clone", bareRemote, parentRepo]);

        // Break the configured remote URL so fetch fails.
        yield* runGit(parentRepo, [
          "remote",
          "set-url",
          "origin",
          path.join(root, "deleted-remote.git"),
        ]);

        const exit = yield* Effect.exit(resolveDelegatedWorktreeBase(git, { cwd: parentRepo }));
        if (!Exit.isFailure(exit)) {
          return assert.fail("expected remote_fetch_failed failure");
        }
        const error = Cause.squash(exit.cause);
        assert.instanceOf(error, DelegatedWorktreeError);
        assert.equal(error.code, "remote_fetch_failed");
        assert.include(error.detail, "origin");
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-fetch-fail-"))),
  );

  it.live(
    "OrchestratorMcpService denies worktree isolation for reviewer/inspector and resolves remote default and stacked handoff bases for implementation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-" });
          const bareRemote = path.join(root, "origin.git");
          const seedRepo = path.join(root, "seed");
          const projectRepo = path.join(root, "project");
          const depWorktree = path.join(root, "dep-worktree");

          yield* fs.makeDirectory(bareRemote, { recursive: true });
          yield* runGit(bareRemote, ["init", "--bare", "-b", "main"]);
          yield* initRepoWithCommit(seedRepo, "main", "file.txt", "v1\n", "init");
          yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
          yield* runGit(seedRepo, ["push", "-u", "origin", "main"]);

          yield* runGit(root, ["clone", bareRemote, projectRepo]);
          yield* runGit(projectRepo, ["config", "user.name", "Test"]);
          yield* runGit(projectRepo, ["config", "user.email", "test@example.test"]);

          // Advance remote main past local main.
          const remoteTipSha = yield* commitFile(seedRepo, "file.txt", "v2\n", "remote tip");
          yield* runGit(seedRepo, ["push", "origin", "main"]);

          // Create a stacked dependency worktree branch in projectRepo.
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/dep-wave-1",
            depWorktree,
            "HEAD",
          ]);
          const depSha = yield* commitFile(depWorktree, "dep.txt", "wave1\n", "dep commit");

          const projectId = ProjectId.make("project:mcp-wt");
          const parentThreadId = ThreadId.make("thread:mcp-wt-parent");
          const parentRunId = RunId.make("run:mcp-wt-parent");
          const parentNodeId = NodeId.make("node:mcp-wt-parent");
          const depTaskId = NodeId.make("node:mcp-wt-dep");
          const depChildThreadId = ThreadId.make("thread:mcp-wt-dep-child");
          const codexInstanceId = ProviderInstanceId.make("codex");

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [
              {
                slug: "gpt-5.4",
                name: "GPT-5.4",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const tasksRef = yield* Ref.make<
            ReadonlyArray<{
              readonly id: NodeId;
              readonly threadId: ThreadId;
              readonly origin: "app_owned";
              readonly childThreadId: ThreadId;
              readonly providerInstanceId: ProviderInstanceId;
              readonly driver: string;
              readonly model: string;
              readonly prompt: string;
              readonly status: "completed" | "running";
              readonly result: string | null;
            }>
          >([
            {
              id: depTaskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId: depChildThreadId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Wave 1 task",
              status: "completed",
              result: "done",
            },
          ]);

          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt"),
            requestNamespace: "mcp-wt-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const adapterLayer = ProviderAdapterRegistry.layerFromAdapters([
            {
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () => Effect.die("unused"),
            },
          ]);

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-"),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map(
                    (tasks) =>
                      ({
                        thread: {
                          id: threadId,
                          projectId,
                          title: threadId === parentThreadId ? "Parent" : "Child",
                          worktreePath: threadId === depChildThreadId ? depWorktree : null,
                          branch: threadId === depChildThreadId ? "ec/dep-wave-1" : "main",
                          lineage: {
                            rootThreadId: parentThreadId,
                            parentThreadId: threadId === parentThreadId ? null : parentThreadId,
                            relationshipToParent: threadId === parentThreadId ? null : "subagent",
                          },
                          createdBy: "user",
                          creationSource: "web",
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          runtimeMode: "full-access",
                          interactionMode: "default",
                        },
                        runs:
                          threadId === parentThreadId
                            ? [
                                {
                                  id: parentRunId,
                                  ordinal: 1,
                                  status: "running",
                                  rootNodeId: parentNodeId,
                                  providerInstanceId: codexInstanceId,
                                  modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                                },
                              ]
                            : [],
                        contextTransfers: [],
                        subagents: threadId === parentThreadId ? tasks : [],
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      }) as unknown as OrchestrationV2ThreadProjection,
                  ),
                ),
              getThreadShell: (threadId) =>
                Effect.succeed(
                  threadId === depChildThreadId
                    ? ({
                        id: depChildThreadId,
                        projectId,
                        title: "Wave 1",
                        worktreePath: depWorktree,
                        branch: "ec/dep-wave-1",
                      } as never)
                    : null,
                ),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:mcp-wt-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:mcp-wt-child-${current.length + 1}`),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "completed" as const,
                      result: "done",
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
                reviewer: { instanceId: codexInstanceId, model: "gpt-5.4" },
                inspector: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            adapterLayer,
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "MCP WT Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            // Reviewer worktree isolation is denied.
            const reviewDenied = yield* Effect.exit(
              service.delegateTask(scope, {
                role: "review",
                isolation: "worktree",
                task: "Audit diff.",
                mode: "async",
                clientRequestId: "review-wt-denied",
              }),
            );
            if (!Exit.isFailure(reviewDenied)) {
              return assert.fail("expected reviewer worktree denial");
            }
            assert.include(String(Cause.squash(reviewDenied.cause)), "Independent Reviewer");

            // Inspector worktree isolation remains denied.
            const inspectorDenied = yield* Effect.exit(
              service.delegateTask(scope, {
                role: "inspector",
                isolation: "worktree",
                task: "Inspect codebase.",
                mode: "async",
                clientRequestId: "inspector-wt-denied",
              }),
            );
            if (!Exit.isFailure(inspectorDenied)) {
              return assert.fail("expected inspector worktree denial");
            }
            assert.include(String(Cause.squash(inspectorDenied.cause)), "Leaf Inspector");

            // Independent implementation worktree fetches remote default tip.
            const independent = yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "worktree",
              title: "Independent Feature",
              task: "Implement independent feature.",
              mode: "async",
              clientRequestId: "impl-independent",
            });
            assert.equal(independent.baseSha, remoteTipSha);

            // Stacked implementation worktree with handoffTaskIds starts from dependency worktree branch.
            const stacked = yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "worktree",
              title: "Stacked Feature",
              task: "Build on wave 1.",
              handoffTaskIds: [depTaskId],
              mode: "async",
              clientRequestId: "impl-stacked",
            });
            assert.equal(stacked.baseSha, depSha);

            for (const task of [
              "Repair audit logging",
              "Update query pagination",
              "Inspect delegated worktree recovery handling for remote fetch",
              "Inspect delegated worktree recovery handling for local resume",
              "Inspect recovery\nCheck remote fetch",
              "Inspect recovery\nCheck local resume",
            ]) {
              yield* service.delegateTask(scope, { task, isolation: "worktree", mode: "async" });
            }
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (cmd): cmd is Extract<ObservedDispatchedCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 8);
          const untitled = requests.slice(2);
          for (const request of untitled) {
            assert.isUndefined(request.title);
            assert.match(
              request.childMessage ?? "",
              /^SIM memory:[\s\S]*Read AGENTS\.md and ec_lesson_read/,
            );
          }
          const branches = untitled.map((request) => request.workspaceStrategy?.branch);
          assert.deepEqual(branches.slice(0, 2), [
            "ec/repair-audit-logging",
            "ec/update-query-pagination",
          ]);
          assert.deepEqual(
            [new Set(branches.slice(2, 4)).size, new Set(branches.slice(4, 6)).size],
            [2, 2],
            "distinct candidates for truncated lines and multiline tasks",
          );
          assert.deepEqual(requests[0]!.workspaceStrategy, {
            type: "worktree",
            baseRef: remoteTipSha,
            branch: "ec/independent-feature",
            startFromOrigin: false,
          });
          assert.deepEqual(requests[1]!.workspaceStrategy, {
            type: "worktree",
            baseRef: depSha,
            branch: "ec/stacked-feature",
            startFromOrigin: false,
          });
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-outer-"))),
  );

  it.live(
    "resolves remote advertised HEAD when remote default switches from main to release with stale origin/HEAD",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-remote-switch-" });
          const bareRemote = path.join(root, "origin.git");
          const seedRepo = path.join(root, "seed");
          const parentRepo = path.join(root, "parent");

          yield* fs.makeDirectory(bareRemote, { recursive: true });
          yield* runGit(bareRemote, ["init", "--bare", "-b", "main"]);
          const mainSha = yield* initRepoWithCommit(
            seedRepo,
            "main",
            "app.txt",
            "main-v1\n",
            "main commit",
          );
          yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
          yield* runGit(seedRepo, ["push", "-u", "origin", "main"]);

          // Clone while remote HEAD is still main so origin/HEAD caches origin/main.
          yield* runGit(root, ["clone", bareRemote, parentRepo]);
          const cachedHead = (yield* runGit(parentRepo, [
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
          ])).stdout.trim();
          assert.equal(cachedHead, "refs/remotes/origin/main");

          // Push a divergent release branch and switch bare remote HEAD to release while main stays at mainSha.
          yield* runGit(seedRepo, ["checkout", "-b", "release"]);
          const releaseSha = yield* commitFile(
            seedRepo,
            "release.txt",
            "release-v2\n",
            "release commit",
          );
          assert.notEqual(releaseSha, mainSha);
          yield* runGit(seedRepo, ["push", "-u", "origin", "release"]);
          yield* runGit(root, [
            "--git-dir",
            bareRemote,
            "symbolic-ref",
            "HEAD",
            "refs/heads/release",
          ]);

          const provisioned = yield* provisionDelegatedWorktree(git, {
            cwd: parentRepo,
            title: "Switched Remote Default",
            path: path.join(root, "wt-release"),
          });
          assert.equal(provisioned.base.source, "remote_default");
          assert.equal(provisioned.base.defaultBranch, "release");
          assert.equal(provisioned.base.baseSha, releaseSha);
          assert.notEqual(provisioned.base.baseSha, mainSha);
          const childHead = (yield* runGit(provisioned.worktree.worktree.path, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          assert.equal(childHead, releaseSha);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-switch-"))),
  );

  it.live(
    "resolves configured local init.defaultBranch (trunk) from a divergent feature checkout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-local-trunk-" });
          const repoDir = path.join(root, "repo");

          const trunkSha = yield* initRepoWithCommit(
            repoDir,
            "trunk",
            "base.txt",
            "trunk-v1\n",
            "trunk commit",
          );
          yield* runGit(repoDir, ["config", "init.defaultBranch", "trunk"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/diverged"]);
          const featureSha = yield* commitFile(
            repoDir,
            "feature.txt",
            "feature-work\n",
            "divergent feature commit",
          );
          assert.notEqual(featureSha, trunkSha);

          const provisioned = yield* provisionDelegatedWorktree(
            {
              ...git,
              execute: (input: GitVcsDriver.ExecuteGitInput) =>
                git.execute({
                  ...input,
                  env: {
                    ...input.env,
                    GIT_CONFIG_COUNT: "0",
                    GIT_CONFIG_NOSYSTEM: "1",
                  },
                }),
            },
            {
              cwd: repoDir,
              title: "Trunk Child Task",
              path: path.join(root, "wt-trunk"),
            },
          );
          assert.equal(provisioned.base.source, "local_default");
          assert.equal(provisioned.base.defaultBranch, "trunk");
          assert.equal(provisioned.base.baseSha, trunkSha);
          const childHead = (yield* runGit(provisioned.worktree.worktree.path, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          assert.equal(childHead, trunkSha);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-trunk-"))),
  );

  it.live(
    "retries suffix when candidate-specific ref conflict (ec/task/subtask) blocks ec/task instead of blaming refs/heads/ec",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-df-conflict-" });
          const repoDir = path.join(root, "repo");
          const mainSha = yield* initRepoWithCommit(repoDir, "main", "a.txt", "1\n", "init");

          // Create nested ref ec/task/subtask; refs/heads/ec does NOT exist as a ref.
          yield* runGit(repoDir, ["branch", "ec/task/subtask", mainSha]);

          const created = yield* createDelegatedWorktreeWithRetry(git, {
            cwd: repoDir,
            startRef: mainSha,
            baseBranch: "ec/task",
            path: path.join(root, "wt-task-2"),
          });
          assert.equal(created.branch, "ec/task-2");
          assert.equal(created.attempts, 2);

          // A deeper ancestor ref (ec/parent) blocking ec/parent/task reports refs/heads/ec/parent, not refs/heads/ec.
          yield* runGit(repoDir, ["branch", "ec/parent", mainSha]);
          const ancestorConflict = yield* Effect.exit(
            createDelegatedWorktreeWithRetry(git, {
              cwd: repoDir,
              startRef: mainSha,
              baseBranch: "ec/parent/task",
              path: path.join(root, "wt-parent-blocked"),
            }),
          );
          if (!Exit.isFailure(ancestorConflict)) {
            return assert.fail("expected ref_namespace_conflict for refs/heads/ec/parent");
          }
          const conflictError = Cause.squash(ancestorConflict.cause);
          assert.instanceOf(conflictError, DelegatedWorktreeError);
          assert.equal(conflictError.code, "ref_namespace_conflict");
          assert.include(conflictError.detail, "refs/heads/ec/parent");
          assert.notInclude(conflictError.detail, 'local ref "refs/heads/ec"');
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-df-"))),
  );

  it.effect(
    "propagates remote discovery failures and unimplemented GitVcsDriver defects instead of treating them as no-remote",
    () =>
      Effect.gen(function* () {
        const fakeSha = "1111111111111111111111111111111111111111";

        // Typed GitCommandError during remote discovery must fail, not fall back to local_default.
        const failingDiscoveryGit = {
          resolveCommit: () => Effect.succeed({ commitSha: fakeSha }),
          resolveDefaultBranchName: () => Effect.succeed(null),
          fetchWorktreeBaseCommit: () => Effect.succeed(null),
          execute: () =>
            Effect.fail(
              new GitCommandError({
                operation: "delegatedWorktree.listRemotes",
                command: "git remote",
                cwd: "/repo",
                detail: "fatal: dubious ownership in repository",
              }),
            ),
        };
        const discoveryExit = yield* Effect.exit(
          resolveDelegatedWorktreeBase(failingDiscoveryGit, { cwd: "/repo" }),
        );
        if (!Exit.isFailure(discoveryExit)) {
          return assert.fail("expected remote discovery failure to propagate");
        }
        const discoveryError = Cause.squash(discoveryExit.cause);
        assert.instanceOf(discoveryError, DelegatedWorktreeError);
        assert.equal(discoveryError.code, "remote_discovery_failed");
        assert.include(discoveryError.detail, "dubious ownership");

        // Unimplemented mock defects must die instead of being treated as no-remote.
        const partialMockLayer = Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveCommit: () => Effect.succeed({ commitSha: fakeSha }),
        });
        const defectExit = yield* Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          return yield* resolveDelegatedWorktreeBase(git, { cwd: "/repo" });
        }).pipe(Effect.provide(partialMockLayer), Effect.exit);
        if (!Exit.isFailure(defectExit)) {
          return assert.fail("expected unimplemented mock defect to propagate");
        }
        assert.isTrue(Cause.hasDies(defectExit.cause));
      }),
  );

  it.live(
    "OrchestratorMcpService blocks worktree launch when handoff task or child-shell lookup fails",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-lookup-fail-" });
          const projectRepo = path.join(root, "repo");
          yield* initRepoWithCommit(projectRepo, "main", "a.txt", "1\n", "init");

          const projectId = ProjectId.make("project:mcp-lookup-fail");
          const parentThreadId = ThreadId.make("thread:mcp-lookup-parent");
          const depChildThreadId = ThreadId.make("thread:mcp-lookup-dep-child");
          const depTaskId = NodeId.make("node:mcp-lookup-dep-task");
          const parentRunId = RunId.make("run:mcp-lookup-parent-1");
          const parentNodeId = NodeId.make("node:mcp-lookup-parent-1");
          const codexInstanceId = ProviderInstanceId.make("codex");

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [
              {
                slug: "gpt-5.4",
                name: "GPT-5.4",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
          const failModeRef = yield* Ref.make<"handoff_lookup" | "shell_lookup">("handoff_lookup");
          const subagentLookupCountRef = yield* Ref.make(0);

          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-lookup"),
            requestNamespace: "mcp-lookup-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-lookup",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const adapterLayer = ProviderAdapterRegistry.layerFromAdapters([
            {
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () => Effect.die("unused"),
            },
          ]);

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-lookup-"),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId, fields, options) =>
                Effect.gen(function* () {
                  const failMode = yield* Ref.get(failModeRef);
                  if (
                    (fields as ReadonlyArray<string>).includes("subagents") &&
                    options?.subagentIds?.includes(depTaskId)
                  ) {
                    const attempt = yield* Ref.updateAndGet(
                      subagentLookupCountRef,
                      (count) => count + 1,
                    );
                    if (failMode === "handoff_lookup" && attempt === 2) {
                      return yield* Effect.fail(
                        new Error("simulated subagent lookup failure") as never,
                      );
                    }
                  }
                  return {
                    thread: {
                      id: threadId,
                      projectId,
                      title: "Parent",
                      worktreePath: null,
                      branch: "main",
                      lineage: {
                        rootThreadId: parentThreadId,
                        parentThreadId: null,
                        relationshipToParent: null,
                      },
                      createdBy: "user",
                      creationSource: "web",
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                    runs: [
                      {
                        id: parentRunId,
                        ordinal: 1,
                        status: "running",
                        rootNodeId: parentNodeId,
                        providerInstanceId: codexInstanceId,
                        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      },
                    ],
                    contextTransfers: [],
                    subagents: [
                      {
                        id: depTaskId,
                        threadId: parentThreadId,
                        origin: "app_owned" as const,
                        childThreadId: depChildThreadId,
                        providerInstanceId: codexInstanceId,
                        driver: "codex",
                        model: "gpt-5.4",
                        prompt: "Wave 1",
                        status: "completed" as const,
                        result: "done",
                      },
                    ],
                    messages: [],
                    nodes: [],
                    providerThreads: [],
                    providerTurns: [],
                    runtimeRequests: [],
                    turnItems: [],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              getThreadShell: (threadId) =>
                Effect.gen(function* () {
                  const failMode = yield* Ref.get(failModeRef);
                  if (failMode === "shell_lookup" && threadId === depChildThreadId) {
                    return yield* Effect.fail(
                      new Error("simulated child shell lookup failure") as never,
                    );
                  }
                  return null;
                }),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Ref.update(dispatched, (prev) => [...prev, command]).pipe(
                  Effect.as({ sequence: 1, storedEvents: [] } as never),
                ),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            adapterLayer,
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "Lookup Fail Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            // 1. Failed handoff task lookup prevents dispatch.
            const handoffFail = yield* Effect.exit(
              service.delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                title: "Dependent After Handoff Failure",
                task: "Build on prerequisite.",
                handoffTaskIds: [depTaskId],
                mode: "async",
                clientRequestId: "dep-handoff-fail",
              }),
            );
            if (!Exit.isFailure(handoffFail)) {
              return assert.fail("expected handoff task lookup failure to prevent dispatch");
            }
            assert.include(
              String(Cause.squash(handoffFail.cause)),
              "simulated subagent lookup failure",
            );

            // 2. Failed child-shell lookup prevents dispatch.
            yield* Ref.set(failModeRef, "shell_lookup");
            const shellFail = yield* Effect.exit(
              service.delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                title: "Dependent After Shell Failure",
                task: "Build on prerequisite.",
                handoffTaskIds: [depTaskId],
                mode: "async",
                clientRequestId: "dep-shell-fail",
              }),
            );
            if (!Exit.isFailure(shellFail)) {
              return assert.fail("expected child shell lookup failure to prevent dispatch");
            }
            assert.include(
              String(Cause.squash(shellFail.cause)),
              "simulated child shell lookup failure",
            );
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (cmd) => cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 0);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-lookup-outer-"))),
  );

  it.live(
    "OrchestratorMcpService fails before dispatch when a handoff child shell is missing instead of falling back to project default",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-null-shell-" });
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "file.txt",
            "v1\n",
            "init",
          );
          yield* runGit(projectRepo, ["checkout", "-b", "side-commit"]);
          const verifiedSameRootSha = yield* commitFile(
            projectRepo,
            "same-root.txt",
            "same-root-v2\n",
            "same-root commit",
          );
          yield* runGit(projectRepo, ["checkout", "main"]);
          assert.notEqual(verifiedSameRootSha, mainSha);

          const projectId = ProjectId.make("project:mcp-wt-null-shell");
          const parentThreadId = ThreadId.make("thread:mcp-wt-null-shell-parent");
          const parentRunId = RunId.make("run:mcp-wt-null-shell-parent");
          const parentNodeId = NodeId.make("node:mcp-wt-null-shell-parent");
          const depTaskId = NodeId.make("node:mcp-wt-null-shell-dep");
          const depChildThreadId = ThreadId.make("thread:mcp-wt-null-shell-dep-child");
          const sameRootBadTaskId = NodeId.make("node:mcp-wt-null-shell-same-root-bad");
          const sameRootBadChildThreadId = ThreadId.make(
            "thread:mcp-wt-null-shell-same-root-bad-child",
          );
          const sameRootGoodTaskId = NodeId.make("node:mcp-wt-null-shell-same-root-good");
          const sameRootGoodChildThreadId = ThreadId.make(
            "thread:mcp-wt-null-shell-same-root-good-child",
          );
          const codexInstanceId = ProviderInstanceId.make("codex");

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const tasksRef = yield* Ref.make<
            ReadonlyArray<{
              readonly id: NodeId;
              readonly threadId: ThreadId;
              readonly origin: "app_owned";
              readonly childThreadId: ThreadId;
              readonly providerInstanceId: ProviderInstanceId;
              readonly driver: string;
              readonly model: string;
              readonly prompt: string;
              readonly status: "completed" | "running";
              readonly result: string | null;
            }>
          >([
            {
              id: depTaskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId: depChildThreadId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Wave 1 task",
              status: "completed",
              result: "Completed wave 1 work.",
            },
            {
              id: sameRootBadTaskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId: sameRootBadChildThreadId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Wave 1 same-root bad SHA task",
              status: "completed",
              result: "Completed same-root task with unverifiable SHA.",
            },
            {
              id: sameRootGoodTaskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId: sameRootGoodChildThreadId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Wave 1 same-root verified SHA task",
              status: "completed",
              result: "Completed same-root task with verified SHA.",
            },
          ]);
          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt-null-shell"),
            requestNamespace: "mcp-wt-null-shell-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt-null-shell",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const adapterLayer = ProviderAdapterRegistry.layerFromAdapters([
            {
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () => Effect.die("unused"),
            },
          ]);

          const configLayer = ServerConfig.layerTest(projectRepo, {
            prefix: "delegated-wt-mcp-null-shell-cfg-",
          }).pipe(Layer.provide(NodeServices.layer));
          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-null-shell-"),
            configLayer,
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: () =>
                Ref.get(tasksRef).pipe(
                  Effect.map(
                    (tasks) =>
                      ({
                        thread: {
                          id: parentThreadId,
                          projectId,
                          title: "Parent",
                          worktreePath: null,
                          branch: "main",
                          lineage: {
                            rootThreadId: parentThreadId,
                            parentThreadId: null,
                            relationshipToParent: null,
                          },
                          createdBy: "user",
                          creationSource: "web",
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          runtimeMode: "full-access",
                          interactionMode: "default",
                        },
                        runs: [
                          {
                            id: parentRunId,
                            ordinal: 1,
                            status: "running",
                            rootNodeId: parentNodeId,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents: tasks,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      }) as unknown as OrchestrationV2ThreadProjection,
                  ),
                ),
              getThreadShell: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? ({
                        id: parentThreadId,
                        projectId,
                        title: "Parent",
                        worktreePath: null,
                        branch: "main",
                        deletedAt: null,
                        delegatedFrom: null,
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId: null,
                          relationshipToParent: null,
                        },
                      } as never)
                    : null,
                ),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:mcp-wt-null-shell-dispatched-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(
                        `thread:mcp-wt-null-shell-dispatched-${current.length + 1}`,
                      ),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: {
                coder: { instanceId: codexInstanceId, model: "gpt-5.4" },
              },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            adapterLayer,
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "Missing Shell Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          const unverifiableSha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
          yield* Effect.gen(function* () {
            const receiptScope = yield* teamScratchpadScope(parentThreadId);
            yield* recordTeamCompletionReceipt(
              receiptScope,
              decodeCompletionReceipt({
                id: "rcpt_same_root_bad",
                taskId: sameRootBadTaskId,
                childThreadId: sameRootBadChildThreadId,
                ownerRole: "coder",
                baseSha: mainSha,
                headSha: unverifiableSha,
                root: projectRepo,
                files: ["file.txt"],
                additions: 1,
                deletions: 0,
                status: "passed",
                checks: [],
                completedAt: "2026-11-27T12:00:00.000Z",
              }),
            );
            yield* recordTeamCompletionReceipt(
              receiptScope,
              decodeCompletionReceipt({
                id: "rcpt_same_root_good",
                taskId: sameRootGoodTaskId,
                childThreadId: sameRootGoodChildThreadId,
                ownerRole: "coder",
                baseSha: mainSha,
                headSha: verifiedSameRootSha,
                root: projectRepo,
                files: ["same-root.txt"],
                additions: 1,
                deletions: 0,
                status: "passed",
                checks: [],
                completedAt: "2026-11-27T12:01:00.000Z",
              }),
            );

            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const noReceiptExit = yield* Effect.exit(
              service.delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                title: "Dependent With Missing Shell",
                task: "Build on completed prerequisite whose shell is missing.",
                handoffTaskIds: [depTaskId],
                mode: "async",
                clientRequestId: "dep-missing-shell",
              }),
            );
            if (!Exit.isFailure(noReceiptExit)) {
              return assert.fail("expected missing child shell to fail before dispatch");
            }
            assert.include(String(Cause.squash(noReceiptExit.cause)), depChildThreadId);

            // Same-root receipt whose recorded SHA cannot be verified must reject before dispatch.
            const sameRootBadExit = yield* Effect.exit(
              service.delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                title: "Dependent With Unverifiable Same Root Receipt",
                task: "Build on prerequisite with same-root receipt and missing commit.",
                handoffTaskIds: [sameRootBadTaskId],
                mode: "async",
                clientRequestId: "dep-same-root-bad-sha",
              }),
            );
            if (!Exit.isFailure(sameRootBadExit)) {
              return assert.fail(
                "expected same-root receipt with unverifiable SHA to fail before dispatch",
              );
            }
            assert.include(String(Cause.squash(sameRootBadExit.cause)), unverifiableSha);

            const preGoodRequests = (yield* Ref.get(dispatched)).filter(
              (cmd) => cmd.type === "delegated_task.request",
            );
            assert.lengthOf(preGoodRequests, 0);

            // Same-root receipt with a verified commit SHA must use that recorded SHA rather than project default.
            const sameRootGood = yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "worktree",
              title: "Dependent With Verified Same Root Receipt",
              task: "Build on prerequisite with same-root receipt and verified commit.",
              handoffTaskIds: [sameRootGoodTaskId],
              mode: "async",
              clientRequestId: "dep-same-root-good-sha",
            });
            assert.equal(sameRootGood.baseSha, verifiedSameRootSha);
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 1);
          assert.deepEqual(requests[0]!.workspaceStrategy, {
            type: "worktree",
            baseRef: verifiedSameRootSha,
            branch: "ec/dependent-with-verified-same-root-receipt",
            startFromOrigin: false,
          });
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-null-shell-outer-"))),
  );

  it.live(
    "fetches and verifies remote advertised detached HEAD instead of falling back to stale cached origin/HEAD",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-remote-detached-" });
          const bareRemote = path.join(root, "origin.git");
          const seedRepo = path.join(root, "seed");
          const parentRepo = path.join(root, "parent");

          yield* fs.makeDirectory(bareRemote, { recursive: true });
          yield* runGit(bareRemote, ["init", "--bare", "-b", "main"]);
          const mainSha = yield* initRepoWithCommit(
            seedRepo,
            "main",
            "app.txt",
            "main-v1\n",
            "main commit",
          );
          yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
          yield* runGit(seedRepo, ["push", "-u", "origin", "main"]);

          // Clone while remote HEAD points to main so origin/HEAD caches refs/remotes/origin/main.
          yield* runGit(root, ["clone", bareRemote, parentRepo]);
          const cachedHead = (yield* runGit(parentRepo, [
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
          ])).stdout.trim();
          assert.equal(cachedHead, "refs/remotes/origin/main");

          // Push a divergent commit and detach bare remote HEAD directly to that commit.
          yield* runGit(seedRepo, ["checkout", "-b", "detached-target"]);
          const detachedSha = yield* commitFile(
            seedRepo,
            "detached.txt",
            "detached-v2\n",
            "divergent detached HEAD commit",
          );
          assert.notEqual(detachedSha, mainSha);
          yield* runGit(seedRepo, ["push", "origin", "detached-target"]);
          yield* runGit(root, [
            "--git-dir",
            bareRemote,
            "update-ref",
            "--no-deref",
            "HEAD",
            detachedSha,
          ]);

          const provisioned = yield* provisionDelegatedWorktree(git, {
            cwd: parentRepo,
            title: "Detached Remote Head Child",
            path: path.join(root, "wt-detached-remote"),
          });
          assert.equal(provisioned.base.source, "remote_default");
          assert.equal(provisioned.base.baseSha, detachedSha);
          assert.notEqual(provisioned.base.baseSha, mainSha);
          assert.isUndefined(provisioned.base.defaultBranch);
          const childHead = (yield* runGit(provisioned.worktree.worktree.path, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          assert.equal(childHead, detachedSha);
          assert.equal(
            yield* fs.readFileString(path.join(provisioned.worktree.worktree.path, "detached.txt")),
            "detached-v2\n",
          );
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-detached-"))),
  );

  it.live(
    "respects Git effective init.defaultBranch config precedence across competing scopes with divergent branch tips",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-config-precedence-" });
          const repoDir = path.join(root, "repo");
          const globalConfigPath = path.join(root, "global.gitconfig");

          const mainSha = yield* initRepoWithCommit(repoDir, "main", "base.txt", "main\n", "main");
          yield* runGit(repoDir, ["checkout", "-b", "trunk"]);
          const trunkSha = yield* commitFile(repoDir, "trunk.txt", "trunk\n", "trunk commit");
          yield* runGit(repoDir, ["checkout", "-b", "release", mainSha]);
          const releaseSha = yield* commitFile(
            repoDir,
            "release.txt",
            "release\n",
            "release commit",
          );
          yield* runGit(repoDir, ["checkout", "-b", "feature/diverged", mainSha]);
          const featureSha = yield* commitFile(
            repoDir,
            "feature.txt",
            "feature\n",
            "feature commit",
          );
          assert.notEqual(trunkSha, mainSha);
          assert.notEqual(releaseSha, trunkSha);
          assert.notEqual(releaseSha, mainSha);
          assert.notEqual(featureSha, releaseSha);

          // Local config sets init.defaultBranch=trunk; global sets main.
          yield* runGit(repoDir, ["config", "--local", "init.defaultBranch", "trunk"]);
          yield* fs.writeFileString(globalConfigPath, "[init]\n\tdefaultBranch = main\n");

          const withGitEnv = (env: NodeJS.ProcessEnv) => ({
            ...git,
            execute: (input: GitVcsDriver.ExecuteGitInput) =>
              git.execute({ ...input, env: { ...input.env, ...env } }),
          });

          // Without command override, local (trunk) overrides global (main).
          const localWins = yield* resolveDelegatedWorktreeBase(
            withGitEnv({
              GIT_CONFIG_GLOBAL: globalConfigPath,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_COUNT: "0",
            }),
            { cwd: repoDir },
          );
          assert.equal(localWins.source, "local_default");
          assert.equal(localWins.defaultBranch, "trunk");
          assert.equal(localWins.baseSha, trunkSha);

          // Command-scope override (release) outranks local (trunk) and global (main).
          const provisioned = yield* provisionDelegatedWorktree(
            withGitEnv({
              GIT_CONFIG_GLOBAL: globalConfigPath,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "init.defaultBranch",
              GIT_CONFIG_VALUE_0: "release",
            }),
            {
              cwd: repoDir,
              title: "Command Scope Override Child",
              path: path.join(root, "wt-command-override"),
            },
          );
          assert.equal(provisioned.base.source, "local_default");
          assert.equal(provisioned.base.defaultBranch, "release");
          assert.equal(provisioned.base.baseSha, releaseSha);
          const childHead = (yield* runGit(provisioned.worktree.worktree.path, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          assert.equal(childHead, releaseSha);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-config-scope-"))),
  );

  it.live(
    "propagates reference-transaction hook rejections immediately without exhausting branch retries while still retrying concurrent contention",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ref-tx-hook-" });
          const repoDir = path.join(root, "repo");
          const hooksDir = path.join(root, "hooks");
          const hookLogPath = path.join(root, "hook-invocations.log");

          const mainSha = yield* initRepoWithCommit(repoDir, "main", "a.txt", "1\n", "init");

          // Install a reference-transaction hook that rejects every prepared branch transaction.
          yield* fs.makeDirectory(hooksDir, { recursive: true });
          const hookScriptPath = path.join(hooksDir, "reference-transaction");
          const posixLogPath = hookLogPath.replaceAll("\\", "/");
          yield* fs.writeFileString(
            hookScriptPath,
            `#!/bin/sh\nif [ "$1" = "prepared" ]; then\n  echo "rejected" >> "${posixLogPath}"\n  exit 1\nfi\nexit 0\n`,
          );
          yield* fs.chmod(hookScriptPath, 0o755);
          yield* runGit(repoDir, ["config", "core.hooksPath", hooksDir]);

          const rejectedExit = yield* Effect.exit(
            createDelegatedWorktreeWithRetry(git, {
              cwd: repoDir,
              startRef: mainSha,
              baseBranch: "ec/hook-rejected",
              path: path.join(root, "wt-hook-rejected"),
            }),
          );
          if (!Exit.isFailure(rejectedExit)) {
            return assert.fail("expected reference-transaction hook rejection to fail immediately");
          }
          const rejectedError = Cause.squash(rejectedExit.cause);
          assert.isFalse(isDelegatedWorktreeError(rejectedError));
          assert.instanceOf(rejectedError, GitCommandError);
          assert.equal(rejectedError.operation, "GitVcsDriver.createWorktree.createBranch");
          assert.equal(rejectedError.exitCode, 128);
          assert.notInclude(rejectedError.detail, "already exist");
          assert.notInclude(rejectedError.detail, "Delete stale branches");

          const hookLines = (yield* fs.readFileString(hookLogPath))
            .split(/\r?\n/)
            .filter((line) => line.trim().length > 0);
          assert.lengthOf(hookLines, 1);

          // Removing the rejecting hook restores concurrent branch allocation retries.
          yield* runGit(repoDir, ["config", "--unset", "core.hooksPath"]);
          const concurrent = yield* Effect.forEach(
            [1, 2, 3],
            (index) =>
              createDelegatedWorktreeWithRetry(git, {
                cwd: repoDir,
                startRef: mainSha,
                baseBranch: "ec/concurrent-after-hook",
                path: path.join(root, `wt-conc-${index}`),
              }),
            { concurrency: "unbounded" },
          );
          assert.deepEqual(concurrent.map((item) => item.branch).toSorted(), [
            "ec/concurrent-after-hook",
            "ec/concurrent-after-hook-2",
            "ec/concurrent-after-hook-3",
          ]);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-hook-"))),
  );

  it.live(
    "refreshes remote HEAD advertisement when advertised symbolic target disappears between advertisement and fetch without falling back to unadvertised main",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-remote-head-race-" });
          const bareRemote = path.join(root, "origin.git");
          const seedRepo = path.join(root, "seed");
          const parentRepo = path.join(root, "parent");

          yield* fs.makeDirectory(bareRemote, { recursive: true });
          yield* runGit(bareRemote, ["init", "--bare", "-b", "main"]);
          const mainSha = yield* initRepoWithCommit(
            seedRepo,
            "main",
            "base.txt",
            "main-v1\n",
            "main commit",
          );
          yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
          yield* runGit(seedRepo, ["push", "-u", "origin", "main"]);

          yield* runGit(seedRepo, ["checkout", "-b", "obsolete"]);
          const obsoleteSha = yield* commitFile(
            seedRepo,
            "obsolete.txt",
            "obsolete\n",
            "obsolete commit",
          );
          yield* runGit(seedRepo, ["push", "origin", "obsolete"]);

          yield* runGit(seedRepo, ["checkout", "-b", "feature", mainSha]);
          const featureSha = yield* commitFile(
            seedRepo,
            "feature.txt",
            "feature-v2\n",
            "feature commit",
          );
          yield* runGit(seedRepo, ["push", "origin", "feature"]);
          assert.notEqual(featureSha, mainSha);
          assert.notEqual(featureSha, obsoleteSha);

          // Remote initially advertises HEAD -> refs/heads/obsolete while main also exists.
          yield* runGit(root, [
            "--git-dir",
            bareRemote,
            "symbolic-ref",
            "HEAD",
            "refs/heads/obsolete",
          ]);
          yield* runGit(root, ["clone", bareRemote, parentRepo]);

          let switchedRemote = false;
          const racingGit: GitVcsDriver.GitVcsDriver["Service"] = {
            ...git,
            fetchWorktreeBaseCommit: (input) =>
              Effect.gen(function* () {
                if (!switchedRemote && input.remote?.branchName === "obsolete") {
                  switchedRemote = true;
                  yield* git.execute({
                    operation: "test.switchRemoteHead",
                    cwd: root,
                    args: ["--git-dir", bareRemote, "symbolic-ref", "HEAD", "refs/heads/feature"],
                  });
                  yield* git.execute({
                    operation: "test.deleteObsoleteRemoteBranch",
                    cwd: root,
                    args: ["--git-dir", bareRemote, "branch", "-D", "obsolete"],
                  });
                }
                return yield* git.fetchWorktreeBaseCommit(input);
              }),
          };

          const provisioned = yield* provisionDelegatedWorktree(racingGit, {
            cwd: parentRepo,
            title: "Refreshed Remote Target",
            path: path.join(root, "wt-refreshed-target"),
          });
          assert.isTrue(switchedRemote);
          assert.equal(provisioned.base.source, "remote_default");
          assert.equal(provisioned.base.defaultBranch, "feature");
          assert.equal(provisioned.base.baseSha, featureSha);
          assert.notEqual(provisioned.base.baseSha, mainSha);
          assert.equal(
            (yield* runGit(provisioned.worktree.worktree.path, [
              "rev-parse",
              "HEAD",
            ])).stdout.trim(),
            featureSha,
          );
          assert.equal(
            yield* fs.readFileString(path.join(provisioned.worktree.worktree.path, "feature.txt")),
            "feature-v2\n",
          );

          // If the advertised symbolic target disappears without a valid replacement HEAD, fail instead of substituting main.
          yield* runGit(seedRepo, ["checkout", "-b", "ephemeral-target", mainSha]);
          yield* commitFile(seedRepo, "ephemeral.txt", "ephemeral\n", "ephemeral commit");
          yield* runGit(seedRepo, ["push", "origin", "ephemeral-target"]);
          yield* runGit(root, [
            "--git-dir",
            bareRemote,
            "symbolic-ref",
            "HEAD",
            "refs/heads/ephemeral-target",
          ]);
          let deletedEphemeral = false;
          const disappearingGit: GitVcsDriver.GitVcsDriver["Service"] = {
            ...git,
            fetchWorktreeBaseCommit: (input) =>
              Effect.gen(function* () {
                if (!deletedEphemeral && input.remote?.branchName === "ephemeral-target") {
                  deletedEphemeral = true;
                  yield* git.execute({
                    operation: "test.deleteEphemeralRemoteBranch",
                    cwd: root,
                    args: [
                      "--git-dir",
                      bareRemote,
                      "update-ref",
                      "-d",
                      "refs/heads/ephemeral-target",
                    ],
                  });
                }
                return yield* git.fetchWorktreeBaseCommit(input);
              }),
          };
          const danglingExit = yield* Effect.exit(
            resolveDelegatedWorktreeBase(disappearingGit, { cwd: parentRepo }),
          );
          assert.isTrue(deletedEphemeral);
          if (!Exit.isFailure(danglingExit)) {
            return assert.fail("expected disappearing advertised remote HEAD to fail");
          }
          const danglingError = Cause.squash(danglingExit.cause);
          assert.instanceOf(danglingError, DelegatedWorktreeError);
          assert.equal(danglingError.code, "remote_default_not_found");
          assert.include(danglingError.detail, "ephemeral-target");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-remote-race-"))),
  );

  it.live(
    "does not revive masked lower-precedence init.defaultBranch when Git effective configured branch is absent",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-config-masked-" });
          const repoDir = path.join(root, "repo");
          const globalConfigPath = path.join(root, "global.gitconfig");

          const mainSha = yield* initRepoWithCommit(repoDir, "main", "base.txt", "main\n", "main");
          yield* runGit(repoDir, ["checkout", "-b", "obsolete"]);
          const obsoleteSha = yield* commitFile(
            repoDir,
            "obsolete.txt",
            "obsolete\n",
            "obsolete commit",
          );
          yield* runGit(repoDir, ["checkout", "-b", "feature/other", mainSha]);
          assert.notEqual(obsoleteSha, mainSha);

          // Local effective config is `missing`, masking global `obsolete`; local fallback must select `main`.
          yield* runGit(repoDir, ["config", "--local", "init.defaultBranch", "missing"]);
          yield* fs.writeFileString(globalConfigPath, "[init]\n\tdefaultBranch = obsolete\n");

          const scopedEnv: NodeJS.ProcessEnv = {
            GIT_CONFIG_GLOBAL: globalConfigPath,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_COUNT: "0",
          };
          const effective = (yield* git.execute({
            operation: "test.effectiveInitDefaultBranch",
            cwd: repoDir,
            args: ["config", "--get", "init.defaultBranch"],
            env: scopedEnv,
          })).stdout.trim();
          assert.equal(effective, "missing");

          const resolved = yield* resolveDelegatedWorktreeBase(
            {
              ...git,
              execute: (input: GitVcsDriver.ExecuteGitInput) =>
                git.execute({ ...input, env: { ...input.env, ...scopedEnv } }),
            },
            { cwd: repoDir },
          );
          assert.equal(resolved.source, "local_default");
          assert.equal(resolved.defaultBranch, "main");
          assert.equal(resolved.baseSha, mainSha);
          assert.notEqual(resolved.baseSha, obsoleteSha);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-config-masked-"))),
  );

  it.live(
    "retries next branch suffix when a pre-existing candidate ref lock exists before the ref is created",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-candidate-lock-" });
          const repoDir = path.join(root, "repo");

          const mainSha = yield* initRepoWithCommit(repoDir, "main", "a.txt", "1\n", "init");
          const lockDir = path.join(repoDir, ".git", "refs", "heads", "ec");
          yield* fs.makeDirectory(lockDir, { recursive: true });
          const lockFile = path.join(lockDir, "busy.lock");
          yield* fs.writeFileString(lockFile, "");

          // Verify the real driver rejects ec/busy with git branch failed while the lock is held.
          const directExit = yield* Effect.exit(
            git.createWorktree({
              cwd: repoDir,
              refName: mainSha,
              newRefName: "ec/busy",
              path: path.join(root, "wt-direct-locked"),
            }),
          );
          assert.isTrue(Exit.isFailure(directExit));

          // Allocation must detect the candidate lock and succeed on ec/busy-2.
          const allocated = yield* createDelegatedWorktreeWithRetry(git, {
            cwd: repoDir,
            startRef: mainSha,
            baseBranch: "ec/busy",
            path: path.join(root, "wt-retry-locked"),
          });
          assert.equal(allocated.branch, "ec/busy-2");
          assert.equal(allocated.attempts, 2);
          const wtHead = (yield* runGit(allocated.worktree.worktree.path, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          assert.equal(wtHead, mainSha);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-candidate-lock-"))),
  );

  it.live(
    "OrchestratorMcpService enforces receipt commit resolution for null childThreadId, live same-root shells, and 64-hex branch-name ambiguity",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-r4-receipts-" });
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "file.txt",
            "v1\n",
            "init",
          );
          yield* runGit(projectRepo, ["checkout", "-b", "divergent-branch"]);
          const divergentSha = yield* commitFile(projectRepo, "divergent.txt", "v2\n", "divergent");
          yield* runGit(projectRepo, ["checkout", "main"]);
          assert.notEqual(divergentSha, mainSha);

          // Create a 64-hex branch name in this SHA-1 repository pointing at mainSha.
          const hex64BranchName = "a".repeat(64);
          yield* runGit(projectRepo, ["branch", hex64BranchName, mainSha]);
          assert.equal(
            (yield* runGit(projectRepo, [
              "rev-parse",
              "--verify",
              `${hex64BranchName}^{commit}`,
            ])).stdout.trim(),
            mainSha,
          );

          const projectId = ProjectId.make("project:mcp-wt-r4-receipts");
          const parentThreadId = ThreadId.make("thread:mcp-wt-r4-parent");
          const parentRunId = RunId.make("run:mcp-wt-r4-parent");
          const parentNodeId = NodeId.make("node:mcp-wt-r4-parent");
          const codexInstanceId = ProviderInstanceId.make("codex");

          const nullNoReceiptId = NodeId.make("node:r4-null-no-receipt");
          const nullWithReceiptId = NodeId.make("node:r4-null-with-receipt");
          const nullBadReceiptId = NodeId.make("node:r4-null-bad-receipt");
          const liveSameRootId = NodeId.make("node:r4-live-same-root");
          const liveSameRootChildId = ThreadId.make("thread:r4-live-same-root-child");
          const liveSameRootPathId = NodeId.make("node:r4-live-same-root-path");
          const liveSameRootPathChildId = ThreadId.make("thread:r4-live-same-root-path-child");
          const hex64MissingShellId = NodeId.make("node:r4-hex64-missing-shell");
          const hex64MissingShellChildId = ThreadId.make("thread:r4-hex64-missing-shell-child");

          const makeTask = (id: NodeId, childThreadId: ThreadId | null, prompt: string) => ({
            id,
            threadId: parentThreadId,
            origin: "app_owned" as const,
            childThreadId,
            providerInstanceId: codexInstanceId,
            driver: "codex",
            model: "gpt-5.4",
            prompt,
            status: "completed" as const,
            result: "done",
          });
          const makeShell = (id: ThreadId, worktreePath: string | null) => ({
            id,
            projectId,
            title: id,
            worktreePath,
            branch: "main",
            deletedAt: null,
            delegatedFrom: null,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId: id === parentThreadId ? null : parentThreadId,
              relationshipToParent: id === parentThreadId ? null : "delegated_task",
            },
          });

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const liveShellPresentRef = yield* Ref.make(true);
          const tasksRef = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([
            makeTask(nullNoReceiptId, null, "Null child without receipt"),
            makeTask(nullWithReceiptId, null, "Null child with verified receipt"),
            makeTask(nullBadReceiptId, null, "Null child with unverifiable receipt"),
            makeTask(liveSameRootId, liveSameRootChildId, "Live same-root null worktreePath"),
            makeTask(
              liveSameRootPathId,
              liveSameRootPathChildId,
              "Live same-root projectRepo path",
            ),
            makeTask(hex64MissingShellId, hex64MissingShellChildId, "Missing-shell 64-hex branch"),
          ]);
          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt-r4-receipts"),
            requestNamespace: "mcp-wt-r4-receipts-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt-r4-receipts",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-r4-"),
            ServerConfig.layerTest(projectRepo, { prefix: "delegated-wt-mcp-r4-cfg-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: () =>
                Ref.get(tasksRef).pipe(
                  Effect.map(
                    (subagents) =>
                      ({
                        thread: {
                          ...makeShell(parentThreadId, null),
                          createdBy: "user",
                          creationSource: "web",
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          runtimeMode: "full-access",
                          interactionMode: "default",
                        },
                        runs: [
                          {
                            id: parentRunId,
                            ordinal: 1,
                            status: "running",
                            rootNodeId: parentNodeId,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      }) as unknown as OrchestrationV2ThreadProjection,
                  ),
                ),
              getThreadShell: (threadId) =>
                Effect.gen(function* () {
                  if (threadId === parentThreadId) return makeShell(parentThreadId, null) as never;
                  if (!(yield* Ref.get(liveShellPresentRef))) return null;
                  if (threadId === liveSameRootChildId) {
                    return makeShell(liveSameRootChildId, null) as never;
                  }
                  if (threadId === liveSameRootPathChildId) {
                    return makeShell(liveSameRootPathChildId, projectRepo) as never;
                  }
                  return null;
                }),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:r4-dispatched-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:r4-dispatched-${current.length + 1}`),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { coder: { instanceId: codexInstanceId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: () => Effect.die("unused"),
              },
            ]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "R4 Receipts Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const receiptScope = yield* teamScratchpadScope(parentThreadId);
            const saveReceipt = (
              id: string,
              taskId: NodeId,
              childThreadId: ThreadId | null,
              headSha: string,
            ) =>
              recordTeamCompletionReceipt(
                receiptScope,
                decodeCompletionReceipt({
                  id,
                  taskId,
                  childThreadId,
                  ownerRole: "coder",
                  baseSha: mainSha,
                  headSha,
                  root: projectRepo,
                  files: ["divergent.txt"],
                  additions: 1,
                  deletions: 0,
                  status: "passed",
                  checks: [],
                  completedAt: "2026-11-27T12:00:00.000Z",
                }),
              );
            yield* saveReceipt("rcpt_null_ok", nullWithReceiptId, null, divergentSha);
            yield* saveReceipt("rcpt_null_bad", nullBadReceiptId, null, "deadbeef".repeat(5));
            yield* saveReceipt("rcpt_live_null", liveSameRootId, liveSameRootChildId, divergentSha);
            yield* saveReceipt(
              "rcpt_live_path",
              liveSameRootPathId,
              liveSameRootPathChildId,
              divergentSha,
            );
            yield* saveReceipt(
              "rcpt_hex64",
              hex64MissingShellId,
              hex64MissingShellChildId,
              hex64BranchName,
            );

            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const tryDelegate = (handoffId: NodeId, clientRequestId: string) =>
              service.delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                title: clientRequestId,
                task: `Build on ${clientRequestId}.`,
                handoffTaskIds: [handoffId],
                mode: "async",
                clientRequestId,
              });

            // Findings 1 & 3 negative probes: all must reject before dispatch.
            assert.isTrue(
              Exit.isFailure(
                yield* Effect.exit(tryDelegate(nullNoReceiptId, "r4-null-no-receipt")),
              ),
            );
            assert.isTrue(
              Exit.isFailure(
                yield* Effect.exit(tryDelegate(nullBadReceiptId, "r4-null-bad-receipt")),
              ),
            );
            assert.isTrue(
              Exit.isFailure(
                yield* Effect.exit(tryDelegate(hex64MissingShellId, "r4-hex64-branch")),
              ),
            );
            assert.lengthOf(
              (yield* Ref.get(dispatched)).filter((cmd) => cmd.type === "delegated_task.request"),
              0,
            );

            // Findings 1 & 2 positive probes: exact divergent SHA with null childThreadId, live shell, and absent shell.
            assert.equal(
              (yield* tryDelegate(nullWithReceiptId, "r4-null-ok")).baseSha,
              divergentSha,
            );
            assert.equal(
              (yield* tryDelegate(liveSameRootId, "r4-live-null")).baseSha,
              divergentSha,
            );
            assert.equal(
              (yield* tryDelegate(liveSameRootPathId, "r4-live-path")).baseSha,
              divergentSha,
            );
            yield* Ref.set(liveShellPresentRef, false);
            assert.equal(
              (yield* tryDelegate(liveSameRootId, "r4-absent-shell")).baseSha,
              divergentSha,
            );
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 4);
          for (const req of requests) {
            assert.deepEqual(req.workspaceStrategy, {
              type: "worktree",
              baseRef: divergentSha,
              branch: buildDelegatedWorktreeBranchName(req),
              startFromOrigin: false,
            });
          }
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-r4-outer-"))),
  );

  it.live(
    "propagates reference-transaction hook rejection once when hook reports remote branch-exists text without local candidate contention",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-hook-remote-exists-" });
          const repoDir = path.join(root, "repo");
          const hooksDir = path.join(root, "hooks");
          const hookLogPath = path.join(root, "hook-remote-exists.log");

          const mainSha = yield* initRepoWithCommit(repoDir, "main", "a.txt", "1\n", "init");

          yield* fs.makeDirectory(hooksDir, { recursive: true });
          const hookScriptPath = path.join(hooksDir, "reference-transaction");
          const posixLogPath = hookLogPath.replaceAll("\\", "/");
          yield* fs.writeFileString(
            hookScriptPath,
            `#!/bin/sh\nif [ "$1" = "prepared" ]; then\n  echo "invoked" >> "${posixLogPath}"\n  echo "fatal: a branch named 'ec/hook-remote-exists' already exists on the remote" >&2\n  exit 1\nfi\nexit 0\n`,
          );
          yield* fs.chmod(hookScriptPath, 0o755);
          yield* runGit(repoDir, ["config", "core.hooksPath", hooksDir]);

          const rejectedExit = yield* Effect.exit(
            createDelegatedWorktreeWithRetry(git, {
              cwd: repoDir,
              startRef: mainSha,
              baseBranch: "ec/hook-remote-exists",
              path: path.join(root, "wt-hook-remote-exists"),
            }),
          );
          if (!Exit.isFailure(rejectedExit)) {
            return assert.fail("expected remote-exists hook rejection to fail immediately");
          }
          const rejectedError = Cause.squash(rejectedExit.cause);
          assert.isFalse(isDelegatedWorktreeError(rejectedError));
          assert.instanceOf(rejectedError, GitCommandError);
          assert.equal(rejectedError.reason, "branch_already_exists");

          const hookLines = (yield* fs.readFileString(hookLogPath))
            .split(/\r?\n/)
            .filter((line) => line.trim().length > 0);
          assert.lengthOf(hookLines, 1);

          // Unsetting the hook and creating a genuine local branch restores normal suffix retry.
          yield* runGit(repoDir, ["config", "--unset", "core.hooksPath"]);
          yield* runGit(repoDir, ["branch", "ec/hook-remote-exists", mainSha]);
          const allocated = yield* createDelegatedWorktreeWithRetry(git, {
            cwd: repoDir,
            startRef: mainSha,
            baseBranch: "ec/hook-remote-exists",
            path: path.join(root, "wt-real-local-conflict"),
          });
          assert.equal(allocated.branch, "ec/hook-remote-exists-2");
          assert.equal(allocated.attempts, 2);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-hook-remote-exists-"))),
  );

  it.live(
    "fetches freshly advertised remote HEAD when the same branch name disappears during fetch and is recreated at a new commit before the next advertisement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-remote-same-name-race-" });
          const bareRemote = path.join(root, "origin.git");
          const seedRepo = path.join(root, "seed");
          const parentRepo = path.join(root, "parent");

          yield* fs.makeDirectory(bareRemote, { recursive: true });
          yield* runGit(bareRemote, ["init", "--bare", "-b", "main"]);
          const mainV1Sha = yield* initRepoWithCommit(
            seedRepo,
            "main",
            "base.txt",
            "v1\n",
            "main v1",
          );
          yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
          yield* runGit(seedRepo, ["push", "-u", "origin", "main"]);
          yield* runGit(root, ["clone", bareRemote, parentRepo]);

          const mainV2Sha = yield* commitFile(seedRepo, "base.txt", "v2\n", "main v2");
          assert.notEqual(mainV2Sha, mainV1Sha);
          yield* runGit(seedRepo, ["push", "origin", "HEAD:refs/heads/main-v2-backup"]);

          let fetchAttempts = 0;
          const racingGit: GitVcsDriver.GitVcsDriver["Service"] = {
            ...git,
            fetchWorktreeBaseCommit: (input) =>
              Effect.gen(function* () {
                fetchAttempts += 1;
                if (fetchAttempts === 1 && input.remote?.branchName === "main") {
                  yield* git.execute({
                    operation: "test.deleteMainDuringFetch",
                    cwd: root,
                    args: ["--git-dir", bareRemote, "update-ref", "-d", "refs/heads/main"],
                  });
                  const firstResult = yield* git.fetchWorktreeBaseCommit(input);
                  assert.isNull(firstResult);
                  yield* git.execute({
                    operation: "test.recreateMainAtV2",
                    cwd: root,
                    args: ["--git-dir", bareRemote, "update-ref", "refs/heads/main", mainV2Sha],
                  });
                  return firstResult;
                }
                return yield* git.fetchWorktreeBaseCommit(input);
              }),
          };

          const provisioned = yield* provisionDelegatedWorktree(racingGit, {
            cwd: parentRepo,
            title: "Recreated Same Name Main",
            path: path.join(root, "wt-recreated-main"),
          });
          assert.equal(fetchAttempts, 2);
          assert.equal(provisioned.base.source, "remote_default");
          assert.equal(provisioned.base.defaultBranch, "main");
          assert.equal(provisioned.base.baseSha, mainV2Sha);
          assert.notEqual(provisioned.base.baseSha, mainV1Sha);
          assert.equal(
            (yield* runGit(provisioned.worktree.worktree.path, [
              "rev-parse",
              "HEAD",
            ])).stdout.trim(),
            mainV2Sha,
          );

          // Bounded termination: repeatedly disappearing same-name branch terminates at max attempts (3).
          let boundedFetchAttempts = 0;
          const perpetuallyRacingGit: GitVcsDriver.GitVcsDriver["Service"] = {
            ...git,
            fetchWorktreeBaseCommit: (input) =>
              Effect.gen(function* () {
                boundedFetchAttempts += 1;
                if (input.remote?.branchName === "main") {
                  yield* git.execute({
                    operation: "test.deleteMainRepeatedly",
                    cwd: root,
                    args: ["--git-dir", bareRemote, "update-ref", "-d", "refs/heads/main"],
                  });
                  const res = yield* git.fetchWorktreeBaseCommit(input);
                  yield* git.execute({
                    operation: "test.recreateMainRepeatedly",
                    cwd: root,
                    args: ["--git-dir", bareRemote, "update-ref", "refs/heads/main", mainV2Sha],
                  });
                  return res;
                }
                return yield* git.fetchWorktreeBaseCommit(input);
              }),
          };
          const exhaustedExit = yield* Effect.exit(
            resolveDelegatedWorktreeBase(perpetuallyRacingGit, { cwd: parentRepo }),
          );
          assert.equal(boundedFetchAttempts, 3);
          if (!Exit.isFailure(exhaustedExit)) {
            return assert.fail("expected perpetually disappearing same-name remote HEAD to fail");
          }
          const exhaustedError = Cause.squash(exhaustedExit.cause);
          assert.instanceOf(exhaustedError, DelegatedWorktreeError);
          assert.equal(exhaustedError.code, "remote_default_not_found");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-remote-same-name-"))),
  );

  it.live("propagates post-checkout hook rejection once without retrying branch allocation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-post-checkout-hook-" });
        const repoDir = path.join(root, "repo");
        const hooksDir = path.join(root, "hooks");
        const hookLogPath = path.join(root, "post-checkout.log");

        const mainSha = yield* initRepoWithCommit(repoDir, "main", "a.txt", "1\n", "init");

        yield* fs.makeDirectory(hooksDir, { recursive: true });
        const hookScriptPath = path.join(hooksDir, "post-checkout");
        const posixLogPath = hookLogPath.replaceAll("\\", "/");
        yield* fs.writeFileString(
          hookScriptPath,
          `#!/bin/sh\necho "invoked" >> "${posixLogPath}"\necho "fatal: a branch named 'ec/post-checkout-rejected' already exists on the remote" >&2\nexit 1\n`,
        );
        yield* fs.chmod(hookScriptPath, 0o755);
        yield* runGit(repoDir, ["config", "core.hooksPath", hooksDir]);

        const rejectedExit = yield* Effect.exit(
          createDelegatedWorktreeWithRetry(git, {
            cwd: repoDir,
            startRef: mainSha,
            baseBranch: "ec/post-checkout-rejected",
            path: null,
            maxAttempts: 3,
          }),
        );
        if (!Exit.isFailure(rejectedExit)) {
          return assert.fail("expected post-checkout hook rejection to fail immediately");
        }
        const rejectedError = Cause.squash(rejectedExit.cause);
        assert.isFalse(isDelegatedWorktreeError(rejectedError));
        assert.instanceOf(rejectedError, GitCommandError);
        assert.equal(rejectedError.operation, "GitVcsDriver.createWorktree");
        assert.equal(rejectedError.reason, "branch_already_exists");
        assert.notInclude(rejectedError.detail, "after 3 attempts");
        assert.notInclude(rejectedError.detail, "Delete stale branches");

        const hookLines = (yield* fs.readFileString(hookLogPath))
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0);
        assert.lengthOf(hookLines, 1);

        const suffixBranches = (yield* runGit(repoDir, [
          "branch",
          "--list",
          "ec/post-checkout-rejected-*",
        ])).stdout.trim();
        assert.equal(suffixBranches, "");
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-post-checkout-hook-"))),
  );

  it.live(
    "provisionDelegatedWorktree forwards requireExactCommitId and rejects 64-hex branch names before worktree creation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-provision-exact-sha-" });
          const repoDir = path.join(root, "repo");

          const mainSha = yield* initRepoWithCommit(repoDir, "main", "a.txt", "1\n", "init");
          const hex64BranchName = "a".repeat(64);
          yield* runGit(repoDir, ["branch", hex64BranchName, mainSha]);

          let createWorktreeCalls = 0;
          const countingGit: GitVcsDriver.GitVcsDriver["Service"] = {
            ...git,
            createWorktree: (input, options) =>
              Effect.suspend(() => {
                createWorktreeCalls += 1;
                return git.createWorktree(input, options);
              }),
          };

          const rejectedPath = path.join(root, "wt-rejected-hex64");
          const rejectedExit = yield* Effect.exit(
            provisionDelegatedWorktree(countingGit, {
              cwd: repoDir,
              explicitBaseRef: hex64BranchName,
              requireExactCommitId: true,
              title: "Exact Commit Required",
              path: rejectedPath,
            }),
          );
          if (!Exit.isFailure(rejectedExit)) {
            return assert.fail(
              "expected 64-hex branch name to be rejected when requireExactCommitId is true",
            );
          }
          const rejectedError = Cause.squash(rejectedExit.cause);
          assert.instanceOf(rejectedError, DelegatedWorktreeError);
          assert.equal(rejectedError.code, "invalid_base_ref");
          assert.equal(createWorktreeCalls, 0);
          assert.isFalse(yield* fs.exists(rejectedPath));
          assert.equal((yield* runGit(repoDir, ["branch", "--list", "ec/*"])).stdout.trim(), "");

          const okPath = path.join(root, "wt-verified-exact");
          const provisioned = yield* provisionDelegatedWorktree(countingGit, {
            cwd: repoDir,
            explicitBaseRef: mainSha.toUpperCase(),
            requireExactCommitId: true,
            title: "Verified Exact Commit",
            path: okPath,
          });
          assert.equal(createWorktreeCalls, 1);
          assert.equal(provisioned.base.baseSha, mainSha);
          assert.equal(
            (yield* runGit(provisioned.worktree.worktree.path, [
              "rev-parse",
              "HEAD",
            ])).stdout.trim(),
            mainSha,
          );
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-provision-exact-"))),
  );

  it.live(
    "OrchestratorMcpService rejects live same-root handoff children with absent receipt or empty headSha before dispatch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-r5-same-root-" });
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "file.txt",
            "v1\n",
            "init",
          );
          yield* runGit(projectRepo, ["checkout", "-b", "divergent-branch"]);
          const divergentSha = yield* commitFile(projectRepo, "divergent.txt", "v2\n", "divergent");
          yield* runGit(projectRepo, ["checkout", "main"]);

          const projectId = ProjectId.make("project:mcp-wt-r5-same-root");
          const parentThreadId = ThreadId.make("thread:mcp-wt-r5-parent");
          const parentRunId = RunId.make("run:mcp-wt-r5-parent");
          const parentNodeId = NodeId.make("node:mcp-wt-r5-parent");
          const codexInstanceId = ProviderInstanceId.make("codex");

          const noReceiptNullPathId = NodeId.make("node:r5-no-receipt-null");
          const noReceiptNullPathChildId = ThreadId.make("thread:r5-no-receipt-null-child");
          const noReceiptProjectPathId = NodeId.make("node:r5-no-receipt-path");
          const noReceiptProjectPathChildId = ThreadId.make("thread:r5-no-receipt-path-child");
          const emptyHeadShaNullId = NodeId.make("node:r5-empty-headsha-null");
          const emptyHeadShaNullChildId = ThreadId.make("thread:r5-empty-headsha-null-child");
          const emptyHeadShaBlankId = NodeId.make("node:r5-empty-headsha-blank");
          const emptyHeadShaBlankChildId = ThreadId.make("thread:r5-empty-headsha-blank-child");
          const validSameRootId = NodeId.make("node:r5-valid-same-root");
          const validSameRootChildId = ThreadId.make("thread:r5-valid-same-root-child");

          const makeTask = (id: NodeId, childThreadId: ThreadId, prompt: string) => ({
            id,
            threadId: parentThreadId,
            origin: "app_owned" as const,
            childThreadId,
            providerInstanceId: codexInstanceId,
            driver: "codex",
            model: "gpt-5.4",
            prompt,
            status: "completed" as const,
            result: "done",
          });
          const makeShell = (id: ThreadId, worktreePath: string | null) => ({
            id,
            projectId,
            title: id,
            worktreePath,
            branch: "main",
            deletedAt: null,
            delegatedFrom: null,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId: id === parentThreadId ? null : parentThreadId,
              relationshipToParent: id === parentThreadId ? null : "delegated_task",
            },
          });

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const tasksRef = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([
            makeTask(
              noReceiptNullPathId,
              noReceiptNullPathChildId,
              "Live same-root no receipt (null)",
            ),
            makeTask(
              noReceiptProjectPathId,
              noReceiptProjectPathChildId,
              "Live same-root no receipt (projectRepo)",
            ),
            makeTask(emptyHeadShaNullId, emptyHeadShaNullChildId, "Live same-root null headSha"),
            makeTask(emptyHeadShaBlankId, emptyHeadShaBlankChildId, "Live same-root empty headSha"),
            makeTask(validSameRootId, validSameRootChildId, "Live same-root valid receipt"),
          ]);
          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt-r5-same-root"),
            requestNamespace: "mcp-wt-r5-same-root-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt-r5-same-root",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-r5-"),
            ServerConfig.layerTest(projectRepo, { prefix: "delegated-wt-mcp-r5-cfg-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: () =>
                Ref.get(tasksRef).pipe(
                  Effect.map(
                    (subagents) =>
                      ({
                        thread: {
                          ...makeShell(parentThreadId, null),
                          createdBy: "user",
                          creationSource: "web",
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          runtimeMode: "full-access",
                          interactionMode: "default",
                        },
                        runs: [
                          {
                            id: parentRunId,
                            ordinal: 1,
                            status: "running",
                            rootNodeId: parentNodeId,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      }) as unknown as OrchestrationV2ThreadProjection,
                  ),
                ),
              getThreadShell: (threadId) =>
                Effect.succeed(
                  (threadId === parentThreadId
                    ? makeShell(parentThreadId, null)
                    : threadId === noReceiptNullPathChildId
                      ? makeShell(noReceiptNullPathChildId, null)
                      : threadId === noReceiptProjectPathChildId
                        ? makeShell(noReceiptProjectPathChildId, projectRepo)
                        : threadId === emptyHeadShaNullChildId
                          ? makeShell(emptyHeadShaNullChildId, null)
                          : threadId === emptyHeadShaBlankChildId
                            ? makeShell(emptyHeadShaBlankChildId, projectRepo)
                            : threadId === validSameRootChildId
                              ? makeShell(validSameRootChildId, null)
                              : null) as never,
                ),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:r5-dispatched-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:r5-dispatched-${current.length + 1}`),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { coder: { instanceId: codexInstanceId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: () => Effect.die("unused"),
              },
            ]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "R5 Same Root Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const receiptScope = yield* teamScratchpadScope(parentThreadId);
            yield* recordTeamCompletionReceipt(
              receiptScope,
              decodeCompletionReceipt({
                id: "rcpt_r5_null_head",
                taskId: emptyHeadShaNullId,
                childThreadId: emptyHeadShaNullChildId,
                ownerRole: "coder",
                baseSha: mainSha,
                headSha: null,
                root: projectRepo,
                files: ["file.txt"],
                additions: 0,
                deletions: 0,
                status: "passed",
                checks: [],
                completedAt: "2026-11-27T12:00:00.000Z",
              }),
            );
            yield* recordTeamCompletionReceipt(
              receiptScope,
              decodeCompletionReceipt({
                id: "rcpt_r5_valid",
                taskId: validSameRootId,
                childThreadId: validSameRootChildId,
                ownerRole: "coder",
                baseSha: mainSha,
                headSha: divergentSha,
                root: projectRepo,
                files: ["divergent.txt"],
                additions: 1,
                deletions: 0,
                status: "passed",
                checks: [],
                completedAt: "2026-11-27T12:00:00.000Z",
              }),
            );
            yield* recordTeamCompletionReceipt(receiptScope, {
              ...decodeCompletionReceipt({
                id: "rcpt_r5_blank_head",
                taskId: emptyHeadShaBlankId,
                childThreadId: emptyHeadShaBlankChildId,
                ownerRole: "coder",
                baseSha: mainSha,
                headSha: null,
                root: projectRepo,
                files: ["file.txt"],
                additions: 0,
                deletions: 0,
                status: "passed",
                checks: [],
                completedAt: "2026-11-27T12:00:00.000Z",
              }),
              headSha: "" as never,
            });

            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const tryDelegate = (handoffId: NodeId, clientRequestId: string) =>
              service.delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                title: clientRequestId,
                task: `Build on ${clientRequestId}.`,
                handoffTaskIds: [handoffId],
                mode: "async",
                clientRequestId,
              });

            for (const [handoffId, requestId] of [
              [noReceiptNullPathId, "r5-no-receipt-null"],
              [noReceiptProjectPathId, "r5-no-receipt-path"],
              [emptyHeadShaNullId, "r5-empty-headsha-null"],
              [emptyHeadShaBlankId, "r5-empty-headsha-blank"],
            ] as const) {
              const failed = yield* tryDelegate(handoffId, requestId).pipe(Effect.flip);
              assert.equal(failed.code, "invalid_request");
            }
            assert.lengthOf(
              (yield* Ref.get(dispatched)).filter((cmd) => cmd.type === "delegated_task.request"),
              0,
            );

            const ok = yield* tryDelegate(validSameRootId, "r5-valid-same-root");
            assert.equal(ok.baseSha, divergentSha);
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 1);
          assert.deepEqual(requests[0]?.workspaceStrategy, {
            type: "worktree",
            branch: "ec/r5-valid-same-root",
            baseRef: divergentSha,
            startFromOrigin: false,
          });
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-r5-outer-"))),
  );

  it.live(
    "OrchestratorMcpService resume path requires exact commit-ID verification for originalBaseSha and records verified SHA",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-r5-resume-" });
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "file.txt",
            "v1\n",
            "init",
          );
          yield* runGit(projectRepo, ["checkout", "-b", "divergent-branch"]);
          const divergentSha = yield* commitFile(projectRepo, "divergent.txt", "v2\n", "divergent");
          yield* runGit(projectRepo, ["checkout", "main"]);
          const hex64BranchName = "b".repeat(64);
          yield* runGit(projectRepo, ["branch", hex64BranchName, mainSha]);

          const projectId = ProjectId.make("project:mcp-wt-r5-resume");
          const parentThreadId = ThreadId.make("thread:mcp-wt-r5-resume-parent");
          const parentRunId = RunId.make("run:mcp-wt-r5-resume-parent");
          const parentNodeId = NodeId.make("node:mcp-wt-r5-resume-parent");
          const codexInstanceId = ProviderInstanceId.make("codex");

          const priorHex64TaskId = NodeId.make("node:r5-resume-hex64-prior");
          const priorHex64ChildId = ThreadId.make("thread:r5-resume-hex64-child");
          const priorUpperTaskId = NodeId.make("node:r5-resume-upper-prior");
          const priorUpperChildId = ThreadId.make("thread:r5-resume-upper-child");

          const makeShell = (id: ThreadId) => ({
            id,
            projectId,
            title: id,
            worktreePath: null,
            branch: "main",
            deletedAt: null,
            delegatedFrom: null,
            createdBy: "user",
            creationSource: "web",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId: id === parentThreadId ? null : parentThreadId,
              relationshipToParent: id === parentThreadId ? null : "delegated_task",
            },
          });

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const tasksRef = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([
            {
              id: priorHex64TaskId,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId: priorHex64ChildId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Prior failed task with 64-hex branch baseSha",
              status: "failed" as const,
              result: "prior failure",
            },
            {
              id: priorUpperTaskId,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId: priorUpperChildId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Prior failed task with uppercase verified commit SHA",
              status: "failed" as const,
              result: "prior failure",
            },
          ]);
          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt-r5-resume"),
            requestNamespace: "mcp-wt-r5-resume-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt-r5-resume",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-r5-resume-"),
            ServerConfig.layerTest(projectRepo, { prefix: "delegated-wt-mcp-r5-resume-cfg-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map((subagents) => {
                    if (threadId === parentThreadId) {
                      return {
                        thread: makeShell(parentThreadId),
                        runs: [
                          {
                            id: parentRunId,
                            ordinal: 1,
                            status: "running",
                            rootNodeId: parentNodeId,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      } as unknown as OrchestrationV2ThreadProjection;
                    }
                    const isPriorChild =
                      threadId === priorHex64ChildId || threadId === priorUpperChildId;
                    return {
                      thread: makeShell(threadId),
                      runs: [
                        {
                          id: RunId.make(`run:${threadId}`),
                          ordinal: 1,
                          status: isPriorChild ? "failed" : "running",
                          rootNodeId: NodeId.make(`node:root:${threadId}`),
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      contextTransfers: [],
                      subagents: [],
                      messages: [],
                      nodes: [],
                      providerThreads: [],
                      providerTurns: [],
                      runtimeRequests: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }),
                ),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId) as never),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:r5-resumed-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:r5-resumed-${current.length + 1}`),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { coder: { instanceId: codexInstanceId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: () => Effect.die("unused"),
              },
            ]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "R5 Resume Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const teamScope = yield* teamScratchpadScope(parentThreadId);
            yield* recordTeamDelegatedTaskContext(teamScope, {
              taskId: priorHex64TaskId,
              commandId: "cmd:r5-prior-hex64",
              childThreadId: priorHex64ChildId,
              registrationState: "bound",
              baseSha: hex64BranchName,
              root: projectRepo,
            });
            yield* recordTeamDelegatedTaskContext(teamScope, {
              taskId: priorUpperTaskId,
              commandId: "cmd:r5-prior-upper",
              childThreadId: priorUpperChildId,
              registrationState: "bound",
              baseSha: divergentSha.toUpperCase(),
              root: projectRepo,
            });

            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const hex64Failure = yield* service
              .delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                resumeFromTaskId: priorHex64TaskId,
                title: "Resume Hex64 Branch",
                task: "Continue work.",
                mode: "async",
                clientRequestId: "r5-resume-hex64",
              })
              .pipe(Effect.flip);
            assert.equal(hex64Failure.code, "invalid_request");
            assert.lengthOf(
              (yield* Ref.get(dispatched)).filter((cmd) => cmd.type === "delegated_task.request"),
              0,
            );

            const resumed = yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "worktree",
              resumeFromTaskId: priorUpperTaskId,
              title: "Resume Verified Commit",
              task: "Continue work.",
              mode: "async",
              clientRequestId: "r5-resume-upper",
            });
            assert.equal(resumed.baseSha, divergentSha);
            const savedContext = yield* readTeamDelegatedTaskContext(teamScope, resumed.taskId);
            assert.equal(savedContext?.baseSha, divergentSha);
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 1);
          assert.deepEqual(requests[0]?.workspaceStrategy, {
            type: "worktree",
            branch: "ec/resume-verified-commit",
            baseRef: divergentSha,
            startFromOrigin: false,
          });
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-r5-resume-outer-"))),
  );

  it.live(
    "OrchestratorMcpService surviving prior worktree reuse path exact-verifies originalBaseSha and rejects 64-hex branch names with zero dispatches",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-r6-reuse-" });
          const projectRepo = path.join(root, "project");
          const survivingWorktree = path.join(root, "surviving-wt");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "file.txt",
            "v1\n",
            "init",
          );
          yield* runGit(projectRepo, ["checkout", "-b", "divergent-branch"]);
          const divergentSha = yield* commitFile(projectRepo, "divergent.txt", "v2\n", "divergent");
          yield* runGit(projectRepo, ["checkout", "main"]);
          const hex64BranchName = "d".repeat(64);
          yield* runGit(projectRepo, ["branch", hex64BranchName, mainSha]);
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/surviving-worker",
            survivingWorktree,
            divergentSha,
          ]);

          const projectId = ProjectId.make("project:mcp-wt-r6-reuse");
          const parentThreadId = ThreadId.make("thread:mcp-wt-r6-reuse-parent");
          const parentRunId = RunId.make("run:mcp-wt-r6-reuse-parent");
          const parentNodeId = NodeId.make("node:mcp-wt-r6-reuse-parent");
          const codexInstanceId = ProviderInstanceId.make("codex");

          const priorHex64TaskId = NodeId.make("node:r6-reuse-hex64-prior");
          const priorHex64ChildId = ThreadId.make("thread:r6-reuse-hex64-child");
          const priorUpperTaskId = NodeId.make("node:r6-reuse-upper-prior");
          const priorUpperChildId = ThreadId.make("thread:r6-reuse-upper-child");

          const makeShell = (id: ThreadId) => ({
            id,
            projectId,
            title: id,
            worktreePath: id === parentThreadId ? null : survivingWorktree,
            branch: id === parentThreadId ? "main" : "ec/surviving-worker",
            deletedAt: null,
            delegatedFrom: null,
            createdBy: "user",
            creationSource: "web",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId: id === parentThreadId ? null : parentThreadId,
              relationshipToParent: id === parentThreadId ? null : "delegated_task",
            },
          });

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const tasksRef = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([
            {
              id: priorHex64TaskId,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId: priorHex64ChildId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Prior failed worktree task with 64-hex branch baseSha",
              status: "failed" as const,
              result: "prior failure",
            },
            {
              id: priorUpperTaskId,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId: priorUpperChildId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Prior failed worktree task with uppercase valid commit SHA",
              status: "failed" as const,
              result: "prior failure",
            },
          ]);
          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt-r6-reuse"),
            requestNamespace: "mcp-wt-r6-reuse-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt-r6-reuse",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-r6-reuse-"),
            ServerConfig.layerTest(root, { prefix: "delegated-wt-mcp-r6-reuse-cfg-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map((subagents) => {
                    if (threadId === parentThreadId) {
                      return {
                        thread: makeShell(parentThreadId),
                        runs: [
                          {
                            id: parentRunId,
                            ordinal: 1,
                            status: "running",
                            rootNodeId: parentNodeId,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      } as unknown as OrchestrationV2ThreadProjection;
                    }
                    const isPriorChild =
                      threadId === priorHex64ChildId || threadId === priorUpperChildId;
                    return {
                      thread: makeShell(threadId),
                      runs: [
                        {
                          id: RunId.make(`run:${threadId}`),
                          ordinal: 1,
                          status: isPriorChild ? "failed" : "running",
                          rootNodeId: NodeId.make(`node:root:${threadId}`),
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      contextTransfers: [],
                      subagents: [],
                      messages: [],
                      nodes: [],
                      providerThreads: [],
                      providerTurns: [],
                      runtimeRequests: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }),
                ),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId) as never),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:r6-reused-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:r6-reused-${current.length + 1}`),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { coder: { instanceId: codexInstanceId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: () => Effect.die("unused"),
              },
            ]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "R6 Reuse Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const teamScope = yield* teamScratchpadScope(parentThreadId);
            yield* recordTeamDelegatedTaskContext(teamScope, {
              taskId: priorHex64TaskId,
              commandId: "cmd:r6-prior-hex64",
              childThreadId: priorHex64ChildId,
              registrationState: "bound",
              baseSha: hex64BranchName,
              root: survivingWorktree,
            });
            yield* recordTeamDelegatedTaskContext(teamScope, {
              taskId: priorUpperTaskId,
              commandId: "cmd:r6-prior-upper",
              childThreadId: priorUpperChildId,
              registrationState: "bound",
              baseSha: divergentSha.toUpperCase(),
              root: survivingWorktree,
            });

            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const hex64Failure = yield* service
              .delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                resumeFromTaskId: priorHex64TaskId,
                title: "Reuse Hex64 Branch",
                task: "Continue surviving worktree.",
                mode: "async",
                clientRequestId: "r6-reuse-hex64",
              })
              .pipe(Effect.flip);
            assert.equal(hex64Failure.code, "invalid_request");
            assert.lengthOf(
              (yield* Ref.get(dispatched)).filter((cmd) => cmd.type === "delegated_task.request"),
              0,
            );

            const resumed = yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "worktree",
              resumeFromTaskId: priorUpperTaskId,
              title: "Reuse Verified Commit",
              task: "Continue surviving worktree.",
              mode: "async",
              clientRequestId: "r6-reuse-upper",
            });
            assert.equal(resumed.baseSha, divergentSha);
            const savedContext = yield* readTeamDelegatedTaskContext(teamScope, resumed.taskId);
            assert.equal(savedContext?.baseSha, divergentSha);
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 1);
          assert.deepEqual(requests[0]?.workspaceStrategy, {
            type: "existing_worktree",
            worktreePath: survivingWorktree,
            branch: "ec/surviving-worker",
          });
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-r6-reuse-outer-"))),
  );

  it.live(
    "rejects absent or whitespace-only explicitBaseRef when requireExactCommitId is true before default discovery or worktree creation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-blank-exact-" });
          const repoDir = path.join(root, "repo");
          const worktreesDir = path.join(root, "worktrees");
          yield* initRepoWithCommit(repoDir, "main", "file.txt", "v1\n", "init");

          let createWorktreeCalls = 0;
          const instrumentedGit: GitVcsDriver.GitVcsDriver["Service"] = {
            ...git,
            createWorktree: (input, options) => {
              createWorktreeCalls += 1;
              return git.createWorktree(input, {
                ...options,
                worktreesDirectory: worktreesDir,
              });
            },
          };

          for (const badBase of ["   ", "", undefined, null] as const) {
            const resolveExit = yield* Effect.exit(
              resolveDelegatedWorktreeBase(instrumentedGit, {
                cwd: repoDir,
                explicitBaseRef: badBase,
                requireExactCommitId: true,
              }),
            );
            assert.isTrue(Exit.isFailure(resolveExit));
            if (Exit.isFailure(resolveExit)) {
              const error = Cause.squash(resolveExit.cause);
              assert.instanceOf(error, DelegatedWorktreeError);
              assert.equal(error.code, "invalid_base_ref");
            }

            const provisionExit = yield* Effect.exit(
              provisionDelegatedWorktree(instrumentedGit, {
                cwd: repoDir,
                title: "Blank Base",
                explicitBaseRef: badBase,
                requireExactCommitId: true,
              }),
            );
            assert.isTrue(Exit.isFailure(provisionExit));
            if (Exit.isFailure(provisionExit)) {
              const error = Cause.squash(provisionExit.cause);
              assert.instanceOf(error, DelegatedWorktreeError);
              assert.equal(error.code, "invalid_base_ref");
            }
          }
          assert.equal(createWorktreeCalls, 0);
          const branches = (yield* runGit(repoDir, ["branch", "--list", "ec/*"])).stdout.trim();
          assert.equal(branches, "");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-blank-exact-"))),
  );

  it.live("distinguishes descendant branches from an unreadable exact ref on older Git", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "ec-older-git-refs-" });
        const masterSha = yield* initRepoWithCommit(
          repoDir,
          "master",
          "base.txt",
          "base\n",
          "base",
        );
        yield* runGit(repoDir, ["config", "init.defaultBranch", "main"]);
        yield* runGit(repoDir, ["branch", "main/topic"]);
        const olderGit = {
          ...git,
          execute: (input: GitVcsDriver.ExecuteGitInput) =>
            input.args[0] === "show-ref" && input.args[1] === "--exists"
              ? Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(129),
                  stdout: "",
                  stderr: "error: unknown option 'exists'",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                })
              : git.execute(input),
        };
        const base = yield* resolveDelegatedWorktreeBase(olderGit, { cwd: repoDir });
        assert.equal(base.baseRefName, "master");
        assert.equal(base.baseSha, masterSha);

        yield* runGit(repoDir, ["branch", "-D", "main/topic"]);
        const mainRef = path.join(repoDir, ".git", "refs", "heads", "main");
        yield* fs.writeFileString(mainRef, `${"deadbeef".repeat(5)}\n`);
        const error = yield* Effect.flip(resolveDelegatedWorktreeBase(olderGit, { cwd: repoDir }));
        assert.equal(error.code, "invalid_base_ref");
        assert.include(error.detail, 'Local ref "refs/heads/main"');
      }),
    ).pipe(Effect.provide(realGitLayer("delegated-wt-older-git-"))),
  );

  it.live(
    "propagates errors when a configured local default ref exists but is corrupt instead of falling back to divergent checkout HEAD",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-corrupt-local-ref-" });
          const repoDir = path.join(root, "repo");
          yield* initRepoWithCommit(repoDir, "main", "base.txt", "main\n", "main init");
          yield* runGit(repoDir, ["checkout", "-b", "feature"]);
          yield* commitFile(repoDir, "feature.txt", "feature\n", "feature commit");
          yield* runGit(repoDir, ["config", "--local", "init.defaultBranch", "main"]);

          const mainRefPath = path.join(repoDir, ".git", "refs", "heads", "main");

          // Case 1: garbage content in existing loose ref file.
          yield* fs.writeFileString(mainRefPath, "not-a-valid-sha\n");
          const garbageExit = yield* Effect.exit(
            resolveDelegatedWorktreeBase(git, { cwd: repoDir }),
          );
          if (!Exit.isFailure(garbageExit)) {
            return assert.fail(
              "expected corrupt loose ref to fail instead of falling back to HEAD",
            );
          }
          const garbageError = Cause.squash(garbageExit.cause);
          assert.instanceOf(garbageError, DelegatedWorktreeError);
          assert.equal(garbageError.code, "invalid_base_ref");

          // Case 2: valid 40-hex syntax pointing to a missing object in ODB.
          yield* fs.writeFileString(mainRefPath, `${"deadbeef".repeat(5)}\n`);
          const missingObjExit = yield* Effect.exit(
            resolveDelegatedWorktreeBase(git, { cwd: repoDir }),
          );
          if (!Exit.isFailure(missingObjExit)) {
            return assert.fail("expected ref pointing to missing object to fail");
          }
          const missingObjError = Cause.squash(missingObjExit.cause);
          assert.instanceOf(missingObjError, DelegatedWorktreeError);
          assert.equal(missingObjError.code, "invalid_base_ref");

          // Case 3: dangling symref in existing ref file.
          yield* fs.writeFileString(mainRefPath, "ref: refs/heads/missing-target\n");
          const danglingSymrefExit = yield* Effect.exit(
            resolveDelegatedWorktreeBase(git, { cwd: repoDir }),
          );
          if (!Exit.isFailure(danglingSymrefExit)) {
            return assert.fail("expected dangling symref to fail");
          }
          const danglingSymrefError = Cause.squash(danglingSymrefExit.cause);
          assert.instanceOf(danglingSymrefError, DelegatedWorktreeError);
          assert.equal(danglingSymrefError.code, "invalid_base_ref");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-corrupt-local-ref-"))),
  );

  it.live(
    "returns an actionable remote_default_not_found error when remote HEAD is dangling and advertises neither symref nor commit despite stale local origin/HEAD",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-dangling-remote-head-" });
          const bareRemote = path.join(root, "origin.git");
          const seedRepo = path.join(root, "seed");
          const parentRepo = path.join(root, "parent");

          yield* fs.makeDirectory(bareRemote, { recursive: true });
          yield* runGit(bareRemote, ["init", "--bare", "-b", "obsolete"]);
          yield* initRepoWithCommit(seedRepo, "obsolete", "obsolete.txt", "old\n", "obsolete init");
          yield* runGit(seedRepo, ["remote", "add", "origin", bareRemote]);
          yield* runGit(seedRepo, ["push", "-u", "origin", "obsolete"]);
          yield* runGit(root, ["clone", bareRemote, parentRepo]);

          // Stale local origin/HEAD still points at origin/obsolete while remote HEAD dangles.
          yield* runGit(parentRepo, [
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/obsolete",
          ]);
          yield* runGit(root, [
            "--git-dir",
            bareRemote,
            "symbolic-ref",
            "HEAD",
            "refs/heads/nonexistent-default",
          ]);

          const exit = yield* Effect.exit(resolveDelegatedWorktreeBase(git, { cwd: parentRepo }));
          if (!Exit.isFailure(exit)) {
            return assert.fail(
              "expected dangling remote HEAD with no advertised commit to fail instead of using stale origin/HEAD",
            );
          }
          const error = Cause.squash(exit.cause);
          assert.instanceOf(error, DelegatedWorktreeError);
          assert.equal(error.code, "remote_default_not_found");
          assert.include(error.detail.toLowerCase(), "explicit base");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-dangling-remote-head-"))),
  );

  it.live(
    "OrchestratorMcpService resolves stacked handoff base from verified completion receipt headSha or dependency worktree HEAD after a branch switch instead of stale launch branch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-r8-" });
          const projectRepo = path.join(root, "project");
          const hooksDir = path.join(root, "hooks");
          const switchedDepWt = path.join(root, "dep-switched-wt");
          const receiptDepWt = path.join(root, "dep-receipt-wt");
          const foreignRepo = path.join(root, "foreign-repo");

          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "base.txt",
            "base\n",
            "base",
          );
          const foreignSha = yield* initRepoWithCommit(
            foreignRepo,
            "ec/foreign-launch",
            "f.txt",
            "f\n",
            "foreign",
          );
          assert.notEqual(foreignSha, mainSha);

          // Pre-commit hook switches the worktree off its launch branch right before committing.
          yield* fs.makeDirectory(hooksDir, { recursive: true });
          const hookPath = path.join(hooksDir, "pre-commit");
          yield* fs.writeFileString(
            hookPath,
            `#!/bin/sh\nset -e\ntarget="$(git config --get ec.switchBranch || true)"\nif [ -n "$target" ]; then\n  git branch "$target" HEAD\n  git symbolic-ref HEAD "refs/heads/$target"\nfi\n`,
          );
          yield* fs.chmod(hookPath, 0o755);

          const commitOnSwitchedBranch = (
            wt: string,
            launchBranch: string,
            switchedBranch: string,
            file: string,
          ) =>
            Effect.gen(function* () {
              yield* runGit(projectRepo, ["worktree", "add", "-b", launchBranch, wt, "HEAD"]);
              yield* fs.writeFileString(path.join(wt, file), `${switchedBranch}\n`);
              yield* runGit(wt, ["add", file]);
              yield* runGit(wt, [
                "-c",
                `core.hooksPath=${hooksDir}`,
                "-c",
                `ec.switchBranch=${switchedBranch}`,
                "commit",
                "-m",
                switchedBranch,
              ]);
              return (yield* runGit(wt, ["rev-parse", "HEAD"])).stdout.trim();
            });

          const switchedCommitSha = yield* commitOnSwitchedBranch(
            switchedDepWt,
            "ec/dep-wave-1-launch",
            "ec/dep-wave-1-switched",
            "switched.txt",
          );
          assert.equal(
            (yield* runGit(projectRepo, [
              "rev-parse",
              "refs/heads/ec/dep-wave-1-launch",
            ])).stdout.trim(),
            mainSha,
          );
          assert.notEqual(switchedCommitSha, mainSha);
          assert.equal(
            (yield* runGit(switchedDepWt, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim(),
            "ec/dep-wave-1-switched",
          );

          const receiptCommitSha = yield* commitOnSwitchedBranch(
            receiptDepWt,
            "ec/dep-receipt-launch",
            "ec/dep-receipt-switched",
            "receipt.txt",
          );
          assert.notEqual(receiptCommitSha, mainSha);
          assert.notEqual(receiptCommitSha, switchedCommitSha);
          // Move worktree back to launch branch after completion so only the receipt pins receiptCommitSha.
          yield* runGit(receiptDepWt, ["checkout", "ec/dep-receipt-launch"]);
          assert.equal((yield* runGit(receiptDepWt, ["rev-parse", "HEAD"])).stdout.trim(), mainSha);

          const projectId = ProjectId.make("project:mcp-wt-r8");
          const parentThreadId = ThreadId.make("thread:mcp-wt-r8-parent");
          const codexId = ProviderInstanceId.make("codex");
          const ids = {
            noReceipt: [
              NodeId.make("node:r8-no-receipt"),
              ThreadId.make("thread:r8-no-receipt-c"),
            ] as const,
            verified: [
              NodeId.make("node:r8-verified"),
              ThreadId.make("thread:r8-verified-c"),
            ] as const,
            badSha: [NodeId.make("node:r8-bad-sha"), ThreadId.make("thread:r8-bad-sha-c")] as const,
            nullHead: [
              NodeId.make("node:r8-null-head"),
              ThreadId.make("thread:r8-null-head-c"),
            ] as const,
            malformed: [
              NodeId.make("node:r8-malformed"),
              ThreadId.make("thread:r8-malformed-c"),
            ] as const,
            foreign: [
              NodeId.make("node:r8-foreign"),
              ThreadId.make("thread:r8-foreign-c"),
            ] as const,
          };

          const provider: ServerProvider = {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const shells = new Map<
            ThreadId,
            { readonly worktreePath: string | null; readonly branch: string }
          >([
            [parentThreadId, { worktreePath: null, branch: "main" }],
            [ids.noReceipt[1], { worktreePath: switchedDepWt, branch: "ec/dep-wave-1-launch" }],
            [ids.verified[1], { worktreePath: receiptDepWt, branch: "ec/dep-receipt-launch" }],
            [ids.badSha[1], { worktreePath: switchedDepWt, branch: "ec/dep-wave-1-launch" }],
            [ids.nullHead[1], { worktreePath: switchedDepWt, branch: "ec/dep-wave-1-launch" }],
            [ids.malformed[1], { worktreePath: switchedDepWt, branch: "ec/dep-wave-1-launch" }],
            [ids.foreign[1], { worktreePath: foreignRepo, branch: "ec/foreign-launch" }],
          ]);

          const makeShell = (id: ThreadId) => {
            const entry = shells.get(id);
            return entry
              ? {
                  id,
                  projectId,
                  title: id,
                  worktreePath: entry.worktreePath,
                  branch: entry.branch,
                  deletedAt: null,
                  delegatedFrom: null,
                  lineage: {
                    rootThreadId: parentThreadId,
                    parentThreadId: id === parentThreadId ? null : parentThreadId,
                    relationshipToParent: id === parentThreadId ? null : "subagent",
                  },
                }
              : null;
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const tasksRef = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>(
            Object.values(ids).map(([id, childThreadId]) => ({
              id,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId,
              providerInstanceId: codexId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: id,
              status: "completed" as const,
              result: "done",
            })),
          );

          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt-r8"),
            requestNamespace: "mcp-wt-r8-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt-r8",
              providerInstanceId: codexId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-r8-"),
            ServerConfig.layerTest(projectRepo, { prefix: "delegated-wt-mcp-r8-cfg-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: () =>
                Ref.get(tasksRef).pipe(
                  Effect.map(
                    (subagents) =>
                      ({
                        thread: {
                          ...makeShell(parentThreadId),
                          createdBy: "user",
                          creationSource: "web",
                          modelSelection: { instanceId: codexId, model: "gpt-5.4" },
                          runtimeMode: "full-access",
                          interactionMode: "default",
                        },
                        runs: [
                          {
                            id: RunId.make("run:mcp-wt-r8-parent"),
                            ordinal: 1,
                            status: "running",
                            rootNodeId: NodeId.make("node:mcp-wt-r8-parent"),
                            providerInstanceId: codexId,
                            modelSelection: { instanceId: codexId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      }) as unknown as OrchestrationV2ThreadProjection,
                  ),
                ),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId) as never),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:r8-out-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:r8-out-${current.length + 1}`),
                      providerInstanceId: codexId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { coder: { instanceId: codexId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: codexId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: () => Effect.die("unused"),
              },
            ]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "R8",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const receiptScope = yield* teamScratchpadScope(parentThreadId);
            const mkReceipt = (
              id: string,
              pair: readonly [NodeId, ThreadId],
              headSha: string | null,
              r: string,
            ) =>
              decodeCompletionReceipt({
                id,
                taskId: pair[0],
                childThreadId: pair[1],
                ownerRole: "coder",
                baseSha: mainSha,
                headSha,
                root: r,
                files: ["switched.txt"],
                additions: 1,
                deletions: 0,
                status: "passed",
                checks: [],
                completedAt: "2026-11-27T12:00:00.000Z",
              });

            yield* recordTeamCompletionReceipt(
              receiptScope,
              mkReceipt("rcpt_r8_ok", ids.verified, receiptCommitSha, receiptDepWt),
            );
            yield* recordTeamCompletionReceipt(
              receiptScope,
              mkReceipt("rcpt_r8_bad", ids.badSha, "deadbeef".repeat(5), switchedDepWt),
            );
            yield* recordTeamCompletionReceipt(
              receiptScope,
              mkReceipt("rcpt_r8_null", ids.nullHead, null, switchedDepWt),
            );
            yield* recordTeamCompletionReceipt(receiptScope, {
              ...mkReceipt("rcpt_r8_malformed", ids.malformed, null, switchedDepWt),
              headSha: "not-a-valid-sha" as never,
            });

            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const tryDelegate = (handoffId: NodeId, clientRequestId: string) =>
              service.delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                title: clientRequestId,
                task: `Build on ${clientRequestId}.`,
                handoffTaskIds: [handoffId],
                mode: "async",
                clientRequestId,
              });

            for (const [handoffId, requestId] of [
              [ids.badSha[0], "r8-bad-sha"],
              [ids.nullHead[0], "r8-null-head"],
              [ids.malformed[0], "r8-malformed"],
              [ids.foreign[0], "r8-foreign"],
            ] as const) {
              const failed = yield* tryDelegate(handoffId, requestId).pipe(Effect.flip);
              assert.equal(failed.code, "invalid_request");
            }
            assert.lengthOf(
              (yield* Ref.get(dispatched)).filter((cmd) => cmd.type === "delegated_task.request"),
              0,
            );

            assert.equal(
              (yield* tryDelegate(ids.noReceipt[0], "r8-no-receipt")).baseSha,
              switchedCommitSha,
            );
            assert.equal(
              (yield* tryDelegate(ids.verified[0], "r8-verified")).baseSha,
              receiptCommitSha,
            );
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 2);
          assert.deepEqual(requests[0]?.workspaceStrategy, {
            type: "worktree",
            baseRef: switchedCommitSha,
            branch: "ec/r8-no-receipt",
            startFromOrigin: false,
          });
          assert.deepEqual(requests[1]?.workspaceStrategy, {
            type: "worktree",
            baseRef: receiptCommitSha,
            branch: "ec/r8-verified",
            startFromOrigin: false,
          });
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-r8-outer-"))),
  );

  it.live(
    "OrchestratorMcpService rejects stacked handoff when completion receipt childThreadId contradicts handoff task childThreadId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-r9-rcpt-" });
          const projectRepo = path.join(root, "project");
          const depWt = path.join(root, "dep-wt");

          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "base.txt",
            "base\n",
            "base",
          );
          yield* runGit(projectRepo, ["worktree", "add", "-b", "ec/dep-r9", depWt, "HEAD"]);
          const depCommitSha = yield* commitFile(depWt, "dep.txt", "dep\n", "dep commit");
          assert.notEqual(depCommitSha, mainSha);

          const projectId = ProjectId.make("project:mcp-wt-r9");
          const parentThreadId = ThreadId.make("thread:mcp-wt-r9-parent");
          const codexId = ProviderInstanceId.make("codex");
          const otherChildId = ThreadId.make("thread:r9-other-child");
          const ids = {
            wrongChild: [
              NodeId.make("node:r9-wrong-child"),
              ThreadId.make("thread:r9-expected-child"),
            ] as const,
            nullReceiptChild: [
              NodeId.make("node:r9-null-receipt-child"),
              ThreadId.make("thread:r9-null-receipt-expected"),
            ] as const,
            valid: [NodeId.make("node:r9-valid"), ThreadId.make("thread:r9-valid-child")] as const,
          };

          const makeShell = (id: ThreadId) => ({
            id,
            projectId,
            title: id,
            worktreePath: id === parentThreadId ? null : depWt,
            branch: id === parentThreadId ? "main" : "ec/dep-r9",
            deletedAt: null,
            delegatedFrom: null,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId: id === parentThreadId ? null : parentThreadId,
              relationshipToParent: id === parentThreadId ? null : "delegated_task",
            },
          });

          const provider: ServerProvider = {
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const tasksRef = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>(
            Object.values(ids).map(([id, childThreadId]) => ({
              id,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId,
              providerInstanceId: codexId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: id,
              status: "completed" as const,
              result: "done",
            })),
          );

          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt-r9"),
            requestNamespace: "mcp-wt-r9-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt-r9",
              providerInstanceId: codexId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-r9-"),
            ServerConfig.layerTest(projectRepo, { prefix: "delegated-wt-mcp-r9-cfg-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: () =>
                Ref.get(tasksRef).pipe(
                  Effect.map(
                    (subagents) =>
                      ({
                        thread: {
                          ...makeShell(parentThreadId),
                          createdBy: "user",
                          creationSource: "web",
                          modelSelection: { instanceId: codexId, model: "gpt-5.4" },
                          runtimeMode: "full-access",
                          interactionMode: "default",
                        },
                        runs: [
                          {
                            id: RunId.make("run:mcp-wt-r9-parent"),
                            ordinal: 1,
                            status: "running",
                            rootNodeId: NodeId.make("node:mcp-wt-r9-parent"),
                            providerInstanceId: codexId,
                            modelSelection: { instanceId: codexId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      }) as unknown as OrchestrationV2ThreadProjection,
                  ),
                ),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId) as never),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:r9-out-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:r9-out-${current.length + 1}`),
                      providerInstanceId: codexId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { coder: { instanceId: codexId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: codexId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: () => Effect.die("unused"),
              },
            ]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "R9",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const receiptScope = yield* teamScratchpadScope(parentThreadId);
            const saveReceipt = (id: string, taskId: NodeId, childThreadId: ThreadId | null) =>
              recordTeamCompletionReceipt(
                receiptScope,
                decodeCompletionReceipt({
                  id,
                  taskId,
                  childThreadId,
                  ownerRole: "coder",
                  baseSha: mainSha,
                  headSha: depCommitSha,
                  root: depWt,
                  files: ["dep.txt"],
                  additions: 1,
                  deletions: 0,
                  status: "passed",
                  checks: [],
                  completedAt: "2026-11-27T12:00:00.000Z",
                }),
              );

            yield* saveReceipt("rcpt_r9_wrong_child", ids.wrongChild[0], otherChildId);
            yield* saveReceipt("rcpt_r9_null_child", ids.nullReceiptChild[0], null);
            yield* saveReceipt("rcpt_r9_valid", ids.valid[0], ids.valid[1]);

            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const tryDelegate = (handoffId: NodeId, clientRequestId: string) =>
              service.delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                title: clientRequestId,
                task: `Build on ${clientRequestId}.`,
                handoffTaskIds: [handoffId],
                mode: "async",
                clientRequestId,
              });

            const wrongChildFailure = yield* tryDelegate(ids.wrongChild[0], "r9-wrong-child").pipe(
              Effect.flip,
            );
            assert.equal(wrongChildFailure.code, "invalid_request");

            const nullChildFailure = yield* tryDelegate(
              ids.nullReceiptChild[0],
              "r9-null-receipt-child",
            ).pipe(Effect.flip);
            assert.equal(nullChildFailure.code, "invalid_request");

            assert.lengthOf(
              (yield* Ref.get(dispatched)).filter((cmd) => cmd.type === "delegated_task.request"),
              0,
            );

            assert.equal((yield* tryDelegate(ids.valid[0], "r9-valid")).baseSha, depCommitSha);
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (
              cmd,
            ): cmd is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 1);
          assert.deepEqual(requests[0]?.workspaceStrategy, {
            type: "worktree",
            baseRef: depCommitSha,
            branch: "ec/r9-valid",
            startFromOrigin: false,
          });
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-r9-outer-"))),
  );

  it.live(
    "buildDelegatedWorktreeBranchName and sanitizeBranchFragment guard Windows reserved device names and create real worktrees",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const reservedNames = [
            "CON",
            "PRN",
            "AUX",
            "NUL",
            "con",
            "aux",
            "COM1",
            "COM9",
            "LPT1",
            "LPT9",
            "com5",
            "lpt3",
          ] as const;

          for (const reserved of reservedNames) {
            const lower = reserved.toLowerCase();
            assert.equal(buildDelegatedWorktreeBranchName({ title: reserved }), `ec/task-${lower}`);
            assert.equal(sanitizeDelegatedTaskSlug(reserved), `task-${lower}`);
            assert.equal(sanitizeBranchFragment(reserved), `task-${lower}`);
            assert.equal(sanitizeBranchFragment(`fix/${reserved}`), `fix/task-${lower}`);
            assert.equal(sanitizeBranchFragment(`${reserved}/topic`), `task-${lower}/topic`);
          }

          assert.equal(buildDelegatedWorktreeBranchName({ title: "ÄUX" }), "ec/task-aux");
          assert.equal(
            buildDelegatedWorktreeBranchName({ title: "CON-extra", maxLength: 4 }),
            "ec/task",
          );
          assert.equal(
            buildDelegatedWorktreeBranchName({ title: "???", fallbackToken: "PRN" }),
            "ec/task-prn",
          );
          assert.equal(
            buildDelegatedWorktreeBranchName({ title: "Add AUX cable support" }),
            "ec/add-aux-cable-support",
          );
          assert.equal(buildDelegatedWorktreeBranchName({ title: "AUX helper" }), "ec/aux-helper");
          assert.equal(sanitizeBranchFragment("CON/PRN/LPT9"), "task-con/task-prn/task-lpt9");
          assert.equal(
            formatGeneratedBranchName("AUX", {
              mode: "static",
              prefix: "CON/aux",
              instructions: "",
            }),
            "task-CON/task-aux/task-aux",
          );

          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-wt-win-reserved-" });
          const repo = path.join(root, "repo");
          const mainSha = yield* initRepoWithCommit(repo, "main", "README.md", "hi\n", "init");

          for (const [index, title] of ["AUX", "CON", "NUL", "COM1", "LPT9"].entries()) {
            const wtPath = path.join(root, `wt-${index}`);
            const provisioned = yield* provisionDelegatedWorktree(git, {
              cwd: repo,
              title,
              path: wtPath,
            });
            assert.equal(provisioned.branch, `ec/task-${title.toLowerCase()}`);
            assert.equal(provisioned.attempts, 1);
            assert.equal((yield* runGit(wtPath, ["rev-parse", "HEAD"])).stdout.trim(), mainSha);
          }

          const auxRetryPath = path.join(root, "wt-aux-retry");
          const retried = yield* provisionDelegatedWorktree(git, {
            cwd: repo,
            title: "AUX",
            path: auxRetryPath,
          });
          assert.equal(retried.branch, "ec/task-aux-2");
          assert.equal(retried.attempts, 2);
          assert.equal((yield* runGit(auxRetryPath, ["rev-parse", "HEAD"])).stdout.trim(), mainSha);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-win-reserved-"))),
  );

  it.effect(
    "guards Windows superscript reserved device names across direct and formatted branch helpers",
    () =>
      Effect.sync(() => {
        const superscriptCases = [
          ["com\u00b9", "com1"],
          ["com\u00b2", "com2"],
          ["com\u00b3", "com3"],
          ["lpt\u00b9", "lpt1"],
          ["lpt\u00b2", "lpt2"],
          ["lpt\u00b3", "lpt3"],
          ["COM\u00b9", "com1"],
          ["COM\u00b2", "com2"],
          ["COM\u00b3", "com3"],
          ["LPT\u00b9", "lpt1"],
          ["LPT\u00b2", "lpt2"],
          ["LPT\u00b3", "lpt3"],
        ] as const;

        for (const [raw, asciiLower] of superscriptCases) {
          assert.equal(guardWindowsReservedPathSegments(raw), `task-${raw}`);
          assert.equal(guardWindowsReservedPathSegments(`fix/${raw}`), `fix/task-${raw}`);
          assert.equal(guardWindowsReservedPathSegments(`${raw}/topic`), `task-${raw}/topic`);
          assert.equal(sanitizeBranchFragment(raw), `task-${asciiLower}`);
          assert.equal(sanitizeBranchFragment(`fix/${raw}`), `fix/task-${asciiLower}`);
          assert.equal(sanitizeDelegatedTaskSlug(raw), `task-${asciiLower}`);
          assert.equal(buildDelegatedWorktreeBranchName({ title: raw }), `ec/task-${asciiLower}`);
        }

        assert.equal(guardWindowsReservedPathSegments("COM\u00b9.lock"), "task-COM\u00b9.lock");
        assert.equal(guardWindowsReservedPathSegments("lpt\u00b2.txt"), "task-lpt\u00b2.txt");
        assert.equal(
          guardWindowsReservedPathSegments("LPT\u00b3.bak/sub"),
          "task-LPT\u00b3.bak/sub",
        );
        assert.equal(guardWindowsReservedPathSegments("com\u2074"), "com\u2074");
        assert.equal(guardWindowsReservedPathSegments("lpt\u2070"), "lpt\u2070");
        assert.equal(guardWindowsReservedPathSegments("com10"), "com10");

        assert.equal(
          formatGeneratedBranchName("Add Search", {
            mode: "static",
            prefix: "com\u00b3",
            instructions: "",
          }),
          "task-com3/add-search",
        );
        assert.equal(
          formatGeneratedBranchName("COM\u00b9", {
            mode: "static",
            prefix: "COM\u00b9/lpt\u00b2",
            instructions: "",
          }),
          "task-COM1/task-lpt2/task-com1",
        );
      }),
  );

  it.live(
    "sanitizeBranchFragment preserves interior underscores while restoring edge underscore trimming and enforcing the 64-char bound after guarding reserved segments",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const reservedPattern = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

          assert.equal(sanitizeBranchFragment("feature/_draft"), "feature/_draft");
          assert.equal(sanitizeBranchFragment("feature/draft"), "feature/draft");
          assert.notEqual(
            sanitizeBranchFragment("feature/_draft"),
            sanitizeBranchFragment("feature/draft"),
          );
          assert.equal(sanitizeBranchFragment("_draft/topic"), "draft/topic");
          assert.equal(sanitizeBranchFragment("topic/draft_"), "topic/draft");
          assert.equal(sanitizeBranchFragment("_draft_"), "draft");
          assert.equal(sanitizeFeatureBranchName("feature/_draft"), "feature/_draft");
          assert.equal(sanitizeFeatureBranchName("_draft/topic"), "draft/topic");
          assert.equal(sanitizeFeatureBranchName("_draft"), "feature/draft");
          assert.equal(sanitizeBranchFragment("feature/draft_/topic"), "feature/draft_/topic");

          const fifteenConRead = `${"con/".repeat(15)}read`;
          assert.equal(fifteenConRead.length, 64);
          const guardedFifteen = sanitizeBranchFragment(fifteenConRead);
          assert.isAtMost(guardedFifteen.length, 64);
          assert.isTrue(guardedFifteen.startsWith("task-con/"));
          for (const segment of guardedFifteen.split("/")) {
            assert.isFalse(
              reservedPattern.test(segment),
              `unexpected reserved segment "${segment}" in "${guardedFifteen}"`,
            );
          }

          for (const boundaryInput of [
            `${"a".repeat(60)}/con-extra`,
            `con/${"a".repeat(51)}/con-extra`,
            `con/${"a".repeat(48)}/con___/xyz`,
            `con/${"a".repeat(51)}/con___/xyz`,
            `_draft/${"a".repeat(58)}/con`,
            `con/${"_".repeat(60)}`,
          ]) {
            const sanitized = sanitizeBranchFragment(boundaryInput);
            assert.isAtMost(sanitized.length, 64);
            for (const segment of sanitized.split("/")) {
              assert.isFalse(
                reservedPattern.test(segment),
                `unexpected reserved segment "${segment}" in "${sanitized}"`,
              );
            }
          }

          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-wt-explicit-reserved-retry-",
          });
          const repo = path.join(root, "repo");
          const mainSha = yield* initRepoWithCommit(repo, "main", "README.md", "hi\n", "init");

          for (const rawBranch of ["_draft/topic", "topic/draft_", "_draft_"]) {
            const formatted = sanitizeBranchFragment(rawBranch);
            assert.equal(
              (yield* runGit(repo, ["check-ref-format", "--branch", formatted])).stdout.trim(),
              formatted,
            );
          }

          const wtPath = path.join(root, "wt-con-ext");
          const created = yield* createDelegatedWorktreeWithRetry(git, {
            cwd: repo,
            startRef: mainSha,
            baseBranch: "ec/Con.TxT/topic",
            path: wtPath,
          });
          assert.equal(created.branch, "ec/task-Con.TxT/topic");
          assert.equal(
            (yield* runGit(wtPath, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim(),
            "ec/task-Con.TxT/topic",
          );
          assert.equal((yield* runGit(wtPath, ["rev-parse", "HEAD"])).stdout.trim(), mainSha);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-sanitize-bound-"))),
  );

  it.live(
    "OrchestratorMcpService detects removed prior worktree path in child projection, verifies originalBaseSha in destination repo, and dispatches a new worktree",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-r10-removed-" });
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "file.txt",
            "v1\n",
            "init",
          );
          const removedPriorWorktree = path.join(root, "removed-prior-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/prior-work",
            removedPriorWorktree,
            mainSha,
          ]);
          const survivingCommitSha = yield* commitFile(
            removedPriorWorktree,
            "prior.txt",
            "surviving\n",
            "surviving commit",
          );
          yield* runGit(projectRepo, ["worktree", "remove", "--force", removedPriorWorktree]);
          assert.isFalse(yield* fs.exists(removedPriorWorktree));
          const hex64BranchName = "d".repeat(64);
          yield* runGit(projectRepo, ["branch", hex64BranchName, mainSha]);

          const projectId = ProjectId.make("project:mcp-wt-r10-removed");
          const parentThreadId = ThreadId.make("thread:mcp-wt-r10-removed-parent");
          const parentRunId = RunId.make("run:mcp-wt-r10-removed-parent");
          const parentNodeId = NodeId.make("node:mcp-wt-r10-removed-parent");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const priorSurvivingTaskId = NodeId.make("node:r10-prior-surviving");
          const priorSurvivingChildId = ThreadId.make("thread:r10-prior-surviving-child");
          const priorOmittedIsolationTaskId = NodeId.make("node:r10-prior-omitted-isolation");
          const priorOmittedIsolationChildId = ThreadId.make(
            "thread:r10-prior-omitted-isolation-child",
          );
          const priorHex64TaskId = NodeId.make("node:r10-prior-hex64");
          const priorHex64ChildId = ThreadId.make("thread:r10-prior-hex64-child");

          const makeShell = (id: ThreadId) => ({
            id,
            projectId,
            title: id,
            worktreePath: id === parentThreadId ? null : removedPriorWorktree,
            branch: id === parentThreadId ? "main" : "ec/prior-work",
            deletedAt: null,
            delegatedFrom: null,
            createdBy: "user",
            creationSource: "web",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId: id === parentThreadId ? null : parentThreadId,
              relationshipToParent: id === parentThreadId ? null : "delegated_task",
            },
          });

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const tasksRef = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([
            {
              id: priorSurvivingTaskId,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId: priorSurvivingChildId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Prior failed task with removed prior worktree",
              status: "failed" as const,
              result: "prior failure",
            },
            {
              id: priorOmittedIsolationTaskId,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId: priorOmittedIsolationChildId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Prior failed isolated task resumed without explicit isolation",
              status: "failed" as const,
              result: "prior failure",
            },
            {
              id: priorHex64TaskId,
              threadId: parentThreadId,
              origin: "app_owned" as const,
              childThreadId: priorHex64ChildId,
              providerInstanceId: codexInstanceId,
              driver: "codex",
              model: "gpt-5.4",
              prompt: "Prior failed task with removed worktree and 64-hex branch",
              status: "failed" as const,
              result: "prior failure",
            },
          ]);

          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-wt-r10-removed"),
            requestNamespace: "mcp-wt-r10-removed-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:mcp-wt-r10-removed",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-r10-removed-"),
            ServerConfig.layerTest(projectRepo, {
              prefix: "delegated-wt-mcp-r10-removed-cfg-",
            }).pipe(Layer.provide(NodeServices.layer)),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map((subagents) => {
                    if (threadId === parentThreadId) {
                      return {
                        thread: makeShell(parentThreadId),
                        runs: [
                          {
                            id: parentRunId,
                            ordinal: 1,
                            status: "running",
                            rootNodeId: parentNodeId,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      } as unknown as OrchestrationV2ThreadProjection;
                    }
                    const isPriorChild =
                      threadId === priorSurvivingChildId ||
                      threadId === priorOmittedIsolationChildId ||
                      threadId === priorHex64ChildId;
                    return {
                      thread: makeShell(threadId),
                      runs: [
                        {
                          id: RunId.make(`run:${threadId}`),
                          ordinal: 1,
                          status: isPriorChild ? "failed" : "running",
                          rootNodeId: NodeId.make(`node:root:${threadId}`),
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      contextTransfers: [],
                      subagents: [],
                      messages: [],
                      nodes: [],
                      providerThreads: [],
                      providerTurns: [],
                      runtimeRequests: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }),
                ),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId) as never),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:r10-resumed-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:r10-resumed-${current.length + 1}`),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { coder: { instanceId: codexInstanceId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: () => Effect.die("unused"),
              },
            ]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "R10 Removed Prior Root Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const teamScope = yield* teamScratchpadScope(parentThreadId);
            yield* recordTeamDelegatedTaskContext(teamScope, {
              taskId: priorSurvivingTaskId,
              commandId: "cmd:r10-prior-surviving",
              childThreadId: priorSurvivingChildId,
              registrationState: "bound",
              baseSha: survivingCommitSha,
              root: removedPriorWorktree,
            });
            yield* recordTeamDelegatedTaskContext(teamScope, {
              taskId: priorOmittedIsolationTaskId,
              commandId: "cmd:r10-prior-omitted-isolation",
              childThreadId: priorOmittedIsolationChildId,
              registrationState: "bound",
              baseSha: survivingCommitSha,
              root: removedPriorWorktree,
            });
            yield* recordTeamDelegatedTaskContext(teamScope, {
              taskId: priorHex64TaskId,
              commandId: "cmd:r10-prior-hex64",
              childThreadId: priorHex64ChildId,
              registrationState: "bound",
              baseSha: hex64BranchName,
              root: removedPriorWorktree,
            });

            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const hex64Failure = yield* service
              .delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                resumeFromTaskId: priorHex64TaskId,
                title: "Resume Hex64 With Removed Root",
                task: "Reject branch name masquerading as commit ID.",
                mode: "async",
                clientRequestId: "r10-resume-hex64",
              })
              .pipe(Effect.flip);
            assert.equal(hex64Failure.code, "invalid_request");
            assert.lengthOf(
              (yield* Ref.get(dispatched)).filter((cmd) => cmd.type === "delegated_task.request"),
              0,
            );

            const resumed = yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "worktree",
              resumeFromTaskId: priorSurvivingTaskId,
              title: "Resume After Removed Checkout",
              task: "Continue from surviving recorded commit in destination repo.",
              mode: "async",
              clientRequestId: "r10-resume-surviving",
            });
            assert.equal(resumed.baseSha, survivingCommitSha);
            const savedContext = yield* readTeamDelegatedTaskContext(teamScope, resumed.taskId);
            assert.equal(savedContext?.baseSha, survivingCommitSha);
            assert.equal(savedContext?.root, projectRepo);

            const resumedImplicit = yield* service.delegateTask(scope, {
              role: "implementation",
              resumeFromTaskId: priorOmittedIsolationTaskId,
              title: "Resume Removed Isolated Without Explicit Flag",
              task: "Continue from surviving recorded commit even when isolation is omitted.",
              mode: "async",
              clientRequestId: "r10-resume-omitted-isolation",
            });
            assert.equal(resumedImplicit.baseSha, survivingCommitSha);
            const savedImplicitContext = yield* readTeamDelegatedTaskContext(
              teamScope,
              resumedImplicit.taskId,
            );
            assert.equal(savedImplicitContext?.baseSha, survivingCommitSha);
            assert.equal(savedImplicitContext?.root, projectRepo);
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (cmd): cmd is Extract<ObservedDispatchedCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 2);
          for (const request of requests) {
            assert.deepEqual(request.workspaceStrategy, {
              type: "worktree",
              baseRef: survivingCommitSha,
              branch: buildDelegatedWorktreeBranchName(request),
              startFromOrigin: false,
            });
            assert.notInclude(request.childMessage ?? "", "- worktreeReused: true");
            assert.include(request.childMessage ?? "", `- workspaceRoot: ${projectRepo}`);
          }
          const dispatchedStrategy = requests[0]?.workspaceStrategy;
          if (dispatchedStrategy?.type !== "worktree") {
            return;
          }

          const resumedWorktreePath = path.join(root, "resumed-child-wt");
          const created = yield* createDelegatedWorktreeWithRetry(git, {
            cwd: projectRepo,
            startRef: dispatchedStrategy.baseRef,
            baseBranch: "ec/resume-after-removed-checkout",
            path: resumedWorktreePath,
          });
          assert.equal(created.branch, "ec/resume-after-removed-checkout");
          assert.equal(
            (yield* runGit(resumedWorktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
            survivingCommitSha,
          );
          assert.equal(
            yield* fs.readFileString(path.join(resumedWorktreePath, "prior.txt")),
            "surviving\n",
          );
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-r10-removed-outer-"))),
  );

  it.live(
    "OrchestratorMcpService rejects new-worktree resume without recorded baseSha before default-branch discovery while preserving null-SHA reuse for a surviving worktree",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-mcp-wt-r11-nosha-" });
          const originRepo = path.join(root, "origin.git");
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "file.txt",
            "default-tip\n",
            "default main commit",
          );
          yield* fs.makeDirectory(originRepo, { recursive: true });
          yield* runGit(originRepo, ["init", "--bare", "-b", "main"]);
          yield* runGit(projectRepo, ["remote", "add", "origin", originRepo]);
          yield* runGit(projectRepo, ["push", "-u", "origin", "main"]);
          yield* runGit(projectRepo, ["remote", "set-head", "origin", "main"]);

          const removedWorktree = path.join(root, "removed-no-sha-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/removed-no-sha",
            removedWorktree,
            mainSha,
          ]);
          yield* commitFile(removedWorktree, "lost.txt", "gone\n", "commit in removed wt");
          yield* runGit(projectRepo, ["worktree", "remove", "--force", removedWorktree]);
          assert.isFalse(yield* fs.exists(removedWorktree));

          const survivingWorktree = path.join(root, "surviving-no-sha-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/surviving-no-sha",
            survivingWorktree,
            mainSha,
          ]);
          const survivingHeadSha = yield* commitFile(
            survivingWorktree,
            "alive.txt",
            "alive\n",
            "commit in surviving wt",
          );
          assert.notEqual(survivingHeadSha, mainSha);

          const projectId = ProjectId.make("project:r11-nosha");
          const parentThreadId = ThreadId.make("thread:r11-nosha-parent");
          const parentRunId = RunId.make("run:r11-nosha-parent");
          const parentNodeId = NodeId.make("node:r11-nosha-parent");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const noWtTaskId = NodeId.make("node:r11-nowt-nosha");
          const noWtChildId = ThreadId.make("thread:r11-nowt-nosha-child");
          const removedTaskId = NodeId.make("node:r11-removed-nosha");
          const removedChildId = ThreadId.make("thread:r11-removed-nosha-child");
          const survivingTaskId = NodeId.make("node:r11-surviving-nosha");
          const survivingChildId = ThreadId.make("thread:r11-surviving-nosha-child");

          const makeShell = (id: ThreadId) => ({
            id,
            projectId,
            title: id,
            worktreePath:
              id === removedChildId
                ? removedWorktree
                : id === survivingChildId
                  ? survivingWorktree
                  : null,
            branch:
              id === removedChildId
                ? "ec/removed-no-sha"
                : id === survivingChildId
                  ? "ec/surviving-no-sha"
                  : "main",
            deletedAt: null,
            delegatedFrom: null,
            createdBy: "user",
            creationSource: "web",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId: id === parentThreadId ? null : parentThreadId,
              relationshipToParent: id === parentThreadId ? null : "delegated_task",
            },
          });

          const provider: ServerProvider = {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-06-20T00:00:00.000Z",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          };

          const dispatched = yield* Ref.make<ReadonlyArray<ObservedDispatchedCommand>>([]);
          const makePriorSubagent = (id: NodeId, childThreadId: ThreadId, prompt: string) => ({
            id,
            threadId: parentThreadId,
            origin: "app_owned" as const,
            childThreadId,
            providerInstanceId: codexInstanceId,
            driver: "codex",
            model: "gpt-5.4",
            prompt,
            status: "failed" as const,
            result: "prior failure",
          });
          const tasksRef = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([
            makePriorSubagent(noWtTaskId, noWtChildId, "Prior no-wt task without baseSha"),
            makePriorSubagent(removedTaskId, removedChildId, "Prior removed-wt without baseSha"),
            makePriorSubagent(
              survivingTaskId,
              survivingChildId,
              "Prior surviving-wt without baseSha",
            ),
          ]);

          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:r11-nosha"),
            requestNamespace: "r11-nosha-test",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session:r11-nosha",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const deps = Layer.mergeAll(
            realGitLayer("delegated-wt-mcp-r11-nosha-"),
            ServerConfig.layerTest(projectRepo, {
              prefix: "delegated-wt-mcp-r11-nosha-cfg-",
            }).pipe(Layer.provide(NodeServices.layer)),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Ref.get(tasksRef).pipe(
                  Effect.map((subagents) => {
                    if (threadId === parentThreadId) {
                      return {
                        thread: makeShell(parentThreadId),
                        runs: [
                          {
                            id: parentRunId,
                            ordinal: 1,
                            status: "running",
                            rootNodeId: parentNodeId,
                            providerInstanceId: codexInstanceId,
                            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                          },
                        ],
                        contextTransfers: [],
                        subagents,
                        messages: [],
                        nodes: [],
                        providerThreads: [],
                        providerTurns: [],
                        runtimeRequests: [],
                        turnItems: [],
                      } as unknown as OrchestrationV2ThreadProjection;
                    }
                    const isPriorChild =
                      threadId === noWtChildId ||
                      threadId === removedChildId ||
                      threadId === survivingChildId;
                    return {
                      thread: makeShell(threadId),
                      runs: [
                        {
                          id: RunId.make(`run:${threadId}`),
                          ordinal: 1,
                          status: isPriorChild ? "failed" : "running",
                          rootNodeId: NodeId.make(`node:root:${threadId}`),
                          providerInstanceId: codexInstanceId,
                          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                        },
                      ],
                      contextTransfers: [],
                      subagents: [],
                      messages: [],
                      nodes: [],
                      providerThreads: [],
                      providerTurns: [],
                      runtimeRequests: [],
                      turnItems: [],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }),
                ),
              getThreadShell: (threadId) => Effect.succeed(makeShell(threadId) as never),
              delegatedTaskResultPending: () => Effect.succeed(false),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const childMessage =
                    command.type === "delegated_task.request"
                      ? yield* currentLocalLaunchMessage
                      : undefined;
                  yield* Ref.update(dispatched, (prev) => [
                    ...prev,
                    childMessage === undefined ? command : { ...command, childMessage },
                  ]);
                  if (command.type === "delegated_task.request") {
                    const current = yield* Ref.get(tasksRef);
                    const created = {
                      id: NodeId.make(`node:r11-resumed-${current.length + 1}`),
                      threadId: parentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: ThreadId.make(`thread:r11-resumed-${current.length + 1}`),
                      providerInstanceId: codexInstanceId,
                      driver: "codex",
                      model: "gpt-5.4",
                      prompt: command.task,
                      status: "running" as const,
                      result: null,
                    };
                    yield* Ref.set(tasksRef, [...current, created]);
                    return {
                      sequence: current.length + 1,
                      storedEvents: [{ event: { type: "subagent.updated", payload: created } }],
                    } as never;
                  }
                  return { sequence: 1, storedEvents: [] } as never;
                }),
            }),
            ServerSettings.layerTest({
              agentRoleAssignments: { coder: { instanceId: codexInstanceId, model: "gpt-5.4" } },
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshInstance: () => Effect.succeed([provider]),
            }),
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: () => Effect.die("unused"),
              },
            ]),
            Layer.mock(ProjectService.ProjectService)({
              getById: (requestedId) =>
                Effect.succeed(
                  requestedId === projectId
                    ? Option.some({
                        id: projectId,
                        title: "R11 No-SHA Project",
                        workspaceRoot: projectRepo,
                      } as Project)
                    : Option.none(),
                ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: () => Effect.void as never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;

            const noWtFailure = yield* service
              .delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                resumeFromTaskId: noWtTaskId,
                title: "Resume New Worktree Without Base SHA",
                task: "Must fail rather than falling back to origin/main.",
                mode: "async",
                clientRequestId: "r11-resume-nowt-nosha",
              })
              .pipe(Effect.flip);
            assert.equal(noWtFailure.code, "invalid_request");

            const removedWtFailure = yield* service
              .delegateTask(scope, {
                role: "implementation",
                isolation: "worktree",
                resumeFromTaskId: removedTaskId,
                title: "Resume Removed Worktree Without Base SHA",
                task: "Must fail rather than falling back to origin/main.",
                mode: "async",
                clientRequestId: "r11-resume-removed-nosha",
              })
              .pipe(Effect.flip);
            assert.equal(removedWtFailure.code, "invalid_request");

            const removedImplicitFailure = yield* service
              .delegateTask(scope, {
                role: "implementation",
                resumeFromTaskId: removedTaskId,
                title: "Resume Removed Worktree Without Base SHA Or Isolation",
                task: "Must fail rather than using deleted cwd or origin/main.",
                mode: "async",
                clientRequestId: "r11-resume-removed-nosha-implicit",
              })
              .pipe(Effect.flip);
            assert.equal(removedImplicitFailure.code, "invalid_request");

            assert.lengthOf(
              (yield* Ref.get(dispatched)).filter((cmd) => cmd.type === "delegated_task.request"),
              0,
            );

            const reusedSurviving = yield* service.delegateTask(scope, {
              role: "implementation",
              isolation: "worktree",
              resumeFromTaskId: survivingTaskId,
              title: "Reuse Surviving Worktree Without Base SHA",
              task: "Approved null-SHA exception applies only to surviving worktree reuse.",
              mode: "async",
              clientRequestId: "r11-reuse-surviving-nosha",
            });
            assert.equal(reusedSurviving.baseSha, survivingHeadSha);
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps))));

          const requests = (yield* Ref.get(dispatched)).filter(
            (cmd): cmd is Extract<ObservedDispatchedCommand, { type: "delegated_task.request" }> =>
              cmd.type === "delegated_task.request",
          );
          assert.lengthOf(requests, 1);
          assert.deepEqual(requests[0]?.workspaceStrategy, {
            type: "existing_worktree",
            worktreePath: survivingWorktree,
            branch: "ec/surviving-no-sha",
          });
          assert.include(requests[0]?.childMessage ?? "", "- worktreeReused: true");
          assert.include(requests[0]?.childMessage ?? "", `- workspaceRoot: ${survivingWorktree}`);
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-mcp-r11-nosha-outer-"))),
  );

  it.live(
    "inspectPriorWorktreeSurvival classifies dirty, unborn-branch, prunable, and removed worktrees with real git",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-wt-inspect-r12-" });
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "base.txt",
            "base\n",
            "initial commit",
          );

          const dirtyWorktree = path.join(root, "dirty-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r12-dirty",
            dirtyWorktree,
            mainSha,
          ]);
          yield* fs.writeFileString(path.join(dirtyWorktree, "uncommitted.txt"), "draft\n");

          const unbornWorktree = path.join(root, "unborn-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "--orphan",
            "-b",
            "ec/r12-unborn",
            unbornWorktree,
          ]);

          const prunableWorktree = path.join(root, "prunable-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r12-prunable",
            prunableWorktree,
            mainSha,
          ]);
          yield* fs.remove(prunableWorktree, { recursive: true });

          const removedWorktree = path.join(root, "removed-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r12-removed",
            removedWorktree,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "remove", "--force", removedWorktree]);

          const dirtyResult = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: dirtyWorktree,
          });
          assert.deepEqual(dirtyResult, {
            survives: true,
            pathExists: true,
            registered: true,
            prunable: false,
          });

          const unbornResult = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: unbornWorktree,
          });
          assert.deepEqual(unbornResult, {
            survives: true,
            pathExists: true,
            registered: true,
            prunable: false,
          });

          const prunableResult = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: prunableWorktree,
          });
          assert.deepEqual(prunableResult, {
            survives: false,
            pathExists: false,
            registered: true,
            prunable: true,
          });

          const removedResult = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: removedWorktree,
          });
          assert.deepEqual(removedResult, {
            survives: false,
            pathExists: false,
            registered: false,
            prunable: false,
          });
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-r12-inspect-"))),
  );

  it.live(
    "inspectPriorWorktreeSurvival rejects replacement clone directories as worktree_path_conflict and truncated worktree list output as worktree_inspection_failed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-wt-inspect-r13-" });
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "base.txt",
            "base\n",
            "initial commit",
          );

          const replacedPath = path.join(root, "replaced-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r13-replaced",
            replacedPath,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "remove", "--force", replacedPath]);
          // Occupy the removed worktree path with a separate clone containing the same base SHA.
          yield* runGit(root, ["clone", projectRepo, replacedPath]);
          assert.equal((yield* runGit(replacedPath, ["rev-parse", "HEAD"])).stdout.trim(), mainSha);

          const cloneConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: replacedPath,
          }).pipe(Effect.flip);
          assert.instanceOf(cloneConflict, DelegatedWorktreeError);
          assert.equal(cloneConflict.code, "worktree_path_conflict");

          const prunableReplacedPath = path.join(root, "prunable-replaced-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r13-prunable-replaced",
            prunableReplacedPath,
            mainSha,
          ]);
          yield* fs.remove(prunableReplacedPath, { recursive: true });
          yield* fs.makeDirectory(prunableReplacedPath, { recursive: true });

          const prunableConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: prunableReplacedPath,
          }).pipe(Effect.flip);
          assert.instanceOf(prunableConflict, DelegatedWorktreeError);
          assert.equal(prunableConflict.code, "worktree_path_conflict");

          const missingLockedPath = path.join(root, "missing-locked-wt");
          const truncatedGit: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute"> = {
            execute: () =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: `worktree ${projectRepo}\0HEAD ${mainSha}\0branch refs/heads/main\0\0`,
                stderr: "",
                stdoutTruncated: true,
                stderrTruncated: false,
              }),
          };
          const truncatedError = yield* inspectPriorWorktreeSurvival(truncatedGit, {
            workspaceRoot: projectRepo,
            priorWorktreePath: missingLockedPath,
          }).pipe(Effect.flip);
          assert.instanceOf(truncatedError, DelegatedWorktreeError);
          assert.equal(truncatedError.code, "worktree_inspection_failed");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-r13-inspect-"))),
  );

  it.live(
    "inspectPriorWorktreeSurvival rejects locked-registration replacement clones, forged gitdirs, non-git dirs, and truncated rev-parse output while accepting locked dirty and unborn checkouts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "ec-wt-inspect-r14-" });
          const projectRepo = path.join(root, "project");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "base.txt",
            "base\n",
            "initial commit",
          );

          // 1. Locked worktree deleted and replaced by an independent clone containing the base SHA.
          const lockedClonePath = path.join(root, "locked-replaced-clone");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r14-locked-clone",
            lockedClonePath,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "lock", lockedClonePath]);
          yield* fs.remove(lockedClonePath, { recursive: true });
          yield* runGit(root, ["clone", projectRepo, lockedClonePath]);
          assert.equal(
            (yield* runGit(lockedClonePath, ["rev-parse", "HEAD"])).stdout.trim(),
            mainSha,
          );
          const listOut = (yield* runGit(projectRepo, ["worktree", "list", "--porcelain", "-z"]))
            .stdout;
          assert.include(listOut, "locked");

          const lockedCloneConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: lockedClonePath,
          }).pipe(Effect.flip);
          assert.instanceOf(lockedCloneConflict, DelegatedWorktreeError);
          assert.equal(lockedCloneConflict.code, "worktree_path_conflict");

          // 2. Locked worktree replaced by a plain non-git directory.
          const lockedNonGitPath = path.join(root, "locked-non-git");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r14-locked-nongit",
            lockedNonGitPath,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "lock", lockedNonGitPath]);
          yield* fs.remove(lockedNonGitPath, { recursive: true });
          yield* fs.makeDirectory(lockedNonGitPath, { recursive: true });

          const nonGitConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: lockedNonGitPath,
          }).pipe(Effect.flip);
          assert.instanceOf(nonGitConflict, DelegatedWorktreeError);
          assert.equal(nonGitConflict.code, "worktree_path_conflict");

          // 3. Locked worktree replaced with a forged .git file pointing at another linked worktree's admin dir.
          const legitLockedDirty = path.join(root, "legit-locked-dirty");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r14-legit-dirty",
            legitLockedDirty,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "lock", legitLockedDirty]);
          yield* fs.writeFileString(path.join(legitLockedDirty, "dirty.txt"), "wip\n");

          const forgedGitdirPath = path.join(root, "locked-forged-gitdir");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r14-forged",
            forgedGitdirPath,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "lock", forgedGitdirPath]);
          yield* fs.remove(forgedGitdirPath, { recursive: true });
          yield* fs.makeDirectory(forgedGitdirPath, { recursive: true });
          const legitDotGit = yield* fs.readFileString(path.join(legitLockedDirty, ".git"));
          yield* fs.writeFileString(path.join(forgedGitdirPath, ".git"), legitDotGit);

          const forgedConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: forgedGitdirPath,
          }).pipe(Effect.flip);
          assert.instanceOf(forgedConflict, DelegatedWorktreeError);
          assert.equal(forgedConflict.code, "worktree_path_conflict");

          // 4. Locked worktree whose directory was deleted and not replaced does not survive.
          const lockedMissingPath = path.join(root, "locked-missing");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r14-locked-missing",
            lockedMissingPath,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "lock", lockedMissingPath]);
          yield* fs.remove(lockedMissingPath, { recursive: true });

          const lockedMissingResult = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: lockedMissingPath,
          });
          assert.deepEqual(lockedMissingResult, {
            survives: false,
            pathExists: false,
            registered: true,
            prunable: false,
          });

          // 5. Genuine locked dirty and locked unborn worktrees still survive without resolving HEAD.
          const lockedUnborn = path.join(root, "legit-locked-unborn");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "--orphan",
            "-b",
            "ec/r14-locked-unborn",
            lockedUnborn,
          ]);
          yield* runGit(projectRepo, ["worktree", "lock", lockedUnborn]);

          assert.deepEqual(
            yield* inspectPriorWorktreeSurvival(git, {
              workspaceRoot: projectRepo,
              priorWorktreePath: legitLockedDirty,
            }),
            { survives: true, pathExists: true, registered: true, prunable: false },
          );
          assert.deepEqual(
            yield* inspectPriorWorktreeSurvival(git, {
              workspaceRoot: projectRepo,
              priorWorktreePath: lockedUnborn,
            }),
            { survives: true, pathExists: true, registered: true, prunable: false },
          );

          // 6. Truncated rev-parse output fails as worktree_inspection_failed.
          const truncatedRevParseGit: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute"> = {
            execute: (input) =>
              input.args[0] === "worktree" && input.args[1] === "list"
                ? git.execute(input)
                : Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(0),
                    stdout: `${projectRepo}/.git\n`,
                    stderr: "",
                    stdoutTruncated: true,
                    stderrTruncated: false,
                  }),
          };
          const truncatedRevParseErr = yield* inspectPriorWorktreeSurvival(truncatedRevParseGit, {
            workspaceRoot: projectRepo,
            priorWorktreePath: legitLockedDirty,
          }).pipe(Effect.flip);
          assert.instanceOf(truncatedRevParseErr, DelegatedWorktreeError);
          assert.equal(truncatedRevParseErr.code, "worktree_inspection_failed");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-r14-inspect-"))),
  );

  it.effect(
    "createDelegatedWorktreeWithRetry preserves interrupt-only causes instead of converting them into defects",
    () =>
      Effect.gen(function* () {
        const attemptsRef = yield* Ref.make(0);
        const interruptedGit = {
          createWorktree: () =>
            Ref.update(attemptsRef, (count) => count + 1).pipe(Effect.andThen(Effect.interrupt)),
          hasCommit: () => Effect.succeed(false),
          execute: () =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(1),
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        };

        const exit = yield* Effect.exit(
          createDelegatedWorktreeWithRetry(interruptedGit, {
            cwd: "/repo",
            startRef: "main",
            baseBranch: "ec/interrupted-create",
          }),
        );

        assert.equal(yield* Ref.get(attemptsRef), 1);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.isTrue(Cause.hasInterruptsOnly(exit.cause));
          assert.isFalse(Cause.hasDies(exit.cause));
        }
      }),
  );

  it.live(
    "inspectPriorWorktreeSurvival rejects main checkout and directory junctions/symlinks pointing to workspaceRoot or main checkout as worktree_path_conflict",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "ec-wt-r15-junction-main-",
          });
          const projectRepo = path.join(root, "repo");
          const mainSha = yield* initRepoWithCommit(
            projectRepo,
            "main",
            "README.md",
            "hi\n",
            "init",
          );

          const platform = yield* HostProcess.Platform;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const createDirectoryLink = (targetPath: string, linkPath: string) =>
            platform === "win32"
              ? spawner
                  .exitCode(
                    ChildProcess.make("cmd.exe", ["/c", "mklink", "/J", linkPath, targetPath]),
                  )
                  .pipe(
                    Effect.tap((exitCode) => Effect.sync(() => assert.equal(Number(exitCode), 0))),
                  )
              : fs.symlink(targetPath, linkPath);

          // 1. Direct main checkout path is not an isolated linked worktree.
          const directMainConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: projectRepo,
          }).pipe(Effect.flip);
          assert.instanceOf(directMainConflict, DelegatedWorktreeError);
          assert.equal(directMainConflict.code, "worktree_path_conflict");

          // 2. Removed prior worktree replaced by a directory junction/symlink pointing to workspaceRoot.
          const junctionPriorPath = path.join(root, "prior-junction-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r15-junction-wt",
            junctionPriorPath,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "remove", "--force", junctionPriorPath]);
          yield* createDirectoryLink(projectRepo, junctionPriorPath);

          const junctionConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: junctionPriorPath,
          }).pipe(Effect.flip);
          assert.instanceOf(junctionConflict, DelegatedWorktreeError);
          assert.equal(junctionConflict.code, "worktree_path_conflict");

          // 3. Locked prior worktree removed and replaced by a directory junction/symlink pointing to workspaceRoot.
          const lockedJunctionPath = path.join(root, "locked-junction-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r15-locked-junction",
            lockedJunctionPath,
            mainSha,
          ]);
          yield* runGit(projectRepo, ["worktree", "lock", lockedJunctionPath]);
          yield* fs.remove(lockedJunctionPath, { recursive: true });
          yield* createDirectoryLink(projectRepo, lockedJunctionPath);

          const lockedJunctionConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: projectRepo,
            priorWorktreePath: lockedJunctionPath,
          }).pipe(Effect.flip);
          assert.instanceOf(lockedJunctionConflict, DelegatedWorktreeError);
          assert.equal(lockedJunctionConflict.code, "worktree_path_conflict");

          // 4. Even when workspaceRoot is a linked worktree, a junction to the main checkout must fail.
          const siblingWorktree = path.join(root, "sibling-ws-wt");
          yield* runGit(projectRepo, [
            "worktree",
            "add",
            "-b",
            "ec/r15-sibling-ws",
            siblingWorktree,
            mainSha,
          ]);
          const mainFromSiblingConflict = yield* inspectPriorWorktreeSurvival(git, {
            workspaceRoot: siblingWorktree,
            priorWorktreePath: junctionPriorPath,
          }).pipe(Effect.flip);
          assert.instanceOf(mainFromSiblingConflict, DelegatedWorktreeError);
          assert.equal(mainFromSiblingConflict.code, "worktree_path_conflict");
        }),
      ).pipe(Effect.provide(realGitLayer("delegated-wt-r15-junction-"))),
  );

  it.effect(
    "createDelegatedWorktreeWithRetry does not retry combined failure causes and preserves all constituent reasons",
    () =>
      Effect.gen(function* () {
        const contentionError = new GitCommandError({
          operation: "GitVcsDriver.createWorktree.createBranch",
          command: "git worktree add -b ec/combined-cause",
          cwd: "/repo",
          exitCode: 128,
          reason: "branch_already_exists",
          detail: "fatal: a branch named 'ec/combined-cause' already exists",
        });
        const secondaryError = new GitCommandError({
          operation: "GitVcsDriver.createWorktree.createBranch",
          command: "git worktree add -b ec/combined-cause",
          cwd: "/repo",
          exitCode: 128,
          detail: "fatal: secondary concurrent error",
        });
        const defect = new Error("unexpected sibling defect");

        const runWithCause = (combinedCause: Cause.Cause<GitCommandError>) =>
          Effect.gen(function* () {
            const attemptsRef = yield* Ref.make(0);
            const stubGit = {
              createWorktree: () =>
                Ref.update(attemptsRef, (count) => count + 1).pipe(
                  Effect.andThen(Effect.failCause(combinedCause)),
                ),
              hasCommit: () => Effect.succeed(false),
              execute: ({ args }: { readonly args: ReadonlyArray<string> }) => {
                const checksCandidate = args.some((arg) => arg.includes("ec/combined-cause"));
                return Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(checksCandidate ? 0 : 1),
                  stdout: checksCandidate ? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n" : "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                });
              },
            };
            const exit = yield* Effect.exit(
              createDelegatedWorktreeWithRetry(stubGit, {
                cwd: "/repo",
                startRef: "main",
                baseBranch: "ec/combined-cause",
                maxAttempts: 5,
              }),
            );
            const attempts = yield* Ref.get(attemptsRef);
            return { exit, attempts } as const;
          });

        // 1. Contention failure + defect must NOT retry and must preserve both Fail and Die reasons.
        const failAndDie = yield* runWithCause(
          Cause.combine(Cause.fail(contentionError), Cause.die(defect)),
        );
        assert.equal(failAndDie.attempts, 1);
        assert.isTrue(Exit.isFailure(failAndDie.exit));
        if (Exit.isFailure(failAndDie.exit)) {
          assert.isTrue(Cause.hasFails(failAndDie.exit.cause));
          assert.isTrue(Cause.hasDies(failAndDie.exit.cause));
          assert.equal(failAndDie.exit.cause.reasons.length, 2);
          const failReasons = failAndDie.exit.cause.reasons.filter(Cause.isFailReason);
          const dieReasons = failAndDie.exit.cause.reasons.filter(Cause.isDieReason);
          assert.lengthOf(failReasons, 1);
          assert.lengthOf(dieReasons, 1);
          assert.strictEqual(failReasons[0]?.error, contentionError);
          assert.strictEqual(dieReasons[0]?.defect, defect);
        }

        // 2. Contention failure + interrupt must NOT retry and must preserve both Fail and Interrupt reasons.
        const failAndInterrupt = yield* runWithCause(
          Cause.combine(Cause.fail(contentionError), Cause.interrupt()),
        );
        assert.equal(failAndInterrupt.attempts, 1);
        assert.isTrue(Exit.isFailure(failAndInterrupt.exit));
        if (Exit.isFailure(failAndInterrupt.exit)) {
          assert.isTrue(Cause.hasFails(failAndInterrupt.exit.cause));
          assert.isTrue(Cause.hasInterrupts(failAndInterrupt.exit.cause));
          assert.equal(failAndInterrupt.exit.cause.reasons.length, 2);
          const failReasons = failAndInterrupt.exit.cause.reasons.filter(Cause.isFailReason);
          const interruptReasons = failAndInterrupt.exit.cause.reasons.filter(
            Cause.isInterruptReason,
          );
          assert.lengthOf(failReasons, 1);
          assert.lengthOf(interruptReasons, 1);
          assert.strictEqual(failReasons[0]?.error, contentionError);
        }

        // 3. Multiple typed failures must NOT retry and must preserve both Fail reasons.
        const multiFail = yield* runWithCause(
          Cause.combine(Cause.fail(contentionError), Cause.fail(secondaryError)),
        );
        assert.equal(multiFail.attempts, 1);
        assert.isTrue(Exit.isFailure(multiFail.exit));
        if (Exit.isFailure(multiFail.exit)) {
          assert.isTrue(Cause.hasFails(multiFail.exit.cause));
          assert.isFalse(Cause.hasDies(multiFail.exit.cause));
          assert.isFalse(Cause.hasInterrupts(multiFail.exit.cause));
          assert.equal(multiFail.exit.cause.reasons.length, 2);
          const failReasons = multiFail.exit.cause.reasons.filter(Cause.isFailReason);
          assert.lengthOf(failReasons, 2);
          assert.strictEqual(failReasons[0]?.error, contentionError);
          assert.strictEqual(failReasons[1]?.error, secondaryError);
        }
      }),
  );
});
