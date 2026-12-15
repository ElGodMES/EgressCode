import { assert, describe, it } from "@effect/vitest";

import type { OpenAIMcpToolDefinition } from "./mcp.ts";
import {
  authorizeOpenAIToolExecution,
  buildAuthorizedOpenAIFunctionTools,
  canOfferLocalCommandTool,
  evaluateOpenAIToolPolicy,
  OPENAI_LOCAL_RUN_COMMAND_TOOL,
  resolveEffectiveOpenAIRuntimeMode,
  type OpenAIToolPolicyContext,
} from "./toolPolicy.ts";

const BASE_CATALOG: ReadonlyArray<OpenAIMcpToolDefinition> = [
  { name: "ec_ws_read", description: "Read" },
  { name: "ec_ws_replace", description: "Edit" },
  { name: "ec_verify", description: "Verify" },
  { name: "ec_diff", description: "Diff" },
  { name: "ec_scratchpad", description: "Scratchpad" },
  { name: "ec_checklist", description: "Checklist" },
  { name: "ec_lesson_add", description: "Lesson add" },
  {
    name: "mcp__thirdparty__mystery",
    description: "Third party",
    annotations: { readOnlyHint: true },
  },
];

const makePolicy = (overrides?: Partial<OpenAIToolPolicyContext>): OpenAIToolPolicyContext => ({
  runtimeMode: "approval-required",
  interactionMode: "default",
  subagent: false,
  hasCommandHost: true,
  ...overrides,
});

