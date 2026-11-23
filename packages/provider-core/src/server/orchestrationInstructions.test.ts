import { assert, describe, it } from "@effect/vitest";

import {
  EC_CODE_DEVICE_TOOL_INSTRUCTIONS,
  EC_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  EC_CODE_ORCHESTRATION_INSTRUCTIONS,
  EC_CODE_ORCHESTRATION_INSTRUCTIONS_RESOLVED_ROSTER,
  EC_CODE_ORCHESTRATION_SECTIONS,
  EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(EC_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(EC_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(EC_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      EC_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      EC_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      EC_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      EC_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), EC_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## Egress Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), EC_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## Egress Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), EC_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), EC_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      rosterResolved: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, EC_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Egress Code devices",
    );
  });
});

describe("T3 orchestration instructions", () => {
  const discoveryLine = "Call `orchestrator_capabilities` once per thread";
  const rosterLine = "Teammates are pre-resolved";

  it("tell non-team agents to discover capabilities once per thread", () => {
    assert.include(t3OrchestrationSystemPrompt(true, false), discoveryLine);
    assert.include(
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      }),
      discoveryLine,
    );
    assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS, discoveryLine);
    assert.isTrue(EC_CODE_ORCHESTRATION_SECTIONS[0]?.includes(discoveryLine));
  });

  it("suppress capability discovery for pre-resolved rosters", () => {
    const resolvedSystem = t3OrchestrationSystemPrompt(true, false, true);
    assert.include(resolvedSystem, rosterLine);
    assert.notInclude(resolvedSystem, discoveryLine);

    const resolvedPrompt = t3OrchestrationPrompt({
      prompt: "Check the login screen.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      rosterResolved: true,
    });
    assert.include(resolvedPrompt, rosterLine);
    assert.notInclude(resolvedPrompt, discoveryLine);

    assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS_RESOLVED_ROSTER, rosterLine);
    assert.notInclude(EC_CODE_ORCHESTRATION_INSTRUCTIONS_RESOLVED_ROSTER, discoveryLine);
    assert.include(EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER[0], rosterLine);
    assert.isTrue(
      EC_CODE_ORCHESTRATION_SECTIONS_RESOLVED_ROSTER.every(
        (section) => !section.includes(discoveryLine),
      ),
    );
  });

  it("routes workspace exploration through Inspector and bounded ec_ws_* reads", () => {
    for (const tool of [
      "ec_ws_map",
      "ec_ws_search",
      "ec_ws_symbols",
      "ec_ws_read",
      "ec_ws_recent",
    ] as const) {
      assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS, tool);
    }
    assert.include(
      EC_CODE_ORCHESTRATION_INSTRUCTIONS,
      'route read-only codebase surveys to a leaf Inspector via `delegate_task` with `role:"inspector"`',
    );
    assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS, "Do not pull whole files into context");
    assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS, "open an LSP");
    assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS, "discovers `roots`");
    assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS, "pass `root`");
    assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS, "ec_lesson_read");
    assert.include(EC_CODE_ORCHESTRATION_INSTRUCTIONS, "ec_build_hint");
    assert.include(
      EC_CODE_ORCHESTRATION_INSTRUCTIONS,
      "wait only when a hint reports a live thread on one of them",
    );
    assert.include(
      EC_CODE_ORCHESTRATION_INSTRUCTIONS,
      'use `mode:"wait"` (`timeoutMs:300000`) for one sequential blocker and `mode:"async"` for parallel work',
    );
  });

  it("trims top-level, browser, desktop and linked-environment prose for delegated subagents", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: true,
      rosterResolved: false,
    } as const;
    for (const role of ["inspector", "planner", "coder", "implementation", "reviewer", "review"]) {
      const subagent = t3AcpPromptWithInstructions({
        prompt: "Check the diff.",
        state: { ...state, delegatedRole: role },
      });
      assert.notInclude(subagent, "## Egress Code browser");
      assert.notInclude(subagent, "preview_*");
      assert.notInclude(subagent, "computer_screenshot");
      assert.notInclude(subagent, "## Egress Code devices");
      assert.notInclude(subagent, "device_open");
      assert.notInclude(subagent, "ec_thread_launch");
      assert.notInclude(subagent, "ec_environment_links");
      assert.notInclude(subagent, "ec_environment_link");
      assert.notInclude(subagent, "Orchestrator leading an agent team");
      assert.include(subagent, "## Egress Code orchestration");
      assert.include(subagent, "ec_checklist");
      assert.include(subagent, "ACP fallback");
    }

    const coder = t3AcpPromptWithInstructions({
      prompt: "Check the diff.",
      state: { ...state, delegatedRole: "coder" },
    });
    assert.include(coder, "ec_thread_read");
    assert.include(coder, "html_preview");

    const inspector = t3AcpPromptWithInstructions({
      prompt: "Survey the module.",
      state: { ...state, delegatedRole: "inspector" },
    });
    assert.notInclude(inspector, "ec_thread_read");

    const followup = t3AcpPromptWithInstructions({
      prompt: "Again.",
      state: { ...state, delegatedRole: "coder" },
      previousState: { ...state, delegatedRole: "inspector" },
    });
    assert.include(followup, "ec_checklist");

    const untrimmed = t3AcpPromptWithInstructions({ prompt: "Go.", state });
    assert.include(untrimmed, "## Egress Code browser");
    assert.include(untrimmed, "ec_thread_launch");
    assert.include(untrimmed, "Orchestrator leading an agent team");
  });

  it("reach ACP agents again when the roster becomes pre-resolved mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      rosterResolved: false,
    } as const;
    const resolved = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, rosterResolved: true },
      previousState: state,
    });
    assert.include(resolved, rosterLine);
    assert.notInclude(resolved, discoveryLine);
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Again.",
        state: { ...state, rosterResolved: true },
        previousState: { ...state, rosterResolved: true },
      }),
      "Again.",
    );
  });
});
