// @effect-diagnostics globalDate:off -- The filename API takes a fixed local Date in this test.
import { OrchestrationV2ConversationExport } from "@egresscode/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildConversationExportFilename,
  formatConversationExportJson,
  formatConversationExportMarkdown,
  resolveExportDynamicToolLabel,
} from "./conversationExport.ts";

const requestedAt = "2026-11-21T18:01:10.123Z";
const startedAt = "2026-11-21T18:01:11.000Z";
const completedAt = "2026-11-21T18:01:25.200Z";
const decodeExport = Schema.decodeUnknownSync(OrchestrationV2ConversationExport);
const decodeExportJson = Schema.decodeSync(OrchestrationV2ConversationExport);

function thread(threadId = "root", turns: ReadonlyArray<unknown> = []) {
  return {
    threadId,
    title: "Conversation",
    projectId: "project-1",
    projectTitle: "Windows | Linux\nFixtures",
    workspaceRoot: "/repo",
    worktreePath: "/worktree",
    branch: null,
    providerInstanceId: "claude",
    modelSelection: {
      instanceId: "claude",
      model: "sonnet",
      options: [{ id: "effort", value: "high" }],
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { rootThreadId: "root", parentThreadId: null, relationshipToParent: null },
    createdAt: requestedAt,
    updatedAt: completedAt,
    turns,
  };
}

function exported(node = thread(), teamWorkspace: unknown = null) {
  return decodeExport({
    schemaVersion: 1,
    exportedAt: "2026-11-21T18:02:00.000Z",
    environmentId: "environment-1",
    thread: node,
    teamWorkspace,
  });
}

function item(ordinal: number, fields: object) {
  return {
    id: `item-${ordinal}`,
    threadId: "root",
    runId: "run-1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt,
    completedAt,
    updatedAt: completedAt,
    ...fields,
  };
}

function subagent(
  ordinal: number,
  childExport: object,
  prompt = "Delegated task with ``` tick marks",
) {
  const subagentId = `agent-${ordinal}`;
  return item(ordinal, {
    type: "subagent",
    subagentId,
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: null,
    prompt,
    result: "**Finished delegated work.**",
    subagent: {
      id: subagentId,
      threadId: "root",
      runId: "run-1",
      parentNodeId: "parent-node",
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt,
      title: "Coder <Review> & follow-up",
      model: "configured-coder-model",
      executedModel: "actual-coder-model",
      status: "completed",
      result: "**Finished delegated work.**",
      startedAt,
      completedAt,
      updatedAt: completedAt,
    },
    childExport,
  });
}

describe("conversation export Markdown", () => {
  it("renders metadata, actor badges, attachments, and per-turn model and token details in order", () => {
    const markdown = formatConversationExportMarkdown(
      exported(
        thread("root", [
          {
            runId: "run-1",
            status: "completed",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId: "claude",
            providerDisplayName: "Claude Code",
            requestedModel: "sonnet",
            executedModel: "sonnet-4-6",
            options: [{ id: "reasoningEffort", value: "high" }],
            requestedAt,
            startedAt,
            completedAt,
            durationMs: 14_200,
            tokenUsage: {
              usedTokens: 40_000,
              maxTokens: null,
              inputTokens: 40_000,
              updatedAt: completedAt,
            },
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              hasSubagents: false,
              inputTokens: 12_450,
              cachedInputTokens: 8_000,
              outputTokens: 1_820,
              reasoningTokens: 640,
            },
            items: [
              item(0, {
                type: "user_message",
                messageId: "message-1",
                inputIntent: "turn_start",
                createdBy: "user",
                creationSource: "web",
                text: "Please continue.\n\nHere is the context.",
                attachments: [
                  {
                    id: "image-1",
                    type: "image",
                    name: "screen.png",
                    mimeType: "image/png",
                    sizeBytes: 145_408,
                  },
                ],
              }),
              item(1, {
                type: "assistant_message",
                messageId: "message-2",
                text: "**Uncollapsed answer**\n\n- First step\n- Second step",
                streaming: false,
              }),
            ],
          },
          { senderThreadId: "parent", agentRole: "Reviewer", requestedAt: completedAt, items: [] },
          { scheduledTaskId: "task-1", items: [] },
          { idleCompaction: "onReturn", items: [] },
        ]),
      ),
    );
    expect(markdown).toContain("# Conversation\n\n| Field | Value |");
    expect(markdown).toContain("| **Exported At** | `2026-11-21T18:02:00.000Z` |");
    expect(markdown).toContain(
      "| **Created / Updated** | `2026-11-21T18:01:10.123Z` / `2026-11-21T18:01:25.200Z` |",
    );
    expect(markdown).toContain("| **Project** | `Windows \\| Linux`<br>`Fixtures` (`/worktree`) |");
    expect(markdown).toContain("| **Default Model** | `claude` / `sonnet` (effort: `high`) |");
    expect(markdown).toContain("4 turns · 0 subagents · 12,450 in / 1,820 out tokens");
    expect(markdown).toContain("## Turn 1 · User · `2026-11-21T18:01:10.123Z`");
    expect(markdown).toContain(
      "Please continue.\n\nHere is the context.\n\n**Attachments:**\n- `screen.png` (`image/png`, 142 KB)",
    );
    expect(markdown).toContain("### Assistant · `Claude Code` / `sonnet-4-6` (effort: `high`)");
    expect(markdown).toContain(
      "**Run:** `run-1` · **Status:** `completed` · **Started:** `2026-11-21T18:01:11.000Z` · **Duration:** `14.2s` · **Requested:** `sonnet`",
    );
    expect(markdown).toContain(
      "**Tokens:** `12,450` in (`8,000` cached) / `1,820` out (`640` reasoning) · **Total:** `14,270` · **Used:** `40,000`",
    );
    expect(markdown).toContain("\n\n**Uncollapsed answer**\n\n- First step\n- Second step\n\n---");
    expect(markdown).toContain(
      "## Turn 2 · Delegated Prompt (Reviewer) · `2026-11-21T18:01:25.200Z`",
    );
    expect(markdown).toContain("## Turn 3 · Scheduled Task");
    expect(markdown).toContain("## Turn 4 · Continuation");
  });

  it("uses the provider total when there are only snapshot counts", () => {
    const markdown = formatConversationExportMarkdown(
      exported(
        thread("root", [
          {
            runId: "run-2",
            tokenUsage: {
              usedTokens: 70,
              maxTokens: 100,
              inputTokens: 45,
              outputTokens: 5,
              updatedAt: completedAt,
            },
            items: [],
          },
        ]),
      ),
    );
    expect(markdown).toContain(
      "**Tokens:** `45` in / `5` out · **Total:** `70` · **Used:** `70` / `100`",
    );
  });

  it("labels standalone imported replies and assistant work without repeating the actor", () => {
    const markdown = formatConversationExportMarkdown(
      exported(
        thread("root", [
          {
            runId: null,
            items: [
              item(0, {
                runId: null,
                type: "user_message",
                messageId: "user",
                inputIntent: "turn_start",
                createdBy: "user",
                creationSource: "server",
                text: "Imported prompt",
                attachments: [],
              }),
            ],
          },
          {
            runId: null,
            items: [
              item(1, {
                runId: null,
                type: "assistant_message",
                messageId: "reply",
                text: "Imported reply",
                streaming: false,
              }),
            ],
          },
          {
            runId: null,
            items: [
              item(2, {
                runId: null,
                type: "reasoning",
                text: "Imported reasoning",
                streaming: false,
              }),
            ],
          },
          {
            runId: null,
            items: [item(3, { runId: null, type: "system_notice", message: "Imported notice" })],
          },
        ]),
      ),
    );
    expect(markdown).toContain(`## Turn 1 · User · \`${startedAt}\`\n\nImported prompt`);
    expect(markdown).toContain(`## Turn 2 · Assistant · \`${startedAt}\`\n\nImported reply`);
    expect(markdown).toContain(`## Turn 3 · Assistant · \`${startedAt}\``);
    expect(markdown).toContain(`## Turn 4 · System · \`${startedAt}\``);
  });

  it("keeps full reasoning and tool output inside fences longer than any backticks in the content", () => {
    const thought = "full thought ".repeat(1_100) + "\n```\nend of thought";
    const output = "first line\n```text\n````\nlast line";
    const markdown = formatConversationExportMarkdown(
      exported(
        thread("root", [
          {
            durationMs: 499,
            items: [
              item(0, { type: "reasoning", text: thought, streaming: false }),
              item(1, {
                type: "command_execution",
                input: "echo <hello> &\nexit 7",
                output,
                exitCode: 7,
              }),
              item(2, {
                type: "dynamic_tool",
                title: "mcp__eccode__ec_thread_read",
                toolName: "Tool",
                input: { path: "file.ts" },
                output,
              }),
              item(3, {
                type: "file_change",
                fileName: "example<&>.ts",
                additions: 1,
                deletions: 1,
                diffStr: "-before\n+after ```",
              }),
              item(4, {
                type: "file_change",
                fileName: "other.ts",
                oldStr: "one\ntwo",
                newStr: "three",
              }),
              item(5, {
                type: "file_search",
                pattern: "needle",
                results: [{ fileName: "example.ts", line: 3, preview: "found" }],
              }),
              item(6, {
                type: "web_search",
                patterns: ["query"],
                results: [{ title: "Result", url: "https://example.org", snippet: "Snippet" }],
              }),
              item(7, {
                type: "proposed_plan",
                planId: "plan-1",
                markdown: "Plan **all** work.",
                streaming: false,
              }),
              item(8, {
                type: "todo_list",
                planId: "todo-1",
                steps: [{ id: "todo-step", text: "Work out steps", status: "running" }],
              }),
              item(9, { type: "system_notice", message: "Background work finished." }),
            ],
          },
        ]),
      ),
    );
    expect(markdown).toContain("**Duration:** `499ms`");
    expect(markdown).toContain("chars)</summary>\n\n````text\n" + thought + "\n````\n\n</details>");
    expect(markdown).toContain(
      "<summary>💻 Command: <code>echo &lt;hello&gt; &amp; exit 7</code> (exit 7)</summary>",
    );
    expect(markdown).toContain("**Output**\n`````text\n" + output + "\n`````\n\n</details>");
    expect(markdown).toContain(
      "<summary>🔧 Tool: <code>mcp__eccode__ec_thread_read</code></summary>",
    );
    expect(markdown).toContain('**Input**\n```json\n{\n  "path": "file.ts"\n}\n```');
    expect(markdown).toContain(
      "<summary>📝 File Change: <code>example&lt;&amp;&gt;.ts</code> (+1 / -1)</summary>",
    );
    expect(markdown).toContain("````diff\n-before\n+after ```\n````");
    expect(markdown).toContain("```diff\n-one\n-two\n+three\n```");
    expect(markdown).toContain(
      "<summary>File Search</summary>\n\n`needle`\n\n- `example.ts:3` · found",
    );
    expect(markdown).toContain(
      "<summary>Web Search</summary>\n\n- `query`\n\n- Result · `https://example.org` · Snippet",
    );
    expect(markdown).toContain("#### 📋 Proposed Plan\n\nPlan **all** work.");
    expect(markdown).toContain("- [ ] *(in progress)* Work out steps");
    expect(markdown).toContain("> **System notice:** Background work finished.");
  });

  it("renders recursive child turns and preserves prompt and result when a transcript is unavailable", () => {
    const nested = thread("grandchild", [
      {
        items: [
          item(0, { type: "reasoning", text: "Grandchild reasoning", streaming: false }),
          item(1, {
            type: "command_execution",
            input: "test child",
            output: "grandchild output",
            exitCode: 0,
          }),
          item(2, {
            type: "dynamic_tool",
            toolName: "mcp__vendor__read",
            input: { path: "data" },
            output: [{ text: "original output", payload: { count: 4 } }],
          }),
        ],
        runId: "grandchild-run",
        tokenUsage: {
          usedTokens: 1_089,
          inputTokens: 1_001,
          outputTokens: 88,
          maxTokens: null,
          updatedAt: completedAt,
        },
      },
    ]);
    const child = thread("child", [
      {
        senderThreadId: "root",
        agentRole: "Coder",
        items: [subagent(1, { status: "exported", thread: nested })],
        durationMs: 76_000,
        tokenUsage: {
          usedTokens: 220,
          inputTokens: 200,
          outputTokens: 20,
          maxTokens: null,
          updatedAt: completedAt,
        },
      },
    ]);
    const root = thread("root", [
      {
        tokenUsage: {
          usedTokens: 110,
          inputTokens: 100,
          outputTokens: 10,
          maxTokens: null,
          updatedAt: completedAt,
        },
        items: [
          subagent(0, { status: "exported", thread: child }),
          subagent(1, { status: "cycle_detected", threadId: "root" }),
          subagent(2, { status: "not_found", threadId: "unknown" }),
          subagent(3, { status: "deleted", threadId: "deleted" }),
          subagent(4, {
            status: "remote",
            remoteChild: { environmentId: "remote", threadId: "remote-thread", label: "Remote" },
          }),
        ],
      },
    ]);
    const data = exported(root);
    const markdown = formatConversationExportMarkdown(data);
    expect(markdown).toContain(
      "| **Totals** | 1 turns · 5 subagents · 100 in / 10 out root tokens (1,301 in / 118 out team total) |",
    );
    expect(markdown).toContain(
      "<strong>Coder &lt;Review&gt; &amp; follow-up</strong> · <code>actual-coder-model</code> · <code>completed</code> (14.2s)",
    );
    expect(markdown).toContain("````text\nDelegated task with ``` tick marks\n````");
    expect(markdown).toContain("**Final Subagent Result**\n\n**Finished delegated work.**");
    expect(markdown).toContain("#### Child Thread Transcript (`child`)");
    expect(markdown).toContain("#### Turn 1 · Delegated Prompt (Coder)");
    expect(markdown).toContain("##### Assistant");
    expect(markdown).toContain("**Duration:** `1m 16s`");
    expect(markdown).toContain("###### Child Thread Transcript (`grandchild`)");
    expect(markdown).toContain("###### Turn 1");
    expect(markdown).toContain("Grandchild reasoning");
    expect(markdown).toContain("grandchild output");
    for (const reason of [
      "cycle detected",
      "thread not found",
      "thread deleted",
      "remote environment",
    ]) {
      expect(markdown).toContain(
        `Child thread transcript unavailable (${reason}); delegated prompt and final result are preserved above.`,
      );
    }

    const json = formatConversationExportJson(data);
    expect(json).toContain('\n  "schemaVersion": 1,');
    expect(json.endsWith("\n")).toBe(true);
    expect(json).toContain('"startedAt": "2026-11-21T18:01:11.000Z"');
    expect(decodeExportJson(JSON.parse(json))).toEqual(data);
    const invalidChild = thread("root", [
      { items: [subagent(0, { status: "exported", thread: {} })] },
    ]);
    expect(() => exported(invalidChild)).toThrow();
  });

  it.each([
    [
      "matching",
      "Review the source.\n\n<preinjected_workspace_context>\nFixture context\n</preinjected_workspace_context>",
      false,
    ],
    ["different", "Different child prompt", true],
    ["unavailable", null, true],
  ])(
    "preserves the full delegated prompt once with a %s child transcript",
    (_, childPrompt, showTaskPrompt) => {
      const prompt =
        "Review the source.\n\n<preinjected_workspace_context>\nFixture context\n</preinjected_workspace_context>";
      const child =
        childPrompt === null
          ? { status: "not_found", threadId: "child" }
          : {
              status: "exported",
              thread: thread("child", [
                {
                  senderThreadId: "root",
                  items: [
                    item(0, {
                      type: "user_message",
                      messageId: "child-message",
                      inputIntent: "turn_start",
                      createdBy: "agent",
                      creationSource: "mcp",
                      text: childPrompt,
                      attachments: [],
                    }),
                  ],
                },
              ]),
            };
      const markdown = formatConversationExportMarkdown(
        exported(thread("root", [{ items: [subagent(0, child, prompt)] }])),
      );
      expect(markdown.split(prompt)).toHaveLength(2);
      expect(markdown.includes("**Delegated Task Prompt**")).toBe(showTaskPrompt);
      if (childPrompt !== null) {
        expect(markdown).toContain("Turn 1 · Delegated Prompt");
        expect(markdown).toContain(childPrompt);
      }
    },
  );

  it("appends the checklist and full scratchpad, demoting headings only outside code fences", () => {
    const notes =
      "# Design\n\n````ts\n# comment\n```\n## still code\n````\n\n~~~sh\n# shell comment\n~~~\n\n## Decisions\n###### Deep\n";
    const typed = {
      id: "typed",
      text: "Run checks",
      status: "pending",
      root: "/repo",
      files: ["src/file.ts", "src/file.test.ts"],
      dependsOn: ["done"],
      verifyCmd: "vp test run src/file.test.ts",
      acceptanceCriteria: "Check <results>.\nCover errors.",
      baseSha: "refs/heads/main",
    };
    const data = exported(thread("root", [{ items: [] }]), {
      checklist: [
        { id: "done", text: "Inspect", owner: "Inspector", status: "completed" },
        { id: "active", text: "Write spec", owner: "Designer", status: "in_progress" },
        { id: "pending", text: "Verify", status: "pending" },
        typed,
      ],
      notes,
    });
    const markdown = formatConversationExportMarkdown(data);
    expect(markdown).toContain(
      "## Turn 1 · System · `2026-11-21T18:01:10.123Z`\n\n---\n\n## Checklist",
    );
    expect(markdown).toContain(
      "- [x] **[Inspector]** Inspect (`done`)\n- [ ] **[Designer]** *(in progress)* Write spec (`active`)\n- [ ] Verify (`pending`)",
    );
    expect(markdown).toContain(
      "- [ ] Run checks (`typed`)\n  - root: `/repo` · files: `src/file.ts`, `src/file.test.ts` · dependsOn: `done` · verifyCmd: `vp test run src/file.test.ts` · acceptanceCriteria: Check &lt;results&gt;. Cover errors. · baseSha: `refs/heads/main`",
    );
    const json = formatConversationExportJson(data);
    expect(decodeExportJson(JSON.parse(json)).teamWorkspace?.checklist.at(-1)).toEqual(typed);
    expect(markdown).toContain(
      "## Scratchpad\n\n### Design\n\n````ts\n# comment\n```\n## still code\n````\n\n~~~sh\n# shell comment\n~~~\n\n#### Decisions\n###### Deep",
    );
  });

  it.each(["- ", "* ", "+ ", "1. ", "1) ", "> ", "> 1. > "])(
    "preserves scratchpad fences opened after %j",
    (prefix) => {
      const continuation = prefix.replace(/[^> ]/g, " ");
      const code =
        prefix + "```sh\n" + continuation + "# literal script comment\n" + continuation + "````";
      const markdown = formatConversationExportMarkdown(
        exported(thread(), {
          checklist: [],
          notes: code + "\n\n# Next section",
        }),
      );
      expect(markdown).toContain(code + "\n\n### Next section");
    },
  );

  it("omits unreported branch, parent, turn, and team metadata", () => {
    const markdown = formatConversationExportMarkdown(exported());
    expect(markdown).toContain("0 turns · 0 subagents · 0 in / 0 out tokens");
    expect(markdown).not.toMatch(
      /\*\*(?:Branch|Parent Thread)\*\*|## (?:Turn|Checklist|Scratchpad)|\*\*Tokens:\*\*/,
    );
  });

  it("deduplicates childThreadId token totals when multiple subagent entries embed the same child thread", () => {
    const sharedChild = thread("shared-child", [
      {
        runId: "child-run-1",
        status: "completed",
        requestedAt,
        startedAt,
        completedAt,
        durationMs: 2_000,
        turnTokenUsage: {
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 300,
          outputTokens: 50,
        },
        items: [
          item(1, {
            type: "assistant_message",
            messageId: "child-msg-1",
            streaming: false,
            text: "Shared child output",
          }),
        ],
      },
    ]);
    const markdown = formatConversationExportMarkdown(
      exported(
        thread("root", [
          {
            runId: "run-1",
            status: "completed",
            requestedAt,
            startedAt,
            completedAt,
            durationMs: 4_000,
            turnTokenUsage: {
              usageStatus: "complete",
              usageScope: "main_agent",
              hasSubagents: false,
              inputTokens: 100,
              outputTokens: 20,
            },
            items: [
              subagent(1, { status: "exported", thread: sharedChild }, "Attempt 1"),
              subagent(2, { status: "exported", thread: sharedChild }, "Attempt 2"),
            ],
          },
        ]),
      ),
    );
    expect(markdown).toContain(
      "1 turns · 2 subagents · 100 in / 20 out root tokens (400 in / 70 out team total)",
    );
  });
});

