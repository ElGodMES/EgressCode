import "~/index.css";

import {
  type AgentRole,
  type AgentRoleAssignments,
  type AgentTeam,
  type AgentTeamSlot,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@egresscode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { AppModelOption } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { AgentModeSelect } from "./AgentModeSelect";
import { resolveTeamRosterTooltipEntries } from "./sendToTeamComposer.logic";
import { TeamRosterHoverCard } from "./TeamRosterHoverCard";

const CODEX_ID = ProviderInstanceId.make("codex");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const AG_ID = ProviderInstanceId.make("antigravity");

const TEN_ROLES: ReadonlyArray<AgentRole> = [
  { id: "orchestrator", label: "Orchestrator" },
  { id: "perf", label: "Performance Inspector" },
  { id: "integration", label: "Integration Specialist" },
  { id: "security", label: "Security Reviewer" },
  { id: "architect", label: "Architect" },
  { id: "coder", label: "Coder" },
  { id: "tester", label: "Tester" },
  { id: "docs", label: "Docs Writer" },
  { id: "ux", label: "UX Reviewer" },
  { id: "release", label: "Release Lead" },
];

function makeProviderEntry(input: {
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  displayName: string;
  models: ReadonlyArray<ServerProviderModel>;
}): ProviderInstanceEntry {
  const snapshot: ServerProvider = {
    instanceId: input.instanceId,
    driver: input.driverKind,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-03-17T19:12:28.000Z",
    models: input.models,
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId: input.instanceId,
    driverKind: input.driverKind,
    displayName: input.displayName,
    enabled: true,
    installed: true,
    status: "ready",
    isDefault: input.driverKind === "codex",
    isAvailable: true,
    snapshot,
    models: input.models,
  };
}

const ANTIGRAVITY_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
      ],
    },
  },
  {
    slug: "gemini-4-neon",
    name: "Gemini 4 Neon",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
      ],
    },
  },
];

const CLAUDE_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          role: "reasoning",
          options: [
            { id: "high", label: "High" },
            { id: "max", label: "Max" },
            { id: "auto", label: "Auto" },
          ],
        },
      ],
    },
  },
];

const CODEX_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "gpt-5.4",
    name: "GPT-5.4",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          role: "reasoning",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
      ],
    },
  },
  {
    slug: "gpt-5.5",
    name: "GPT-5.5",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          role: "reasoning",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
      ],
    },
  },
  {
    slug: "custom-ultra-long-reasoning-model-preview-alpha-beta",
    name: "Custom Ultra Long Reasoning Model Preview Alpha Beta Gamma Delta Epsilon",
    isCustom: true,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          role: "reasoning",
          options: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
      ],
    },
  },
];

const PROVIDER_ENTRIES: ReadonlyArray<ProviderInstanceEntry> = [
  makeProviderEntry({
    instanceId: CODEX_ID,
    driverKind: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    models: CODEX_MODELS,
  }),
  makeProviderEntry({
    instanceId: CLAUDE_ID,
    driverKind: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    models: CLAUDE_MODELS,
  }),
  makeProviderEntry({
    instanceId: AG_ID,
    driverKind: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    models: ANTIGRAVITY_MODELS,
  }),
];

function toAppOptions(models: ReadonlyArray<ServerProviderModel>): ReadonlyArray<AppModelOption> {
  return models.map((model) => ({
    slug: model.slug,
    name: model.name,
    isCustom: model.isCustom,
  }));
}

const MODEL_OPTIONS_BY_INSTANCE: ReadonlyMap<
  ProviderInstanceId,
  ReadonlyArray<AppModelOption>
> = new Map([
  [CODEX_ID, toAppOptions(CODEX_MODELS)],
  [CLAUDE_ID, toAppOptions(CLAUDE_MODELS)],
  [AG_ID, toAppOptions(ANTIGRAVITY_MODELS)],
]);

