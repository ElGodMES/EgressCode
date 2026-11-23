import { expect } from "e2e";

import { test, WEB } from "./ec.ts";

test(
  "An expanded command shows the JSON line it printed, keys and all",
  WEB,
  async ({ ec, app, screen }) => {
    const project = await ec.project("demo");
    const thread = await ec.thread({
      project,
      title: "JSON output",
      messages: ["Print the JSON"],
      model: "command-output",
    });
    await ec.open(thread);

    await expect(screen.getByText("The command printed one JSON line.")).toBeVisible();
    await screen.getByRole("button", "Worked for", { exact: false }).tap();
    await screen.getByRole("button", "node -e", { exact: false }).first().tap();
    await app.screenshot("expanded");
    await expect(screen.getByText('"requestId":"keep-me"', { exact: false })).toBeVisible();
  },
);
