import { resolveQueuedEditExit } from "@egresscode/client-runtime/queued-run-edit";
import type { ChatAttachment } from "@egresscode/contracts";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { msg } from "gt-react";
import { m } from "../../i18n/messages";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { hasPendingKeys } from "./pendingKeys";

/** Staged attachments upload as soon as they are added, so a dropped edit must release them. */
export function discardQueuedEditDraft(target: ComposerThreadTarget): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  if (draft) {
    releaseDraftAttachments([...draft.images, ...draft.files]);
    for (const image of draft.images) {
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
    }
  }
  store.clearComposerContent(target);
}

export function recoverQueuedMessageEdit(input: {
  readonly editTarget: ComposerThreadTarget;
  readonly threadTarget: ComposerThreadTarget;
  readonly originalText: string;
  readonly removedExistingAttachment?: boolean;
}): "kept" | "discarded" | "clean" | "blocked" {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(input.editTarget);
  const pending = hasPendingKeys(composerTargetKey(input.editTarget));
  const recovery = resolveQueuedEditExit({
    editChanged:
      pending ||
      input.removedExistingAttachment === true ||
      (draft !== null &&
        (draft.prompt !== input.originalText || draft.images.length > 0 || draft.files.length > 0)),
    // A cleared edit has nothing to put back, so it can only be discarded.
    threadDraftEmpty:
      (pending || composerDraftHasUserContent(draft)) &&
      !composerDraftHasUserContent(store.getComposerDraft(input.threadTarget)),
  });
  if (pending && recovery !== "kept") return "blocked";
  if (recovery === "kept") {
    if (!store.moveComposerContent(input.editTarget, input.threadTarget)) {
      return "blocked";
    }
    store.clearComposerContent(input.editTarget);
    return "kept";
  }
  discardQueuedEditDraft(input.editTarget);
  return recovery;
}

export async function prepareQueuedEditAttachments(input: {
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly uploadFiles: (
    files: ReadonlyArray<ComposerFileAttachment>,
  ) => Promise<ReadonlyArray<ChatAttachment>>;
  readonly readImage: (file: File) => Promise<string>;
}) {
  const files = input.files.length === 0 ? [] : await input.uploadFiles(input.files);
  if (files.length !== input.files.length)
    throw new Error(m(msg("Retry or remove failed uploads before saving.")));
  const images = await Promise.all(
    input.images.map(async (image) => ({
      type: "image" as const,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: await input.readImage(image.file),
      ...(image.source ? { source: image.source } : {}),
    })),
  );
  return [...input.existingAttachments, ...images, ...files];
}
