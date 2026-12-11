import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SurfaceRelativePath, SurfaceView } from "./surfaceView.ts";

const decodePath = Schema.decodeUnknownSync(SurfaceRelativePath);
const decodeView = Schema.decodeUnknownSync(SurfaceView);

describe("surface wire metadata", () => {
  it("normalizes workspace paths without accepting absolute or escaping paths", () => {
    expect(decodePath("packages\\contracts/index.ts")).toBe("packages/contracts/index.ts");
    for (const path of [
      "C:\\private",
      "C:/private",
      "C:private",
      "\\\\host\\share",
      "/private",
      "\\private",
      "some\\..\\private",
      "some/../private",
      "some/\u0000private",
      "some/\u0085private",
      "a".repeat(4097),
    ]) {
      expect(() => decodePath(path)).toThrow();
    }
  });

  it("discards nested fields that are not part of the foreground surface", () => {
    expect(
      decodeView({
        state: "open",
        active: { kind: "side-chat", threadId: "child", contents: "private" },
      }),
    ).toEqual({ state: "open", active: { kind: "side-chat" } });
    expect(
      decodeView({
        state: "open",
        active: {
          kind: "diff",
          selection: { kind: "task-pin", checklistItemId: " task ", command: "private", files: [] },
        },
      }),
    ).toEqual({
      state: "open",
      active: { kind: "diff", selection: { kind: "task-pin", checklistItemId: "task" } },
    });
    expect(decodeView({ state: "closed", active: { kind: "terminal" } })).toEqual({
      state: "closed",
    });
  });

  it("rejects reversed line ranges and counts identifier limits in code units", () => {
    expect(() =>
      decodeView({
        state: "open",
        active: { kind: "file", path: "src/main.ts", lines: { start: 3, end: 2 } },
      }),
    ).toThrow();
    expect(() =>
      decodeView({
        state: "open",
        active: { kind: "diff", selection: { kind: "commit", sha: "😀".repeat(129) } },
      }),
    ).toThrow();
  });
});
