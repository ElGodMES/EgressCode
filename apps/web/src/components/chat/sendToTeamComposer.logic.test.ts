import { createModelSelection } from "@egresscode/shared/model";
import { ProviderDriverKind, ProviderInstanceId } from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  formatSendingToTeamStatus,
  formatSendToTeamChipTooltip,
  formatTeamRosterTriggerLabel,
  resolveSendToTeamBlockReason,
  resolveSendToTeamControlVisibility,
  sendToTeamDisabledTooltip,
  shouldClearSendToTeamOnEligibilityLoss,
  shouldClearSendToTeamOnMultiSelect,
  shouldShowSendWithoutTeam,
  shouldShowTeamRosterTrigger,
} from "./sendToTeamComposer.logic";

describe("shouldShowSendWithoutTeam", () => {
  it("shows on a team thread recognized from history, not only a live selection", () => {
    expect(
      shouldShowSendWithoutTeam({
        routeKind: "server",
        multipleModelCount: 0,
        hasOrchestrator: true,
        isExistingTeamThread: true,
      }),
    ).toBe(true);
    expect(
      shouldShowSendWithoutTeam({
        routeKind: "server",
        multipleModelCount: 0,
        hasOrchestrator: true,
        isExistingTeamThread: false,
      }),
    ).toBe(false);
    expect(
      shouldShowSendWithoutTeam({
        routeKind: "draft",
        multipleModelCount: 2,
        hasOrchestrator: true,
        isExistingTeamThread: false,
      }),
    ).toBe(true);
  });
});

describe("resolveSendToTeamControlVisibility", () => {
  it("hides on multi-select, existing team threads, and pending input", () => {
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: [
          { instanceId: ProviderInstanceId.make("a"), model: "m1" },
          { instanceId: ProviderInstanceId.make("b"), model: "m2" },
        ],
        isExistingTeamThread: false,
        pendingOrApprovalBlocksComposer: false,
        roleAssignmentCount: 3,
      }),
    ).toBe("hidden");
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: null,
        isExistingTeamThread: true,
        pendingOrApprovalBlocksComposer: false,
        roleAssignmentCount: 3,
      }),
    ).toBe("hidden");
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: null,
        isExistingTeamThread: false,
        pendingOrApprovalBlocksComposer: true,
        roleAssignmentCount: 3,
      }),
    ).toBe("hidden");
  });

  it("shows picker only when there are no role assignments", () => {
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: null,
        isExistingTeamThread: false,
        pendingOrApprovalBlocksComposer: false,
        roleAssignmentCount: 0,
      }),
    ).toBe("picker-only");
  });

  it("shows footer and picker when alone with roles", () => {
    expect(
      resolveSendToTeamControlVisibility({
        multipleModelSelections: null,
        isExistingTeamThread: false,
        pendingOrApprovalBlocksComposer: false,
        roleAssignmentCount: 2,
      }),
    ).toBe("footer-and-picker");
  });
});

describe("resolveSendToTeamBlockReason", () => {
  const readyEntry = {
    instanceId: ProviderInstanceId.make("orch"),
    enabled: true,
    installed: true,
    isAvailable: true,
    isDefault: true,
    status: "ready" as const,
    models: [{ slug: "m", name: "M", isCustom: false, capabilities: {} }],
    driverKind: ProviderDriverKind.make("cursor"),
    displayName: "Cursor",
    snapshot: null as never,
  };

  it("reports missing orchestrator", () => {
    expect(
      resolveSendToTeamBlockReason({
        roleAssignments: {
          coder: createModelSelection(ProviderInstanceId.make("c"), "c1"),
        },
        providerInstanceEntries: [readyEntry],
      }),
    ).toBe("no-orchestrator");
  });
});

describe("sendToTeam labels and reset rules", () => {
  it("formats roster trigger labels", () => {
    expect(formatTeamRosterTriggerLabel(["A", "B"])).toBe("Team · A, B");
    expect(formatTeamRosterTriggerLabel(["A", "B", "C", "D"])).toBe("Team · A, B, 2 more");
  });

  it("formats status and chip tooltips", () => {
    expect(formatSendingToTeamStatus("Composer 2.5", 3)).toBe(
      "Sending to team · Composer 2.5 leads 3 teammates",
    );
    expect(formatSendToTeamChipTooltip("Composer 2.5", 3)).toMatch(/leads 3 teammates/);
  });

  it("maps disabled tooltips", () => {
    expect(sendToTeamDisabledTooltip(null, true)).toBe("Assign roles in Settings → Agent team");
    expect(sendToTeamDisabledTooltip("no-orchestrator", false)).toBe(
      "Assign an Orchestrator role to send to the team.",
    );
  });

  it("clears send intent when entering multi-select or losing eligibility", () => {
    expect(
      shouldClearSendToTeamOnMultiSelect([
        createModelSelection(ProviderInstanceId.make("a"), "m1"),
        createModelSelection(ProviderInstanceId.make("b"), "m2"),
      ]),
    ).toBe(true);
    expect(
      shouldClearSendToTeamOnEligibilityLoss({
        sendToTeam: true,
        visibility: "hidden",
        blockReason: null,
        noRoles: false,
      }),
    ).toBe(true);
    expect(
      shouldClearSendToTeamOnEligibilityLoss({
        sendToTeam: true,
        visibility: "footer-and-picker",
        blockReason: "orchestrator-unavailable",
        noRoles: false,
      }),
    ).toBe(false);
    expect(
      shouldShowTeamRosterTrigger({
        sendToTeam: false,
        isExistingTeamThread: true,
        sendWithoutTeam: false,
        rosterCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldShowTeamRosterTrigger({
        sendToTeam: false,
        isExistingTeamThread: true,
        sendWithoutTeam: true,
        rosterCount: 2,
      }),
    ).toBe(false);
  });
});
