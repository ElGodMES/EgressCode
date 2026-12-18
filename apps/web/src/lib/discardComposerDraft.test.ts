import { EnvironmentId, ProjectId, ThreadId } from "@egresscode/contracts";
import { scopeProjectRef, scopeThreadRef } from "@egresscode/client-runtime/environment";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type ComposerImageAttachment,
  DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { toastManager } from "../components/ui/toast";
import { showThreadUndoNotice, useThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { releaseDraftAttachments } from "./attachmentUploadQueue";
import { discardComposerDraft } from "./discardComposerDraft";

vi.mock("./attachmentUploadQueue", () => ({ releaseDraftAttachments: vi.fn() }));
vi.mock("../hooks/showThreadUndoNotice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/showThreadUndoNotice")>();
  return { ...actual, showThreadUndoNotice: vi.fn(actual.showThreadUndoNotice) };
});

const environmentId = EnvironmentId.make("environment-local");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const draftId = DraftId.make("draft-1");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

function undoNotice() {
  const options = vi.mocked(showThreadUndoNotice).mock.calls.at(-1)?.[0];
  if (!options) throw new Error("Undo notice is missing");
  return options;
}

function imagePreview(name = "image.png") {
  const file = new File(["image bytes"], name, { type: "image/png" });
  const previewUrl = URL.createObjectURL(file);
  return {
    image: {
      type: "image",
      id: name,
      name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
      previewUrl,
    } satisfies ComposerImageAttachment,
    [Symbol.dispose]() {
      URL.revokeObjectURL(previewUrl);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("discardComposerDraft", () => {
  it("restores a discarded new-thread draft with its project mapping and a usable preview", async () => {
    using preview = imagePreview();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.setPrompt(draftId, "half-written prompt");
    store.addImage(draftId, preview.image);
    const before = useComposerDraftStore.getState();

    discardComposerDraft(draftId);
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();

    await undoNotice().undo();
    const after = useComposerDraftStore.getState();
    expect(after.getDraftSession(draftId)).toEqual(before.getDraftSession(draftId));
    expect(after.getComposerDraft(draftId)?.prompt).toBe("half-written prompt");
    expect(after.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual(
      before.logicalProjectDraftThreadKeyByLogicalProjectKey,
    );
    const restoredUrl = after.getComposerDraft(draftId)!.images[0]!.previewUrl;
    try {
      expect(await (await fetch(restoredUrl)).text()).toBe("image bytes");
    } finally {
      URL.revokeObjectURL(restoredUrl);
    }
  });

  it("releases a discarded existing-thread preview when Undo is committed", async () => {
    using preview = imagePreview();
    useComposerDraftStore.getState().addImage(threadRef, preview.image);

    discardComposerDraft(threadRef);
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.images ?? []).toEqual([]);
    expect(await (await fetch(preview.image.previewUrl)).text()).toBe("image bytes");

    undoNotice().commit?.();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();
  });

  it("keeps newer draft content, backup, and notice on conflict, then restores on retry", async () => {
    const addToast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    using oldPreview = imagePreview("old.png");
    using newPreview = imagePreview("new.png");
    const file = new File(["pdf bytes"], "spec.pdf", { type: "application/pdf" });
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "original reply");
    store.addImage(threadRef, oldPreview.image);
    store.addFiles(threadRef, [
      {
        type: "file",
        id: "file-1",
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      },
    ]);

    discardComposerDraft(threadRef);
    const liveNotice = useThreadUndoNotice.getState().notice;
    if (!liveNotice) throw new Error("Undo notice is missing");

    store.setPrompt(threadRef, "new reply");
    store.addImage(threadRef, newPreview.image);

    await liveNotice.undo();
    expect(addToast).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toBe(liveNotice);
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("new reply");
    expect(releaseDraftAttachments).not.toHaveBeenCalled();
    expect(await (await fetch(oldPreview.image.previewUrl)).text()).toBe("image bytes");
    expect(await (await fetch(newPreview.image.previewUrl)).text()).toBe("image bytes");

    store.clearComposerContent(threadRef);
    await liveNotice.undo();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    const restored = useComposerDraftStore.getState().getComposerDraft(threadRef);
    expect(restored?.prompt).toBe("original reply");
    expect(restored?.images[0]?.previewUrl).toBe(oldPreview.image.previewUrl);
    expect(restored?.files[0]?.id).toBe("file-1");
    expect(await (await fetch(oldPreview.image.previewUrl)).text()).toBe("image bytes");
    expect(releaseDraftAttachments).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_000);
    expect(releaseDraftAttachments).not.toHaveBeenCalled();
    expect(await (await fetch(oldPreview.image.previewUrl)).text()).toBe("image bytes");
  });

  it("releases a conflicted backup once on expiry or supersession and refuses direct undo", async () => {
    vi.spyOn(toastManager, "add").mockReturnValue("toast");
    using oldPreview = imagePreview("old.png");
    using newPreview = imagePreview("new.png");
    const store = useComposerDraftStore.getState();
    store.addImage(threadRef, oldPreview.image);

    discardComposerDraft(threadRef);
    const first = undoNotice();
    const firstNotice = useThreadUndoNotice.getState().notice;
    if (!firstNotice) throw new Error("Undo notice is missing");

    store.setPrompt(threadRef, "new reply");
    store.addImage(threadRef, newPreview.image);

    const directResult = await first.undo();
    expect(directResult._tag).toBe("Failure");
    expect(releaseDraftAttachments).not.toHaveBeenCalled();
    expect(await (await fetch(oldPreview.image.previewUrl)).text()).toBe("image bytes");

    await firstNotice.undo();
    expect(useThreadUndoNotice.getState().notice).toBe(firstNotice);
    expect(releaseDraftAttachments).not.toHaveBeenCalled();

    // Superseding with a second discard releases only the old backup once.
    discardComposerDraft(threadRef);
    expect(releaseDraftAttachments).toHaveBeenCalledTimes(1);
    expect(releaseDraftAttachments).toHaveBeenLastCalledWith([oldPreview.image]);
    await expect(fetch(oldPreview.image.previewUrl)).rejects.toThrow();
    expect(await (await fetch(newPreview.image.previewUrl)).text()).toBe("image bytes");

    first.commit?.();
    expect(releaseDraftAttachments).toHaveBeenCalledTimes(1);

    // Expiring the second discard releases its backup once.
    vi.advanceTimersByTime(5_000);
    expect(releaseDraftAttachments).toHaveBeenCalledTimes(2);
    expect(releaseDraftAttachments).toHaveBeenLastCalledWith([newPreview.image]);
    await expect(fetch(newPreview.image.previewUrl)).rejects.toThrow();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
  });

  it("keeps an existing-thread preview usable after successful Undo", async () => {
    using preview = imagePreview();
    useComposerDraftStore.getState().addImage(threadRef, preview.image);
    discardComposerDraft(threadRef);

    const result = await undoNotice().undo();
    expect(result._tag).toBe("Success");
    const restored = useComposerDraftStore.getState().getComposerDraft(threadRef)!.images[0]!;
    expect(restored.previewUrl).toBe(preview.image.previewUrl);
    expect(await (await fetch(restored.previewUrl)).text()).toBe("image bytes");
  });

  it("retries restoring a discarded new-thread draft after clearing conflicting text", async () => {
    vi.spyOn(toastManager, "add").mockReturnValue("toast");
    using preview = imagePreview("draft.png");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.setPrompt(draftId, "original new thread");
    store.addImage(draftId, preview.image);
    const before = useComposerDraftStore.getState();

    discardComposerDraft(draftId);
    const liveNotice = useThreadUndoNotice.getState().notice;
    if (!liveNotice) throw new Error("Undo notice is missing");

    store.setPrompt(draftId, "temporary text");
    await liveNotice.undo();
    expect(useThreadUndoNotice.getState().notice).toBe(liveNotice);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "temporary text",
    );
    expect(releaseDraftAttachments).not.toHaveBeenCalled();

    store.setPrompt(draftId, "");
    await liveNotice.undo();
    const after = useComposerDraftStore.getState();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(after.getDraftSession(draftId)).toEqual(before.getDraftSession(draftId));
    expect(after.getComposerDraft(draftId)?.prompt).toBe("original new thread");
    expect(after.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual(
      before.logicalProjectDraftThreadKeyByLogicalProjectKey,
    );
    const restoredUrl = after.getComposerDraft(draftId)!.images[0]!.previewUrl;
    try {
      expect(await (await fetch(restoredUrl)).text()).toBe("image bytes");
    } finally {
      URL.revokeObjectURL(restoredUrl);
    }
  });
});