describe("resolveExportDynamicToolLabel", () => {
  it("uses the structured EC title for placeholders while preserving authoritative tool identities", () => {
    const title = "mcp__eccode__ec_thread_read";
    const input = { path: "file.ts" };
    expect(resolveExportDynamicToolLabel({ toolName: null, title, input }).effectiveName).toBe(
      title,
    );
    expect(resolveExportDynamicToolLabel({ toolName: "Tool", title, input })).toMatchObject({
      rawToolName: "Tool",
      effectiveName: title,
    });
    for (const toolName of [
      "foreign.ec_thread_read",
      "mcp__foreign__ec_thread_read",
      "ec_checklist",
    ]) {
      expect(resolveExportDynamicToolLabel({ toolName, title, input }).effectiveName).toBe(
        toolName,
      );
    }
    expect(
      resolveExportDynamicToolLabel({ toolName: "Tool", title: "mcp__eccode__unknown", input })
        .effectiveName,
    ).toBe("Tool");
  });
});

describe("buildConversationExportFilename", () => {
  const now = new Date(2026, 10, 21, 13, 7, 0);

  it.each([
    ['  "Ａlice’s" / `Résumé` — 東京   ①  ', "alices-résumé-東京-1"],
    ["", "conversation"],
    ["☀️ 🎉", "conversation"],
    ["CON", "conversation"],
    ["aux", "conversation"],
    ["ＬＰＴ９", "conversation"],
    ["com0", "com0"],
    [`${"a".repeat(59)} / b`, "a".repeat(59)],
  ])("sanitizes %j using local date fields", (title, slug) => {
    expect(buildConversationExportFilename(title, "md", now)).toBe(`${slug}-20261121-1307.md`);
    expect(buildConversationExportFilename(title, "json", now)).toBe(`${slug}-20261121-1307.json`);
  });

  it.each(["md", "json"] as const)("fits a Unicode %s filename in 255 UTF-8 bytes", (format) => {
    const filename = buildConversationExportFilename("𐐀".repeat(61), format, now);
    expect(filename).toBe(`${"𐐨".repeat(59)}-20261121-1307.${format}`);
    expect(new TextEncoder().encode(filename).byteLength).toBeLessThanOrEqual(255);
  });
});
