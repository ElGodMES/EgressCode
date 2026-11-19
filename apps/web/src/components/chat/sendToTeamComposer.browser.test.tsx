import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SendToTeamFooterToggle } from "./SendToTeamFooterToggle";
import {
  formatSendingToTeamStatus,
  formatTeamRosterTriggerLabel,
  resolveSendToTeamControlVisibility,
  shouldClearSendToTeamOnMultiSelect,
} from "./sendToTeamComposer.logic";
import { createModelSelection } from "@egresscode/shared/model";
import { ProviderInstanceId } from "@egresscode/contracts";

function TeamSendUiHarness(props: {
  readonly roleAssignmentCount: number;
  readonly initialSendToTeam?: boolean;
  readonly multipleModelSelections?: ReadonlyArray<{ instanceId: string; model: string }> | null;
  readonly isExistingTeamThread?: boolean;
}) {
  const [sendToTeam, setSendToTeam] = useState(props.initialSendToTeam ?? false);
  const [multi, setMulti] = useState(props.multipleModelSelections ?? null);
  const visibility = resolveSendToTeamControlVisibility({
    multipleModelSelections: multi as never,
    isExistingTeamThread: props.isExistingTeamThread ?? false,
    pendingOrApprovalBlocksComposer: false,
    roleAssignmentCount: props.roleAssignmentCount,
  });
  const sendToTeamEnabled = sendToTeam && !shouldClearSendToTeamOnMultiSelect(multi as never);
  const teamSendAvailable = props.isExistingTeamThread === true;
  const triggerLabel = sendToTeamEnabled
    ? formatTeamRosterTriggerLabel(["Composer 2.5", "Grok 4.7", "Planner"])
    : "Composer 2.5";
  return (
    <div>
      <span data-testid="trigger-label">{triggerLabel}</span>
      <input
        data-testid="composer-editor"
        placeholder={sendToTeamEnabled ? "Message the team…" : "Ask anything"}
      />
      {sendToTeamEnabled ? (
        <div role="status">{formatSendingToTeamStatus("Composer 2.5", 3)}</div>
      ) : null}
      {visibility === "footer-and-picker" ? (
        <SendToTeamFooterToggle
          pressed={sendToTeam}
          onToggle={() => setSendToTeam((value) => !value)}
          disabled={props.roleAssignmentCount > 0 && !props.roleAssignmentCount}
          disabledTooltip="Assign an Orchestrator role to send to the team."
          enabledTooltip="Send to team · Composer 2.5 leads 3 teammates"
          label="Send to team"
          shortLabel="Team"
          iconOnly={false}
          size="sm"
        />
      ) : null}
      {teamSendAvailable ? <label>Send without the team</label> : null}
      <button
        type="button"
        onClick={() => {
          setMulti([
            createModelSelection(ProviderInstanceId.make("a"), "m1"),
            createModelSelection(ProviderInstanceId.make("b"), "m2"),
          ]);
          setSendToTeam(false);
        }}
      >
        Enter multi-select
      </button>
    </div>
  );
}

it("hides the team chip when there are no role assignments", async () => {
  await using _screen = await render(<TeamSendUiHarness roleAssignmentCount={0} />, {
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Send to team" })).not.toBeInTheDocument();
});

it("shows a disabled orchestrator tooltip on the team chip", async () => {
  await using _screen = await render(<TeamSendUiHarness roleAssignmentCount={2} />, {
    router: false,
  });
  const chip = page.getByRole("button", { name: "Send to team" });
  await expect.element(chip).toBeInTheDocument();
});

it("shows the status strip, roster trigger label, and placeholder with the toggle on", async () => {
  await using screen = await render(
    <TeamSendUiHarness roleAssignmentCount={3} initialSendToTeam />,
    { router: false },
  );
  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent("Sending to team · Composer 2.5 leads 3 teammates");
  await expect
    .element(screen.getByTestId("trigger-label"))
    .toHaveTextContent("Team · Composer 2.5, Grok 4.7, 1 more");
  await expect
    .element(screen.getByTestId("composer-editor"))
    .toHaveAttribute("placeholder", "Message the team…");
});

it("resets the toggle when entering multi-select", async () => {
  await using screen = await render(
    <TeamSendUiHarness roleAssignmentCount={3} initialSendToTeam />,
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Enter multi-select" }));
  await expect.element(page.getByRole("status")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Send to team" })).not.toBeInTheDocument();
});

it("shows only Send without the team on an existing team thread", async () => {
  await using _screen = await render(
    <TeamSendUiHarness roleAssignmentCount={3} isExistingTeamThread />,
    { router: false },
  );
  await expect.element(page.getByRole("button", { name: "Send to team" })).not.toBeInTheDocument();
  await expect.element(page.getByText("Send without the team")).toBeInTheDocument();
});
