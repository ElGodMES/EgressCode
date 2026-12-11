import { expect } from "e2e";

import { test, WEB } from "./ec.ts";

test("Device controls only appear after opting in", WEB, async ({ ec, app, screen }) => {
  const project = await ec.project("demo");
  const thread = await ec.thread({ project, title: "Device workspace", messages: ["Start"] });
  const openLauncher = async () => {
    await ec.open(thread);
    const browserAction = screen.getByRole("button", "Browser B");
    if (!(await browserAction.isVisible())) {
      await screen.getByRole("button", "Toggle right panel").tap();
    }
    await expect(browserAction).toBeVisible();
  };

  await openLauncher();
  await app.screenshot("device-off");
  await expect(screen.getByRole("button", "Device M")).not.toBeVisible();

  await ec.open("/settings/providers");
  await screen.getByText("Device testing", { exact: true }).tap();
  const hub = screen.getByRole("switch", "Device hub");
  await hub.tap();
  await expect(hub).toHaveAttribute("aria-checked", "true");

  await openLauncher();
  await expect(screen.getByRole("button", "Device M")).toBeVisible();
  await app.screenshot("device-enabled");
});
