import { ThreadId } from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildUiSelectionReviewComment } from "./uiSelectionReviewComment";

describe("buildUiSelectionReviewComment", () => {
  it("snapshots checklist text with a stable virtual path", () => {
    const threadId = ThreadId.make("thread-1");
    const comment = buildUiSelectionReviewComment({
      id: "comment-1",
      surface: { kind: "checklist", threadId },
      selectedText: "owned task",
      sourceText: "Planner task\nowned task",
    });

    expect(comment.filePath).toBe("t3://thread/thread-1/checklist");
    expect(comment.sectionTitle).toBe("Checklist");
    expect(comment.rangeLabel).toBe("L2");
    expect(comment.diff).toBe("owned task");
    expect(comment.fenceLanguage).toBe("txt");
  });
});