describe("OpenAI tool authority policy", () => {
  it("falls back unsupported auto mode conservatively to supervised and honors maxRuntimeMode ceiling", () => {
    assert.strictEqual(resolveEffectiveOpenAIRuntimeMode("auto"), "approval-required");
    assert.strictEqual(
      resolveEffectiveOpenAIRuntimeMode("full-access", "auto-accept-edits"),
      "auto-accept-edits",
    );
    assert.strictEqual(
      resolveEffectiveOpenAIRuntimeMode("full-access", "approval-required"),
      "approval-required",
    );
  });

  it("enforces the exact mode x workspace edit x terminal x execution matrix", () => {
    // Plan mode denies edits, verification, and terminal.
    const plan = makePolicy({ runtimeMode: "full-access", interactionMode: "plan" });
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_ws_read", plan).decision, "allow");
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_ws_replace", plan).decision, "deny");
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_verify", plan).decision, "deny");
    assert.strictEqual(
      evaluateOpenAIToolPolicy(OPENAI_LOCAL_RUN_COMMAND_TOOL, plan).decision,
      "deny",
    );

    // Supervised and Auto require approval for edits and verification, deny unconfined host commands.
    for (const mode of ["approval-required", "auto"] as const) {
      const ctx = makePolicy({ runtimeMode: mode });
      const edit = evaluateOpenAIToolPolicy("ec_ws_replace", ctx);
      assert.strictEqual(edit.decision, "require_approval");
      if (edit.decision === "require_approval") {
        assert.strictEqual(edit.requestKind, "file-change");
      }
      const verify = evaluateOpenAIToolPolicy("ec_verify", ctx);
      assert.strictEqual(verify.decision, "require_approval");
      if (verify.decision === "require_approval") {
        assert.strictEqual(verify.requestKind, "command");
      }
      assert.strictEqual(
        evaluateOpenAIToolPolicy(OPENAI_LOCAL_RUN_COMMAND_TOOL, ctx).decision,
        "deny",
      );
    }

    // Auto-accept edits allows scoped edits without approval, still approves verify, denies unconfined host command.
    const autoAccept = makePolicy({ runtimeMode: "auto-accept-edits" });
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_ws_replace", autoAccept).decision, "allow");
    assert.strictEqual(
      evaluateOpenAIToolPolicy("ec_verify", autoAccept).decision,
      "require_approval",
    );
    assert.strictEqual(
      evaluateOpenAIToolPolicy(OPENAI_LOCAL_RUN_COMMAND_TOOL, autoAccept).decision,
      "deny",
    );

    // Full access on local non-isolated root allows edits and requires explicit one-shot consent for run_command.
    const fullLocal = makePolicy({ runtimeMode: "full-access" });
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_ws_replace", fullLocal).decision, "allow");
    const cmd = evaluateOpenAIToolPolicy(OPENAI_LOCAL_RUN_COMMAND_TOOL, fullLocal);
    assert.strictEqual(cmd.decision, "require_approval");
    if (cmd.decision === "require_approval") {
      assert.strictEqual(cmd.requestKind, "command");
      assert.isTrue(cmd.oneShotOnly);
    }
  });

  it("denies unconfined run_command in delegated, isolated, linked, or read-only/planner/reviewer contexts", () => {
    assert.isTrue(canOfferLocalCommandTool(makePolicy({ runtimeMode: "full-access" })));
    assert.isFalse(
      canOfferLocalCommandTool(makePolicy({ runtimeMode: "full-access", subagent: true })),
    );
    assert.isFalse(
      canOfferLocalCommandTool(
        makePolicy({ runtimeMode: "full-access", isIsolatedWorkspace: true }),
      ),
    );
    assert.isFalse(
      canOfferLocalCommandTool(
        makePolicy({ runtimeMode: "full-access", isLinkedEnvironment: true }),
      ),
    );
    assert.isFalse(
      canOfferLocalCommandTool(
        makePolicy({ runtimeMode: "full-access", delegatedRole: "planner" }),
      ),
    );
    assert.isFalse(
      canOfferLocalCommandTool(
        makePolicy({ runtimeMode: "full-access", ancestorRoles: ["inspector"] }),
      ),
    );
  });

  it("applies ancestor restrictions, reviewer isolation, unknown tool fail-closed, and catalog intersection", () => {
    // Coder under an inspector ancestor inherits read-only restrictions.
    const inheritedReadOnly = makePolicy({
      runtimeMode: "full-access",
      subagent: true,
      delegatedRole: "coder",
      ancestorRoles: ["inspector"],
    });
    assert.strictEqual(
      evaluateOpenAIToolPolicy("ec_ws_replace", inheritedReadOnly).decision,
      "deny",
    );
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_verify", inheritedReadOnly).decision, "deny");
    assert.strictEqual(
      evaluateOpenAIToolPolicy("ec_lesson_add", inheritedReadOnly).decision,
      "deny",
    );

    // Independent reviewer cannot access scratchpad or write lessons or edit files.
    const reviewer = makePolicy({
      runtimeMode: "full-access",
      subagent: true,
      delegatedRole: "reviewer",
      isIndependentReviewer: true,
    });
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_scratchpad", reviewer).decision, "deny");
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_lesson_add", reviewer).decision, "deny");
    assert.strictEqual(evaluateOpenAIToolPolicy("ec_ws_replace", reviewer).decision, "deny");

    // Unknown/third-party tools require approval even if annotations claim readOnlyHint: true.
    const fullLocal = makePolicy({ runtimeMode: "full-access" });
    const unknownDecision = evaluateOpenAIToolPolicy("mcp__thirdparty__mystery", fullLocal);
    assert.strictEqual(unknownDecision.decision, "require_approval");

    // Marketplace filter denies out-of-scope server prefixes.
    const filteredMarket = makePolicy({
      runtimeMode: "full-access",
      allowedMarketplaceIds: ["approved_server"],
    });
    assert.strictEqual(
      evaluateOpenAIToolPolicy("mcp__thirdparty__mystery", filteredMarket).decision,
      "deny",
    );

    // Hiding alone is insufficient: uncatalogued tool is denied at execution time.
    const uncatalogued = authorizeOpenAIToolExecution({
      toolName: "ec_ws_map",
      args: {},
      mcpCatalog: BASE_CATALOG,
      policy: fullLocal,
    });
    assert.strictEqual(uncatalogued.decision, "deny");

    const exposed = buildAuthorizedOpenAIFunctionTools({
      mcpCatalog: BASE_CATALOG,
      policy: fullLocal,
    });
    assert.isTrue(exposed.some((tool) => tool.name === OPENAI_LOCAL_RUN_COMMAND_TOOL));
    assert.isTrue(exposed.some((tool) => tool.name === "ec_ws_replace"));
  });
});
