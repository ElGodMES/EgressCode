import { expect } from "e2e";

import { test, WEB } from "./ec.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ ec, app, browser }) => {
  await ec.project("demo");
  await ec.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
