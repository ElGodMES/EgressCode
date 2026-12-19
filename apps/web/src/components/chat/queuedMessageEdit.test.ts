import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@egresscode/contracts";
import { scopeThreadRef } from "@egresscode/client-runtime/environment";
import { threadContextRecord } from "@egresscode/shared/composerContextReferences";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  composerTargetKey,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../../composerDraftStore";
import { readAttachmentUpload, useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { environmentContextRecord, responseContextRecord } from "../../lib/composerContextRecords";
import {
  appendPendingKeys,
  beginSavingPendingKeys,
  clearPendingKeysWhere,
  finishSavingPendingKeys,
  hasPendingKeys,
  isSavingPendingKeys,
  pendingKeyError,
  setPendingKeys,
} from "./pendingKeys";
import {
  discardQueuedEditDraft,
  prepareQueuedEditAttachments,
  recoverQueuedMessageEdit,
} from "./queuedMessageEdit";

const environmentId = EnvironmentId.make("remote-environment");
const threadTarget = scopeThreadRef(environmentId, ThreadId.make("thread:edit"));
const editTarget = DraftId.make("queued-edit:test");
const file: ComposerFileAttachment = {
  type: "file",
  id: "file:report",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 6,
  file: new File(["report"], "report.pdf", { type: "application/pdf" }),
};
const image: ComposerImageAttachment = {
  type: "image",
  id: "image:screen",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 5,
  file: new File(["image"], "screen.png", { type: "image/png" }),
  previewUrl: "blob:screen",
};
const uploadedFile = {
  type: "file" as const,
  id: "upload:report",
  name: file.name,
  mimeType: file.mimeType,
  sizeBytes: file.sizeBytes,
};

describe("queued message file edits", () => {
  beforeEach(() => {
    clearPendingKeysWhere(() => true);
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  });

  it.each([
    { images: [], label: "file-only" },
    { images: [image], label: "mixed" },
  ])("preserves a generic file in a $label save", async ({ images }) => {
    const attachments = await prepareQueuedEditAttachments({
      existingAttachments: [],
      images,
      files: [file],
      uploadFiles: async () => [uploadedFile],
      readImage: async () => "data:image/png;base64,aW1hZ2U=",
    });
    expect(attachments.at(-1)).toEqual(uploadedFile);
    expect(attachments.length).toBe(images.length + 1);
    if (images.length > 0)
      expect(attachments[0]).toMatchObject({
        type: "image",
        dataUrl: "data:image/png;base64,aW1hZ2U=",
      });
  });

  it("fails a save instead of dropping a file whose upload is missing", async () => {
    await expect(
      prepareQueuedEditAttachments({
        existingAttachments: [],
        images: [image],
        files: [file],
        uploadFiles: async () => [],
        readImage: async () => "image",
      }),
    ).rejects.toThrow("Retry or remove");
  });

  it("keeps file-only edits when another client starts the queued run", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Original message");
    const elsewhere: ComposerFileAttachment = {
      ...uploadedFile,
      id: "file:elsewhere",
      name: "elsewhere.pdf",
      file: null,
      uploadedAttachmentId: "upload:elsewhere",
      uploadEnvironmentId: EnvironmentId.make("other-environment"),
    };
    store.addFiles(editTarget, [file, elsewhere]);
    expect(
      recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "Original message" }),
    ).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Original message");
    // An upload this environment cannot reach comes back as a file to reattach, not a dropped chip.
    const { uploadedAttachmentId: _id, uploadEnvironmentId: _env, ...reattach } = elsewhere;
    expect(store.getComposerDraft(threadTarget)?.files).toEqual([file, reattach]);
    expect(store.getComposerDraft(editTarget)).toBeNull();
  });

  it("keeps the mentions and reply of a kept edit in the thread draft", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Edited message");
    const thread = threadContextRecord(
      scopeThreadRef(environmentId, ThreadId.make("thread:other")),
      "Other",
    );
    const machine = environmentContextRecord(EnvironmentId.make("environment-vps"), "vps");
    const reply = responseContextRecord({
      citation: {
        version: 1,
        environmentId,
        threadId: ThreadId.make("thread:edit"),
        messageId: MessageId.make("message:answer"),
        text: "Done.",
        start: 0,
        end: 5,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item:answer"),
      subagents: [],
    });
    store.addThreadContexts(editTarget, [thread]);
    store.addEnvironmentContexts(editTarget, [machine]);
    store.setReplyTo(editTarget, reply);
    const editedPrompt = store.getComposerDraft(editTarget)!.prompt;
    expect(
      recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "Original message" }),
    ).toBe("kept");
    expect(store.getComposerDraft(editTarget)).toBeNull();
    expect(store.getComposerDraft(threadTarget)).toMatchObject({
      prompt: editedPrompt,
      threadContexts: [thread],
      environmentContexts: [machine],
      replyTo: reply,
    });
  });

  it.each(["", "Original message"])("recovers a pending-only change to %j", (originalText) => {
    const store = useComposerDraftStore.getState();
    if (originalText) store.setPrompt(editTarget, originalText);
    setPendingKeys(
      editTarget,
      appendPendingKeys([], [{ name: "TEST_KEY", value: "fake", text: "TEST_KEY=fake" }]),
    );
    expect(recoverQueuedMessageEdit({ editTarget, threadTarget, originalText })).toBe("kept");
    expect(hasPendingKeys(editTarget)).toBe(false);
    expect(hasPendingKeys(composerTargetKey(threadTarget))).toBe(true);
  });

  it("reports a removed queued attachment as an edit when the run leaves", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Original message");
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        removedExistingAttachment: true,
      }),
    ).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Original message");
    store.clearComposerContent(threadTarget);
    // An attachment-only message leaves nothing to put back in the composer.
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "",
        removedExistingAttachment: true,
      }),
    ).toBe("discarded");
    expect(store.getComposerDraft(threadTarget)).toBeNull();
  });

  it("does not overwrite a separate draft when the queued run leaves", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadTarget, "Separate draft");
    store.addFiles(editTarget, [file]);
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        [file.id]: { status: "ready", environmentId, attachmentId: uploadedFile.id },
      },
    });
    expect(recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "" })).toBe(
      "discarded",
    );
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Separate draft");
    expect(store.getComposerDraft(editTarget)).toBeNull();
    expect(readAttachmentUpload(file.id)).toBeUndefined();
  });

  it("reports blocked and preserves both drafts when the destination holds only pending keys", () => {
    const store = useComposerDraftStore.getState();
    const threadKey = composerTargetKey(threadTarget);
    store.setPrompt(editTarget, "Edited message");
    setPendingKeys(
      threadKey,
      appendPendingKeys(
        [],
        [
          {
            name: "OPENAI_API_KEY",
            value: "sk-proj-syntheticpending1234",
            text: "OPENAI_API_KEY=sk-proj-syntheticpending1234",
          },
        ],
      ),
    );
    expect(
      recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "Original message" }),
    ).toBe("blocked");
    expect(store.getComposerDraft(editTarget)?.prompt).toBe("Edited message");
    expect(store.getComposerDraft(threadTarget)).toBeNull();
    expect(hasPendingKeys(threadKey)).toBe(true);
  });

  it("clears pending-only edit draft keys and save state on discard without affecting reused ids", () => {
    const store = useComposerDraftStore.getState();
    const [originalKey] = appendPendingKeys(
      [],
      [
        {
          name: "OPENAI_API_KEY",
          value: "sk-proj-syntheticdiscard1234",
          text: "OPENAI_API_KEY=sk-proj-syntheticdiscard1234",
        },
      ],
    );
    setPendingKeys(editTarget, [originalKey!]);
    const staleToken = beginSavingPendingKeys(editTarget);
    expect(staleToken).not.toBeNull();
    expect(store.getComposerDraft(editTarget)).toBeNull();

    discardQueuedEditDraft(editTarget);
    expect(hasPendingKeys(editTarget)).toBe(false);
    expect(isSavingPendingKeys(editTarget)).toBe(false);
    expect(pendingKeyError(editTarget)).toBeNull();

    // Delayed settlement after reusing the discarded edit id cannot resurrect an error or lock.
    const [reusedKey] = appendPendingKeys(
      [],
      [
        {
          name: "ANTHROPIC_API_KEY",
          value: "sk-ant-syntheticreused1234",
          text: "ANTHROPIC_API_KEY=sk-ant-syntheticreused1234",
        },
      ],
    );
    setPendingKeys(editTarget, [reusedKey!]);
    const nextToken = beginSavingPendingKeys(editTarget);
    finishSavingPendingKeys(editTarget, staleToken!, "stale error");
    expect(hasPendingKeys(editTarget)).toBe(true);
    expect(isSavingPendingKeys(editTarget)).toBe(true);
    expect(pendingKeyError(editTarget)).toBeNull();
    finishSavingPendingKeys(editTarget, nextToken!, null);
  });

  it("clears source save lock on kept recovery while preserving destination pending keys and error", () => {
    const store = useComposerDraftStore.getState();
    const [editKey] = appendPendingKeys(
      [],
      [
        {
          name: "OPENAI_API_KEY",
          value: "sk-proj-syntheticmoved1234",
          text: "OPENAI_API_KEY=sk-proj-syntheticmoved1234",
        },
      ],
    );
    setPendingKeys(editTarget, [editKey!]);
    const sourceToken = beginSavingPendingKeys(editTarget);
    expect(sourceToken).not.toBeNull();
    store.setPrompt(editTarget, "Edited message");

    expect(
      recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "Original message" }),
    ).toBe("kept");
    expect(isSavingPendingKeys(editTarget)).toBe(false);
    expect(hasPendingKeys(editTarget)).toBe(false);
    expect(hasPendingKeys(composerTargetKey(threadTarget))).toBe(true);
    finishSavingPendingKeys(editTarget, sourceToken!, "late source error");
    expect(pendingKeyError(editTarget)).toBeNull();
    expect(pendingKeyError(composerTargetKey(threadTarget))).toBeNull();
  });
});
