import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FileExplorerPane, FileExplorerRootSection } from "./FileExplorerPane";

const STORAGE_KEY = "test:file-explorer-default";

describe("FileExplorerPane", () => {
  it.each([
    { view: "Changes", defaultWidth: 256, defaultWidthFraction: 0.4, minWidth: 160, expected: 168 },
    { view: "PR Code", defaultWidth: 320, defaultWidthFraction: 0.4, minWidth: 192, expected: 192 },
    {
      view: "Files",
      defaultWidth: 256,
      minWidth: 160,
      expected: 164,
    },
  ])(
    "preserves the $view initial width in a 420px row",
    async ({ expected, view: _, ...sizing }) => {
      const previous = localStorage.getItem(STORAGE_KEY);
      localStorage.removeItem(STORAGE_KEY);
      try {
        // This layout has no navigation or links.
        await using screen = await render(
          <div style={{ display: "flex", width: 420 }}>
            <FileExplorerPane resizable storageKey={STORAGE_KEY} {...sizing}>
              File tree
            </FileExplorerPane>
          </div>,
          { router: false },
        );
        await expect
          .element(screen.getByRole("separator"))
          .toHaveAttribute("aria-valuenow", String(expected));
        expect(screen.container.querySelector("aside")!.getBoundingClientRect().width).toBe(
          expected,
        );
      } finally {
        if (previous === null) localStorage.removeItem(STORAGE_KEY);
        else localStorage.setItem(STORAGE_KEY, previous);
      }
    },
  );

  it("renders each workspace root as its own collapsible section", async () => {
    await using screen = await render(
      <div style={{ display: "flex", height: 400 }}>
        <FileExplorerPane resizable={false} storageKey={STORAGE_KEY}>
          <div style={{ display: "flex", flex: 1, flexDirection: "column", minHeight: 0 }}>
            <FileExplorerRootSection label="app" path="/repo/app">
              <div>app tree</div>
            </FileExplorerRootSection>
            <FileExplorerRootSection label="shared" path="/repo/shared">
              <div>shared tree</div>
            </FileExplorerRootSection>
          </div>
        </FileExplorerPane>
      </div>,
      { router: false },
    );

    await expect.element(screen.getByRole("region", { name: "app" })).toBeVisible();
    await expect.element(screen.getByRole("region", { name: "shared" })).toBeVisible();
    expect(screen.container.querySelectorAll("section").length).toBe(2);

    const appToggle = screen.getByRole("button", { name: "app" });
    const sharedToggle = screen.getByRole("button", { name: "shared" });
    await expect.element(appToggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(sharedToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("app tree");
    expect(screen.container.textContent).not.toContain("shared tree");

    await userEvent.click(sharedToggle);
    await expect.element(sharedToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(appToggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("shared tree")).toBeVisible();
    expect(screen.container.textContent).not.toContain("app tree");

    await userEvent.click(sharedToggle);
    await expect.element(sharedToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("shared tree");
  });
});
