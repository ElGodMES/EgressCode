import { ThreadId, TurnItemId } from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  CODEX_MESSAGE_REFERENCE_MIN_BYTES,
  CODEX_TASK_STATUS_INLINE_CAP_BYTES,
  CODEX_TASK_STATUS_INLINE_SAFE_BYTES,
  canRetrieveFullTaskReportViaTaskStatus,
  formatCodexMessageReference,
  formatCodexTaskReportReference,
  isCodexAgentMessageCandidate,
  projectCodexAgentMessageText,
} from "./codexMessageReferences.ts";
import { formatDelegatedCompletionBanner } from "./delegatedCompletionBanner.ts";

const threadId = ThreadId.make("thread-receiver");
const senderThreadId = ThreadId.make("thread-sender");
const itemId = TurnItemId.make("item-123");
const longBody = `Detailed handoff report.\n${"x".repeat(CODEX_MESSAGE_REFERENCE_MIN_BYTES + 200)}`;
const agentMessage = {
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
  senderThreadId,
};

describe("codexMessageReferences", () => {
  it("projects long retrievable Codex agent messages while preserving sender note", () => {
    const result = projectCodexAgentMessageText({
      driver: "codex",
      message: agentMessage,
      text: longBody,
      threadId,
      itemId,
      persistedText: longBody,
      retrievable: true,
    });

    expect(result.projected).toBe(true);
    expect(result.text).toContain(
      `[Egress Code: the agent in EC thread ${JSON.stringify(senderThreadId)} sent this message, not the user.]`,
    );
    expect(result.text).toContain(`threadId: ${JSON.stringify(threadId)}`);
    expect(result.text).toContain(`itemId: ${JSON.stringify(itemId)}`);
    expect(result.text).toContain("maxCharsPerItem: 20000");
    expect(result.text).toContain("textOffset: nextTextOffset");
    expect(result.text).not.toContain("x".repeat(100));
  });

  it.each(["claudeAgent", "cursor", "antigravity", "acpRegistry", "opencode", undefined])(
    "preserves full inline text for non-Codex driver %s",
    (driver) => {
      const result = projectCodexAgentMessageText({
        driver,
        message: agentMessage,
        text: longBody,
        threadId,
        itemId,
        persistedText: longBody,
        retrievable: true,
      });

      expect(result.projected).toBe(false);
      expect(result.text).toContain(longBody);
    },
  );

  it("falls back verbatim when user text, composer context, commands, or unverified reads apply", () => {
    const human = projectCodexAgentMessageText({
      driver: "codex",
      message: { createdBy: "user", creationSource: "web" },
      text: longBody,
      threadId,
      itemId,
      persistedText: longBody,
      retrievable: true,
    });
    expect(human).toEqual({ text: longBody, projected: false });

    const withContext = projectCodexAgentMessageText({
      driver: "codex",
      message: agentMessage,
      text: longBody,
      threadId,
      itemId,
      persistedText: longBody,
      hasComposerContext: true,
      retrievable: true,
    });
    expect(withContext.projected).toBe(false);
    expect(withContext.text).toContain(longBody);

    const commandText = `/plan ${longBody}`;
    const command = projectCodexAgentMessageText({
      driver: "codex",
      message: agentMessage,
      text: commandText,
      threadId,
      itemId,
      persistedText: commandText,
      retrievable: true,
    });
    expect(command).toEqual({ text: commandText, projected: false });

    const mismatch = projectCodexAgentMessageText({
      driver: "codex",
      message: agentMessage,
      text: longBody,
      threadId,
      itemId,
      persistedText: `${longBody} (different)`,
      retrievable: true,
    });
    expect(mismatch.projected).toBe(false);
    expect(mismatch.text).toContain(longBody);

    const unretrievable = projectCodexAgentMessageText({
      driver: "codex",
      message: agentMessage,
      text: longBody,
      threadId,
      itemId,
      persistedText: longBody,
      retrievable: false,
    });
    expect(unretrievable.projected).toBe(false);
    expect(unretrievable.text).toContain(longBody);
  });

  it("keeps short agent messages inline when a reference would not save context", () => {
    const shortBody = "PASS: no changes needed.";
    const result = projectCodexAgentMessageText({
      driver: "codex",
      message: agentMessage,
      text: shortBody,
      threadId,
      itemId,
      persistedText: shortBody,
      retrievable: true,
    });
    expect(result.projected).toBe(false);
    expect(result.text).toContain(shortBody);

    const tinyThreshold = projectCodexAgentMessageText({
      driver: "codex",
      message: agentMessage,
      text: "ok",
      threadId,
      itemId,
      persistedText: "ok",
      retrievable: true,
      minBytes: 1,
    });
    expect(tinyThreshold.projected).toBe(false);
    expect(formatCodexMessageReference({ threadId, itemId, bodyBytes: 2 }).length).toBeGreaterThan(
      2,
    );
  });

  it("projects retrievable Codex completion reports while preserving metadata and review verdict", () => {
    const summary = `PASS: verified all invariants.\n${"d".repeat(CODEX_MESSAGE_REFERENCE_MIN_BYTES + 100)}`;
    const codexBanner = formatDelegatedCompletionBanner(
      [
        {
          title: "Review changes",
          taskId: "task-review",
          role: "reviewer",
          checklistItemId: "chk-1",
          status: "completed",
          receipt: "passed",
          evidence: { receiptStatus: "passed" },
          threadLink: "[Review changes](ec-thread://local/thread-review)",
          summary,
          taskStatusRetrievable: true,
          taskStatusResult: { summary },
        },
      ],
      { driver: "codex" },
    );

    expect(codexBanner).toContain("taskId: task-review;");
    expect(codexBanner).toContain("role: reviewer;");
    expect(codexBanner).toContain("checklistItemId: chk-1;");
    expect(codexBanner).toContain("Verification:");
    expect(codexBanner).toContain("Next action:");
    expect(codexBanner).toContain("PASS: verified all invariants.");
    expect(codexBanner).toContain(
      formatCodexTaskReportReference({
        taskId: "task-review",
        summaryBytes: new TextEncoder().encode(summary).length,
      }),
    );
    expect(codexBanner).not.toContain("d".repeat(100));

    const unprovenBanner = formatDelegatedCompletionBanner(
      [
        {
          title: "Review changes",
          taskId: "task-review",
          role: "reviewer",
          checklistItemId: "chk-1",
          status: "completed",
          receipt: "passed",
          evidence: { receiptStatus: "passed" },
          threadLink: "[Review changes](ec-thread://local/thread-review)",
          summary,
        },
      ],
      { driver: "codex" },
    );
    expect(unprovenBanner).toContain(summary);
    expect(unprovenBanner).not.toContain("includeFullTranscript: true");

    const claudeBanner = formatDelegatedCompletionBanner(
      [
        {
          title: "Review changes",
          taskId: "task-review",
          role: "reviewer",
          checklistItemId: "chk-1",
          status: "completed",
          receipt: "passed",
          evidence: { receiptStatus: "passed" },
          threadLink: "[Review changes](ec-thread://local/thread-review)",
          summary,
          taskStatusRetrievable: true,
        },
      ],
      { driver: "claudeAgent" },
    );
    expect(claudeBanner).toContain(summary);
    expect(claudeBanner).not.toContain("includeFullTranscript: true");
  });

  it("falls back for oversized or escaped Codex completion reports that exceed task_status inline cap", () => {
    const oversized = `FAIL: overflow\n${"z".repeat(CODEX_TASK_STATUS_INLINE_SAFE_BYTES + 500)}`;
    expect(
      canRetrieveFullTaskReportViaTaskStatus({
        driver: "codex",
        taskId: "task-big",
        summary: oversized,
      }),
    ).toBe(false);

    // 9,000 raw bytes become 18,002 bytes once JSON-escaped, exceeding the 16,384 cap.
    const escapedBackslashes = "\\".repeat(9_000);
    expect(new TextEncoder().encode(escapedBackslashes).length).toBe(9_000);
    expect(
      canRetrieveFullTaskReportViaTaskStatus({
        driver: "codex",
        taskId: "task-escaped",
        summary: escapedBackslashes,
      }),
    ).toBe(false);
    expect(
      canRetrieveFullTaskReportViaTaskStatus({
        driver: "codex",
        taskId: "task-escaped",
        summary: escapedBackslashes,
        safeBytes: CODEX_TASK_STATUS_INLINE_CAP_BYTES,
        taskStatusResult: { summary: escapedBackslashes },
      }),
    ).toBe(false);

    const escapedBanner = formatDelegatedCompletionBanner(
      [
        {
          title: "Escaped output",
          taskId: "task-escaped",
          role: "coder",
          status: "completed",
          threadLink: "[Escaped output](ec-thread://local/thread-escaped)",
          summary: escapedBackslashes,
          taskStatusRetrievable: true,
        },
      ],
      { driver: "codex" },
    );
    expect(escapedBanner).not.toContain("includeFullTranscript: true");
    expect(escapedBanner).toContain("[truncated; call task_status for the full result]");

    // Receipt metadata or modified returned summary must also fall back.
    const mediumSummary = "m".repeat(11_000);
    expect(
      canRetrieveFullTaskReportViaTaskStatus({
        driver: "codex",
        taskId: "task-meta",
        summary: mediumSummary,
        receipt: { files: Array.from({ length: 120 }, (_, i) => `apps/server/src/file-${i}.ts`) },
      }),
    ).toBe(false);
    // Without a real serialized task_status result, never estimate eligibility.
    expect(
      canRetrieveFullTaskReportViaTaskStatus({
        driver: "codex",
        taskId: "task-unknown",
        summary: "x".repeat(CODEX_MESSAGE_REFERENCE_MIN_BYTES + 100),
      }),
    ).toBe(false);
    expect(
      canRetrieveFullTaskReportViaTaskStatus({
        driver: "codex",
        taskId: "task-mismatch",
        summary: mediumSummary,
        taskStatusResult: { summary: `${mediumSummary}\n[Receipt omitted]` },
      }),
    ).toBe(false);
    // 12,000 ASCII summary + 5,000 model ID exceeds the 16,384 byte cap.
    const asciiSummary = "a".repeat(12_000);
    expect(
      canRetrieveFullTaskReportViaTaskStatus({
        driver: "codex",
        taskId: "task-model-overflow",
        summary: asciiSummary,
        taskStatusResult: { summary: asciiSummary, model: "m".repeat(5_000) } as {
          readonly summary?: string | null;
        },
      }),
    ).toBe(false);
    expect(
      canRetrieveFullTaskReportViaTaskStatus({
        driver: "codex",
        taskId: "task-exact",
        summary: mediumSummary,
        taskStatusResult: { summary: mediumSummary },
      }),
    ).toBe(true);

    const banner = formatDelegatedCompletionBanner(
      [
        {
          title: "Huge output",
          taskId: "task-big",
          role: "coder",
          status: "failed",
          receipt: "failed",
          threadLink: "[Huge output](ec-thread://local/thread-big)",
          summary: oversized,
          taskStatusRetrievable: true,
        },
      ],
      { driver: "codex" },
    );
    expect(banner).not.toContain("includeFullTranscript: true");
    expect(banner).toContain("[truncated; call task_status for the full result]");
  });

  it("identifies short or ineligible Codex steers before projection lookup", () => {
    expect(
      isCodexAgentMessageCandidate({
        driver: "codex",
        message: agentMessage,
        text: "What did the app report?",
      }),
    ).toBe(false);
    expect(
      isCodexAgentMessageCandidate({
        driver: "codex",
        message: agentMessage,
        text: longBody,
      }),
    ).toBe(true);
    expect(
      isCodexAgentMessageCandidate({
        driver: "codex",
        message: agentMessage,
        text: longBody,
        hasComposerContext: true,
      }),
    ).toBe(false);
    expect(
      isCodexAgentMessageCandidate({
        driver: "claudeAgent",
        message: agentMessage,
        text: longBody,
      }),
    ).toBe(false);
  });
});
