import "~/index.css";
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2FileReservation,
} from "@egresscode/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../../test/render";
import { MissionControlReservationsBar } from "./MissionControlReservationsBar";

function textLineCount(element: Element): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getClientRects().length;
}

it("bounds long file lists without hiding paths or actions in a 272px sidebar", async () => {
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("team");
  const owner = "VeryLongReservationOwnerNameWithoutAnySpacesOrOtherBreakPoints";
  const directory =
    "apps/web/src/components/missionControl/veryLongUnbrokenDirectoryNameUsedForWrapping";
  const firstFile = `${directory}/first-reserved-file.ts`;
  const lastFile = `${directory}/last-reserved-file.ts`;
  const shortFile = "README.md";
  const files = [
    firstFile,
    ...Array.from({ length: 10 }, (_, index) => `${directory}/reserved-file-${index}.ts`),
    lastFile,
  ];
  const reservation = {
    id: "long-reservation",
    teamThreadId: threadId,
    ownerThreadId: ThreadId.make("owner"),
    ownerLabel: owner,
    root: "C:/repo",
    files,
    mode: "warn",
    createdAt: "2026-11-24T03:00:00.000Z",
    expiresAt: null,
    releasedAt: null,
  } satisfies OrchestrationV2FileReservation;
  const openedFiles: string[] = [];
  const container = document.createElement("div");
  container.style.width = "272px";

  await using screen = await render(
    <MissionControlReservationsBar
      environmentId={environmentId}
      threadId={threadId}
      reservations={[
        reservation,
        {
          ...reservation,
          id: "short-reservation",
          ownerThreadId: threadId,
          ownerLabel: "Reviewer",
          files: [shortFile],
        },
      ]}
      onOpenFile={(filePath) => openedFiles.push(filePath)}
    />,
    { container },
  );

  const disclosure = screen.getByRole("button", { name: "Files (12)", exact: true });
  const lastFileButton = screen.getByRole("button", { name: lastFile, exact: true });
  const shortFileButton = screen.getByRole("button", { name: shortFile, exact: true });
  const releaseButton = screen.getByRole("button", { name: `Release reservation ${owner}` });
  await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect.element(shortFileButton).toBeVisible();
  await expect.element(lastFileButton).not.toBeInTheDocument();
  await expect.element(releaseButton).toBeVisible();
  expect(container.clientWidth).toBe(272);
  expect(container.scrollWidth).toBe(container.clientWidth);
  expect(textLineCount(screen.getByText(owner, { exact: true }).element())).toBeGreaterThan(1);

  await disclosure.click();
  await expect.element(disclosure).toHaveAttribute("aria-expanded", "true");
  const firstPath = screen.getByText(firstFile, { exact: true }).element();
  const fileList = firstPath.closest("ul");
  if (!fileList) throw new Error("Expected the path to be inside the scrollable file list");

  expect(textLineCount(firstPath)).toBeGreaterThan(1);
  expect(container.scrollWidth).toBe(container.clientWidth);
  expect(fileList.scrollWidth).toBe(fileList.clientWidth);
  expect(fileList.clientHeight).toBeLessThanOrEqual(192);
  expect(fileList.scrollHeight).toBeGreaterThan(fileList.clientHeight);
  expect(fileList.scrollTop).toBe(0);

  await lastFileButton.click();
  expect(fileList.scrollTop).toBeGreaterThan(0);
  expect(openedFiles).toEqual([lastFile]);
  await expect.element(releaseButton).toBeVisible();

  await disclosure.click();
  await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect.element(lastFileButton).not.toBeInTheDocument();
  await shortFileButton.click();
  expect(openedFiles).toEqual([lastFile, shortFile]);
});
