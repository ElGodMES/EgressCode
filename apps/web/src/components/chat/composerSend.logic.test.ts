import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import { createModelSelection } from "@egresscode/shared/model";
import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { threadContextReference } from "../../lib/composerContextRecords";
import { threadContextRecord } from "@egresscode/shared/composerContextReferences";
import {
  approvalRedirectNotice,
  composerDraftContentChanged,
  loadBalancingSendWarning,
  multipleModelSendBlock,
  referencedThreadContexts,
} from "./composerSend.logic";
import { resolveAgentTeamSend } from "./chatViewSend";
import type { ProviderInstanceEntry } from "../../providerInstances";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");
const remoteThread = threadContextRecord(scopeThreadRef(remote, ThreadId.make("b")), "Remote");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
});

describe("referencedThreadContexts", () => {
  it("keeps only the attached threads the prompt still links", () => {
    const prompt = `see ${formatInlineContextReference(threadContextReference(remoteThread))}`;
    expect(
      referencedThreadContexts({ prompt, threadContexts: [localThread, remoteThread] }),
    ).toEqual([remoteThread]);
  });
});

describe("loadBalancingSendWarning", () => {
  it("asks the user to wait while resource checks run", () => {
    expect(
      loadBalancingSendWarning({
        pending: true,
        threadContexts: [localThread, remoteThread],
        candidateEnvironmentIds: [],
      }).title,
    ).toBe("Checking machine resources");
  });

  it("blames the attached threads when no machine can read all of them", () => {
    expect(
      loadBalancingSendWarning({
        pending: false,
        threadContexts: [localThread, remoteThread],
        candidateEnvironmentIds: [local, remote],
      }).description,
    ).toMatch(/No machine can read every attached thread/);
  });

  it("blames resources when one machine can read every attached thread", () => {
    expect(
      loadBalancingSendWarning({
        pending: false,
        threadContexts: [localThread],
        candidateEnvironmentIds: [remote, local],
      }).description,
    ).toMatch(/No eligible machine has available resources/);
  });
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("resolveAgentTeamSend", () => {
  const claudeInstanceId = ProviderInstanceId.make("claude-inst");
  const codexInstanceId = ProviderInstanceId.make("codex-inst");
  const entries: ReadonlyArray<ProviderInstanceEntry> = [
    {
      instanceId: claudeInstanceId,
      displayName: "Claude",
      driverKind: ProviderDriverKind.make("claude"),
      enabled: true,
      isAvailable: true,
      installed: true,
      isDefault: false,
      status: "ready",
      models: [
        { slug: "claude-3-7-sonnet", name: "Sonnet 3.7", isCustom: false, capabilities: null },
      ],
      snapshot: null as never,
    },
    {
      instanceId: codexInstanceId,
      displayName: "Codex",
      driverKind: ProviderDriverKind.make("codex"),
      enabled: true,
      isAvailable: true,
      installed: true,
      isDefault: false,
      status: "ready",
      models: [{ slug: "gpt-4o", name: "GPT-4o", isCustom: false, capabilities: null }],
      snapshot: null as never,
    },
  ];
  const selections = [
    createModelSelection(claudeInstanceId, "claude-3-7-sonnet"),
    createModelSelection(codexInstanceId, "gpt-4o"),
  ];
  const assignments = { orchestrator: selections[0]!, coder: selections[1]! };
  const aloneSend = {
    sendToTeam: false,
    sendWithoutTeam: false,
    isExistingTeam: false,
    multipleModelSelections: null,
    persistedTeamSelections: null,
    roleAssignments: assignments,
    providerInstanceEntries: entries,
    messageText: "hello",
  };

  it("leaves an ordinary single-model send alone", () => {
    expect(resolveAgentTeamSend(aloneSend).kind).toBe("none");
  });

  it("leaves multi-model fan-out alone when the intent is off", () => {
    expect(
      resolveAgentTeamSend({
        ...aloneSend,
        multipleModelSelections: selections,
        roleAssignments: { coder: selections[1]! },
      }).kind,
    ).toBe("none");
  });

  it("resolves the team roster from role assignments, not multipleModelSelections", () => {
    const resolution = resolveAgentTeamSend({
      ...aloneSend,
      sendToTeam: true,
      multipleModelSelections: [selections[1]!],
    });
    expect(resolution.kind).toBe("team");
    if (resolution.kind !== "team") return;
    expect(resolution.plan.selection.instanceId).toBe(claudeInstanceId);
    expect(resolution.selections).toEqual(selections);
  });

  it("blocks an opted-in send when the team plan cannot be built", () => {
    const noOrchestrator = resolveAgentTeamSend({
      ...aloneSend,
      sendToTeam: true,
      roleAssignments: { coder: selections[1]! },
    });
    expect(noOrchestrator).toEqual({ kind: "blocked", reason: "no-orchestrator" });

    const tooSmall = resolveAgentTeamSend({
      ...aloneSend,
      sendToTeam: true,
      roleAssignments: { orchestrator: selections[0]! },
    });
    expect(tooSmall).toEqual({ kind: "blocked", reason: "too-few-models" });
  });

  it("follows up with the model the user picked when the lead cannot take the turn", () => {
    const limited = entries.map((entry) =>
      entry.instanceId === claudeInstanceId ? { ...entry, status: "error" as const } : entry,
    );
    const resolution = resolveAgentTeamSend({
      ...aloneSend,
      isExistingTeam: true,
      persistedTeamSelections: selections,
      composerSelection: selections[1]!,
      providerInstanceEntries: limited,
    });
    expect(resolution.kind).toBe("team");
    if (resolution.kind !== "team") return;
    expect(resolution.plan.selection.instanceId).toBe(codexInstanceId);
    expect(resolution.plan.leadPrompt).toContain("User follow-up request:");
  });

  it("follows a model switch even when the original lead is still ready", () => {
    const resolution = resolveAgentTeamSend({
      ...aloneSend,
      isExistingTeam: true,
      persistedTeamSelections: selections,
      composerSelection: selections[1]!,
    });
    expect(resolution.kind).toBe("team");
    if (resolution.kind !== "team") return;
    expect(resolution.plan.selection.model).toBe("gpt-4o");
  });

  it("does not swallow an opted-in send when the orchestrator is unavailable", () => {
    const limited = entries.map((entry) =>
      entry.instanceId === claudeInstanceId ? { ...entry, status: "error" as const } : entry,
    );
    expect(
      resolveAgentTeamSend({
        ...aloneSend,
        sendToTeam: true,
        providerInstanceEntries: limited,
        composerSelection: selections[1]!,
      }).kind,
    ).toBe("team");
    expect(
      resolveAgentTeamSend({
        ...aloneSend,
        sendToTeam: true,
        providerInstanceEntries: limited.map((entry) => ({ ...entry, status: "error" as const })),
      }).kind,
    ).toBe("none");
  });

  it("lets send without the team opt out of a team send", () => {
    expect(
      resolveAgentTeamSend({ ...aloneSend, sendToTeam: true, sendWithoutTeam: true }).kind,
    ).toBe("none");
    expect(
      resolveAgentTeamSend({
        ...aloneSend,
        sendWithoutTeam: true,
        multipleModelSelections: selections,
      }).kind,
    ).toBe("none");
  });
});

describe("approvalRedirectNotice", () => {
  const settled = {
    draftChanged: false,
    declined: true,
    approvalResponding: false,
    approvalArrived: false,
  };

  it("says the decline went through when the draft changed after it", () => {
    expect(approvalRedirectNotice({ ...settled, draftChanged: true })).toBe(
      "Approval declined. Your message changed, so it wasn't sent.",
    );
    expect(approvalRedirectNotice({ ...settled, draftChanged: true, declined: false })).toBe(
      "Your message changed, so it wasn't sent.",
    );
  });

  it("explains an approval already being answered", () => {
    expect(
      approvalRedirectNotice({ ...settled, declined: false, approvalResponding: true }),
    ).toMatch(/already being answered/);
  });

  it("explains an approval that arrived during the decline", () => {
    expect(approvalRedirectNotice({ ...settled, approvalArrived: true })).toMatch(
      /Another approval arrived/,
    );
  });

  it("stays quiet when the decline failed or the user left the thread", () => {
    expect(approvalRedirectNotice({ ...settled, declined: false })).toBeNull();
    expect(approvalRedirectNotice(settled)).toBeNull();
  });
});
