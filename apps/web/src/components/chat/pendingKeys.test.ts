import { EnvironmentId, ProjectId } from "@egresscode/contracts";
import { scopeProjectRef } from "@egresscode/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  appendPendingKeys,
  beginSavingPendingKeys,
  clearPendingKeysWhere,
  finishSavingPendingKeys,
  hasPendingKeys,
  isPendingKey,
  isSavingPendingKeys,
  movePendingKeys,
  pendingKeyError,
  pendingKeyOwners,
  setPendingKeys,
} from "./pendingKeys";

const sampleKey = {
  name: "OPENAI_API_KEY",
  value: "sk-proj-syntheticvalue1234",
  text: "OPENAI_API_KEY=sk-proj-syntheticvalue1234",
};

describe("pendingKeys", () => {
  it("assigns monotonic ids when appending pending keys and no-ops empty or same-owner moves", () => {
    clearPendingKeysWhere(() => true);
    expect(movePendingKeys("draft-a", "thread-b")).toBe(false);
    expect(movePendingKeys("draft-a", "draft-a")).toBe(false);
    const first = appendPendingKeys([], [sampleKey]);
    expect(first[0]?.id).toBe(1);
    const second = appendPendingKeys(first, [{ ...sampleKey, name: "ANTHROPIC_API_KEY" }]);
    expect(second[1]?.id).toBe(2);
    expect(hasPendingKeys("draft-a")).toBe(false);
    expect(isPendingKey("draft-a", first[0]!)).toBe(false);
    expect([...pendingKeyOwners()]).toEqual([]);
  });

  it("treats pending-only drafts as populated across project switches and moveComposerContent", () => {
    clearPendingKeysWhere(() => true);
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
    const env = EnvironmentId.make("env-pending-test");
    const projectA = scopeProjectRef(env, ProjectId.make("proj-a"));
    const projectB = scopeProjectRef(env, ProjectId.make("proj-b"));
    const draftA = DraftId.make("draft-pending-a");
    const draftB = DraftId.make("draft-pending-b");
    const draftC = DraftId.make("draft-pending-c");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectA, draftA);
    store.setProjectDraftThreadId(projectB, draftB);
    const [keyA] = appendPendingKeys([], [sampleKey]);
    const [keyB] = appendPendingKeys([], [{ ...sampleKey, name: "ANTHROPIC_API_KEY" }]);
    setPendingKeys(draftA, [keyA!]);
    setPendingKeys(draftB, [keyB!]);

    expect(composerDraftHasUserContent(store.getComposerDraft(draftA), draftA)).toBe(true);
    expect(composerDraftHasUserContent(store.getComposerDraft(draftC), draftC)).toBe(false);

    // Moving draftA onto projectB keeps draftB's draft session because draftB holds pending keys.
    store.setLogicalProjectDraftThreadId(`${env}:proj-b`, projectB, draftA);
    expect(store.getDraftSession(draftA)?.projectId).toBe(projectB.projectId);
    expect(store.getDraftSession(draftB)?.projectId).toBe(projectB.projectId);
    expect(hasPendingKeys(draftA)).toBe(true);
    expect(hasPendingKeys(draftB)).toBe(true);

    // Refuses occupied pending-only destination and succeeds into an empty destination.
    expect(store.moveComposerContent(draftA, draftB)).toBe(false);
    expect(hasPendingKeys(draftA)).toBe(true);
    expect(hasPendingKeys(draftB)).toBe(true);
    expect(store.moveComposerContent(draftA, draftC)).toBe(true);
    expect(hasPendingKeys(draftA)).toBe(false);
    expect(hasPendingKeys(draftC)).toBe(true);
  });

  it("tracks per-owner saving locks and errors across retries, moves, and cleanup", () => {
    clearPendingKeysWhere(() => true);
    const [alphaKey] = appendPendingKeys([], [sampleKey]);
    const [betaKey] = appendPendingKeys([], [{ ...sampleKey, name: "ANTHROPIC_API_KEY" }]);
    setPendingKeys("alpha", [alphaKey!]);
    setPendingKeys("beta", [betaKey!]);

    const firstToken = beginSavingPendingKeys("alpha");
    expect(firstToken).not.toBeNull();
    expect(isSavingPendingKeys("alpha")).toBe(true);
    expect(isSavingPendingKeys("beta")).toBe(false);
    expect(beginSavingPendingKeys("alpha")).toBeNull();

    // A stale token cannot clear or overwrite the active save lock.
    finishSavingPendingKeys("alpha", Symbol(), "stale error");
    expect(isSavingPendingKeys("alpha")).toBe(true);
    expect(pendingKeyError("alpha")).toBeNull();

    // Failed save records an error only on the failing owner while keeping keys intact.
    finishSavingPendingKeys("alpha", firstToken!, "save failed");
    expect(isSavingPendingKeys("alpha")).toBe(false);
    expect(pendingKeyError("alpha")).toBe("save failed");
    expect(pendingKeyError("beta")).toBeNull();

    // Retrying clears the prior error immediately.
    const retryToken = beginSavingPendingKeys("alpha");
    expect(retryToken).not.toBeNull();
    expect(pendingKeyError("alpha")).toBeNull();
    finishSavingPendingKeys("alpha", retryToken!, "retry failed");
    expect(pendingKeyError("alpha")).toBe("retry failed");

    // Moving keys transfers the error to the destination and leaves no orphan behind.
    expect(movePendingKeys("alpha", "gamma")).toBe(true);
    expect(pendingKeyError("alpha")).toBeNull();
    expect(pendingKeyError("gamma")).toBe("retry failed");

    // Clearing the owner's keys drops its error and refuses to resurrect an orphan error.
    const gammaToken = beginSavingPendingKeys("gamma");
    setPendingKeys("gamma", []);
    finishSavingPendingKeys("gamma", gammaToken!, "should not stick");
    expect(pendingKeyError("gamma")).toBeNull();
    expect(isSavingPendingKeys("gamma")).toBe(false);

    // An in-flight source move keeps the source lock until its token finishes.
    setPendingKeys("src", [alphaKey!]);
    const moveToken = beginSavingPendingKeys("src");
    expect(movePendingKeys("src", "dst")).toBe(true);
    expect(isSavingPendingKeys("src")).toBe(true);
    finishSavingPendingKeys("src", moveToken!, "late error");
    expect(isSavingPendingKeys("src")).toBe(false);
    expect(pendingKeyError("src")).toBeNull();
    expect(pendingKeyError("dst")).toBeNull();

    // clearPendingKeysWhere clears matching save locks/errors without affecting other owners.
    const betaToken = beginSavingPendingKeys("beta");
    finishSavingPendingKeys("beta", betaToken!, "beta failed");
    const dstToken = beginSavingPendingKeys("dst");
    clearPendingKeysWhere((draft) => draft === "beta");
    expect(pendingKeyError("beta")).toBeNull();
    expect(isSavingPendingKeys("dst")).toBe(true);
    finishSavingPendingKeys("dst", dstToken!, null);
    expect(isSavingPendingKeys("dst")).toBe(false);
  });

  it("clears pending keys and save state via clearComposerContent even without ordinary draft content", () => {
    clearPendingKeysWhere(() => true);
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-clear-pending-only");
    const otherDraftId = DraftId.make("draft-clear-other");
    const [firstKey] = appendPendingKeys([], [sampleKey]);
    const [otherKey] = appendPendingKeys([], [{ ...sampleKey, name: "ANTHROPIC_API_KEY" }]);
    setPendingKeys(draftId, [firstKey!]);
    setPendingKeys(otherDraftId, [otherKey!]);

    const staleToken = beginSavingPendingKeys(draftId);
    const otherToken = beginSavingPendingKeys(otherDraftId);
    expect(staleToken).not.toBeNull();
    expect(otherToken).not.toBeNull();
    expect(store.getComposerDraft(draftId)).toBeNull();

    store.clearComposerContent(draftId);
    expect(hasPendingKeys(draftId)).toBe(false);
    expect(isSavingPendingKeys(draftId)).toBe(false);
    expect(pendingKeyError(draftId)).toBeNull();
    expect(hasPendingKeys(otherDraftId)).toBe(true);
    expect(isSavingPendingKeys(otherDraftId)).toBe(true);

    // Reusing the discarded id must ignore delayed completion from the discarded save token.
    const [replacementKey] = appendPendingKeys([], [{ ...sampleKey, name: "GEMINI_API_KEY" }]);
    setPendingKeys(draftId, [replacementKey!]);
    const replacementToken = beginSavingPendingKeys(draftId);
    finishSavingPendingKeys(draftId, staleToken!, "stale error");
    expect(isSavingPendingKeys(draftId)).toBe(true);
    expect(pendingKeyError(draftId)).toBeNull();
    expect(isPendingKey(draftId, replacementKey!)).toBe(true);
    finishSavingPendingKeys(draftId, replacementToken!, null);
    finishSavingPendingKeys(otherDraftId, otherToken!, null);
  });

  it.each(["setLogicalProjectDraftThreadId", "setDraftThreadContext"] as const)(
    "clears pending save state while keeping keys retriable on cross-environment %s",
    (setter) => {
      clearPendingKeysWhere(() => true);
      useComposerDraftStore.setState({
        draftsByThreadKey: {},
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      });
      const envA = EnvironmentId.make("env-retarget-a");
      const envB = EnvironmentId.make("env-retarget-b");
      const projA = scopeProjectRef(envA, ProjectId.make("proj-a"));
      const projASameEnv = scopeProjectRef(envA, ProjectId.make("proj-a-2"));
      const projB = scopeProjectRef(envB, ProjectId.make("proj-b"));
      const draftId = DraftId.make(`draft-retarget-${setter}`);
      const store = useComposerDraftStore.getState();
      store.setLogicalProjectDraftThreadId("logical:retarget-pending", projA, draftId);
      const [key] = appendPendingKeys([], [sampleKey]);
      setPendingKeys(draftId, [key!]);

      // Same-environment retarget preserves the in-flight save lock.
      const sameEnvToken = beginSavingPendingKeys(draftId);
      expect(sameEnvToken).not.toBeNull();
      if (setter === "setLogicalProjectDraftThreadId") {
        store.setLogicalProjectDraftThreadId("logical:retarget-pending", projASameEnv, draftId);
      } else {
        store.setDraftThreadContext(draftId, { projectRef: projASameEnv });
      }
      expect(isSavingPendingKeys(draftId)).toBe(true);
      expect(hasPendingKeys(draftId)).toBe(true);

      // Cross-environment retarget keeps keys retriable and drops the old environment's lock/error.
      if (setter === "setLogicalProjectDraftThreadId") {
        store.setLogicalProjectDraftThreadId("logical:retarget-pending", projB, draftId);
      } else {
        store.setDraftThreadContext(draftId, { projectRef: projB });
      }
      expect(store.getDraftSession(draftId)?.environmentId).toBe(envB);
      expect(hasPendingKeys(draftId)).toBe(true);
      expect(isPendingKey(draftId, key!)).toBe(true);
      expect(isSavingPendingKeys(draftId)).toBe(false);
      expect(pendingKeyError(draftId)).toBeNull();

      // Delayed failure from the original environment cannot resurrect an error or block retry.
      finishSavingPendingKeys(draftId, sameEnvToken!, "stale env-a error");
      expect(pendingKeyError(draftId)).toBeNull();
      const retryToken = beginSavingPendingKeys(draftId);
      expect(retryToken).not.toBeNull();
      finishSavingPendingKeys(draftId, retryToken!, null);
    },
  );
});
