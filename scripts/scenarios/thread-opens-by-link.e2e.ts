import { expect } from "e2e";

import { test, WEB } from "./ec.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ ec, app, screen }) => {
    const project = await ec.project("demo");
    const thread = await ec.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await ec.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