const GEMINI_ROLES: AgentRoleAssignments = {
  orchestrator: {
    instanceId: AG_ID,
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "low" }],
  },
  perf: {
    instanceId: AG_ID,
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "xhigh" }],
  },
  integration: { instanceId: AG_ID, model: "gemini-4-hydrogen" },
  security: {
    instanceId: AG_ID,
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "high" }],
  },
  architect: {
    instanceId: AG_ID,
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "medium" }],
  },
  coder: { instanceId: AG_ID, model: "gemini-4-hydrogen" },
  tester: {
    instanceId: AG_ID,
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "low" }],
  },
  docs: { instanceId: AG_ID, model: "gemini-4-hydrogen" },
  ux: {
    instanceId: AG_ID,
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "medium" }],
  },
  release: {
    instanceId: AG_ID,
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  },
};

const GCD_ROLES: AgentRoleAssignments = {
  orchestrator: {
    instanceId: CLAUDE_ID,
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
  perf: {
    instanceId: CODEX_ID,
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "xhigh" }],
  },
  integration: {
    instanceId: AG_ID,
    model: "gemini-4-hydrogen",
    options: [{ id: "thinkingLevel", value: "medium" }],
  },
  security: {
    instanceId: CLAUDE_ID,
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "max" }],
  },
  architect: { instanceId: CODEX_ID, model: "gpt-5.5" },
  coder: {
    instanceId: AG_ID,
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  },
  tester: {
    instanceId: CODEX_ID,
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "low" }],
  },
  docs: { instanceId: CLAUDE_ID, model: "claude-opus-5-5" },
  ux: {
    instanceId: AG_ID,
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "low" }],
  },
  release: {
    instanceId: CODEX_ID,
    model: "gpt-5.5",
    options: [{ id: "reasoningEffort", value: "medium" }],
  },
};

const BEST_ROLES: AgentRoleAssignments = {
  orchestrator: {
    instanceId: CLAUDE_ID,
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "max" }],
  },
  perf: {
    instanceId: AG_ID,
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "xhigh" }],
  },
  integration: {
    instanceId: CLAUDE_ID,
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "auto" }],
  },
  security: {
    instanceId: CODEX_ID,
    model: "gpt-5.5",
    options: [{ id: "reasoningEffort", value: "high" }],
  },
  architect: { instanceId: CODEX_ID, model: "gpt-5.4" },
  coder: {
    instanceId: AG_ID,
    model: "gemini-4-hydrogen",
    options: [{ id: "thought_level", value: "high" }],
  },
  tester: {
    instanceId: CLAUDE_ID,
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
  docs: { instanceId: AG_ID, model: "gemini-4-hydrogen" },
  ux: {
    instanceId: CODEX_ID,
    model: "custom-ultra-long-reasoning-model-preview-alpha-beta",
    options: [{ id: "reasoningEffort", value: "xhigh" }],
  },
  release: {
    instanceId: CLAUDE_ID,
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "auto" }],
  },
};

const AGENT_TEAMS: ReadonlyArray<AgentTeam> = [
  { id: "team1", label: "T.Gemini", assignments: GEMINI_ROLES },
  { id: "team2", label: "T.GCD", assignments: GCD_ROLES },
  { id: "team3", label: "T.Best", assignments: BEST_ROLES },
];

function assertHoverCardSingleLine(expectedTeamLabel: string) {
  const tip = document.querySelector('[data-slot="tooltip-popup"]');
  expect(tip).not.toBeNull();
  expect(tip!.getBoundingClientRect().width).toBeLessThanOrEqual(372);
  expect(tip?.textContent).toContain(expectedTeamLabel);
  expect(tip?.textContent).toContain("10 roles");
  const modelEffortEls = tip!.querySelectorAll<HTMLElement>(
    '[data-slot="team-roster-model-effort"]',
  );
  expect(modelEffortEls.length).toBe(10);
  for (const modelEffortEl of modelEffortEls) {
    expect(modelEffortEl.getBoundingClientRect().height).toBeLessThanOrEqual(22);
    const rowEl = modelEffortEl.closest("div.flex.items-center.justify-between");
    expect(rowEl).not.toBeNull();
    expect(rowEl!.getBoundingClientRect().height).toBeLessThanOrEqual(26);
  }
  return tip!;
}

