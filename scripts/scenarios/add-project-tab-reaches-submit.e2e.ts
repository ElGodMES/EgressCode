import { expect } from "e2e";

import { test, WEB } from "./ec.ts";

test(
  "Tab moves from the add-project Git URL field to its submit button",
  WEB,
  async ({ ec, app, screen, browser }) => {
    await ec.project("demo");
    await ec.open();

    await screen.getByRole("button", "Add project").tap();
    await screen.getByText("Git URL").tap();
    await screen.getByRole("combobox").fill("https://github.com/ElGodMES/EgressCode.git");
    const submit = screen.getByRole("button", "Continue (Enter)");
    await expect(submit).toBeEnabled();

    await browser.keyboard.press("Tab");
    await app.screenshot("after-tab");
    await expect(submit).toBeFocused();
  },
);
