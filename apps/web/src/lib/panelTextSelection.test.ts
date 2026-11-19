import { describe, expect, it } from "vite-plus/test";

import { selectionLineRangeInText } from "./panelTextSelection";

describe("selectionLineRangeInText", () => {
  it("maps a multi-line selection to 1-based line numbers", () => {
    const full = ["alpha", "bravo", "charlie", "delta"].join("\n");
    expect(selectionLineRangeInText(full, "bravo\ncharlie")).toEqual({
      startLine: 2,
      endLine: 3,
    });
  });

  it("returns null when the selection is absent from the source", () => {
    expect(selectionLineRangeInText("one\ntwo", "missing")).toBeNull();
  });
});