describe("TeamRosterHoverCard", () => {
  it("renders compact reasoning-effort suffixes on single-line 10-role team hover cards in AgentModeSelect", async () => {
    await page.viewport(1440, 960);

    await using _screen = await render(
      <TooltipProvider delay={0}>
        <div className="flex min-h-80 items-end p-8">
          <AgentModeSelect
            size="sm"
            multipleModelSelections={null}
            selectedSlot={null}
            agentTeams={AGENT_TEAMS}
            agentRoles={TEN_ROLES}
            primaryRoleAssignments={GEMINI_ROLES}
            providerInstanceEntries={PROVIDER_ENTRIES}
            modelOptionsByInstance={MODEL_OPTIONS_BY_INSTANCE}
            onSelectTeam={() => {}}
          />
        </div>
      </TooltipProvider>,
      { router: false },
    );

    const mode = page.getByRole("combobox", { name: "Agent mode" });
    await expect.element(mode).toBeVisible();
    await userEvent.click(mode);
    await expect.element(page.getByRole("option", { name: "T.Gemini", exact: true })).toBeVisible();

    // T.Gemini: Antigravity thought_level overrides + unset roles
    const geminiOption = document.querySelector<HTMLElement>('[data-team-option="team1"]')!;
    await userEvent.hover(geminiOption);
    await vi.waitFor(() => {
      const tip = assertHoverCardSingleLine("T.Gemini");
      const modelEffortEls = Array.from(
        tip.querySelectorAll<HTMLElement>('[data-slot="team-roster-model-effort"]'),
      );
      expect(modelEffortEls[0]?.textContent).toBe("Gemini 4 Hydrogen \u00b7 Low");
      expect(modelEffortEls[0]?.getAttribute("aria-label")).toBe("Gemini 4 Hydrogen \u00b7 Low");
      expect(modelEffortEls[1]?.textContent).toBe("Gemini 4 Neon \u00b7 XHigh");
      expect(modelEffortEls[2]?.textContent).toBe("Gemini 4 Hydrogen");
      expect(modelEffortEls[2]?.getAttribute("aria-label")).toBe("Gemini 4 Hydrogen");
      expect(modelEffortEls[2]?.querySelector('[data-slot="team-roster-effort"]')).toBeNull();
    });

    // T.GCD: mixed Claude / Codex / Gemini effort, reasoningEffort, thinkingLevel + unset roles
    const gcdOption = document.querySelector<HTMLElement>('[data-team-option="team2"]')!;
    await userEvent.hover(gcdOption);
    await vi.waitFor(() => {
      const tip = assertHoverCardSingleLine("T.GCD");
      const modelEffortEls = Array.from(
        tip.querySelectorAll<HTMLElement>('[data-slot="team-roster-model-effort"]'),
      );
      expect(modelEffortEls[0]?.textContent).toBe("Claude Opus 5.5 \u00b7 High");
      expect(modelEffortEls[1]?.textContent).toBe("GPT-5.4 \u00b7 XHigh");
      expect(modelEffortEls[2]?.textContent).toBe("Gemini 4 Hydrogen \u00b7 Medium");
      expect(modelEffortEls[3]?.textContent).toBe("Claude Opus 5.5 \u00b7 Max");
      expect(modelEffortEls[4]?.textContent).toBe("GPT-5.5");
      expect(modelEffortEls[4]?.querySelector('[data-slot="team-roster-effort"]')).toBeNull();
    });

    // T.Best: Max, XHigh, Auto, High, unset roles, and truncated long custom model slug
    const bestOption = document.querySelector<HTMLElement>('[data-team-option="team3"]')!;
    await userEvent.hover(bestOption);
    await vi.waitFor(() => {
      const tip = assertHoverCardSingleLine("T.Best");
      const modelEffortEls = Array.from(
        tip.querySelectorAll<HTMLElement>('[data-slot="team-roster-model-effort"]'),
      );
      expect(modelEffortEls[0]?.textContent).toBe("Claude Opus 5.5 \u00b7 Max");
      expect(modelEffortEls[1]?.textContent).toBe("Gemini 4 Neon \u00b7 XHigh");
      expect(modelEffortEls[2]?.textContent).toBe("Claude Opus 5.5 \u00b7 Auto");
      expect(modelEffortEls[3]?.textContent).toBe("GPT-5.5 \u00b7 High");
      expect(modelEffortEls[4]?.textContent).toBe("GPT-5.4");
      expect(modelEffortEls[4]?.querySelector('[data-slot="team-roster-effort"]')).toBeNull();

      const longEl = modelEffortEls[8]!;
      expect(longEl.getAttribute("aria-label")).toBe(
        "Custom Ultra Long Reasoning Model Preview Alpha Beta Gamma Delta Epsilon \u00b7 XHigh",
      );
      const effortBadge = longEl.querySelector<HTMLElement>('[data-slot="team-roster-effort"]');
      expect(effortBadge).not.toBeNull();
      expect(effortBadge!.textContent).toBe(" \u00b7 XHigh");
      expect(effortBadge!.getBoundingClientRect().width).toBeGreaterThan(0);
      const modelNameEl = longEl.firstElementChild as HTMLElement;
      expect(modelNameEl.scrollWidth).toBeGreaterThan(modelNameEl.clientWidth);
      const effortTextNode = effortBadge!.firstChild;
      expect(effortTextNode?.nodeType).toBe(Node.TEXT_NODE);
      const middotRange = document.createRange();
      middotRange.setStart(effortTextNode!, 1);
      middotRange.setEnd(effortTextNode!, 2);
      expect(middotRange.getBoundingClientRect().left).toBeGreaterThan(
        modelNameEl.getBoundingClientRect().right,
      );
    });
  });

  it("renders the active team hover card on the closed trigger and inside TooltipPopup max-w-92", async () => {
    await page.viewport(1440, 960);

    const selectedSlot: AgentTeamSlot = "team3";
    await using screen = await render(
      <TooltipProvider delay={0}>
        <div className="flex min-h-80 items-end p-8">
          <AgentModeSelect
            size="sm"
            multipleModelSelections={null}
            selectedSlot={selectedSlot}
            agentTeams={AGENT_TEAMS}
            agentRoles={TEN_ROLES}
            primaryRoleAssignments={BEST_ROLES}
            providerInstanceEntries={PROVIDER_ENTRIES}
            modelOptionsByInstance={MODEL_OPTIONS_BY_INSTANCE}
            onSelectTeam={() => {}}
          />
        </div>
      </TooltipProvider>,
      { router: false },
    );

    const trigger = screen.getByRole("combobox", { name: "Agent mode" });
    await expect.element(trigger).toBeVisible();
    await userEvent.hover(trigger);
    await vi.waitFor(() => {
      const tip = assertHoverCardSingleLine("T.Best");
      const modelEffortEls = Array.from(
        tip.querySelectorAll<HTMLElement>('[data-slot="team-roster-model-effort"]'),
      );
      expect(modelEffortEls[0]?.textContent).toBe("Claude Opus 5.5 \u00b7 Max");
      expect(modelEffortEls[2]?.textContent).toBe("Claude Opus 5.5 \u00b7 Auto");
    });

    const entries = resolveTeamRosterTooltipEntries({
      roleAssignments: BEST_ROLES,
      agentRoles: TEN_ROLES,
      instanceEntries: PROVIDER_ENTRIES,
      modelOptionsByInstance: MODEL_OPTIONS_BY_INSTANCE,
    });
    await screen.rerender(
      <TooltipProvider delay={0}>
        <div className="flex min-h-80 items-end p-8">
          <Tooltip open>
            <TooltipTrigger render={<button type="button">Preview</button>} />
            <TooltipPopup side="right" align="start" className="max-w-92">
              <TeamRosterHoverCard teamLabel="T.Best" entries={entries} blockReason={null} />
            </TooltipPopup>
          </Tooltip>
        </div>
      </TooltipProvider>,
    );

    await vi.waitFor(() => {
      const tip = assertHoverCardSingleLine("T.Best");
      const modelEffortEls = Array.from(
        tip.querySelectorAll<HTMLElement>('[data-slot="team-roster-model-effort"]'),
      );
      expect(modelEffortEls[8]?.getAttribute("aria-label")).toBe(
        "Custom Ultra Long Reasoning Model Preview Alpha Beta Gamma Delta Epsilon \u00b7 XHigh",
      );
      expect(
        modelEffortEls[8]?.querySelector('[data-slot="team-roster-effort"]')?.textContent,
      ).toBe(" \u00b7 XHigh");
    });
  });
});
