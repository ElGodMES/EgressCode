import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2AppThread,
  type OrchestrationV2Subagent,
} from "@egresscode/contracts";
import { OpenAIProviderHost } from "@egresscode/provider-openai/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OpenAIProviderHostLive from "./OpenAIProviderHostLive.ts";

const now = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");

function makeThread(
  threadId: ThreadId,
  projectId: ProjectId,
  overrides?: Partial<OrchestrationV2AppThread>,
): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId,
    title: TrimmedNonEmptyString.make("Thread"),
    createdBy: "user",
    creationSource: "web",
    modelSelection: {
      instanceId: ProviderInstanceId.make("openai"),
      model: "gpt-6.2-sol",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    providerInstanceId: ProviderInstanceId.make("openai"),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSubagentTask(input: {
  readonly id: NodeId;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly assignedRole: OrchestrationV2Subagent["assignedRole"];
  readonly prompt: string;
}): OrchestrationV2Subagent {
  return {
    id: input.id,
    threadId: input.parentThreadId,
    runId: RunId.make(`run-${input.id}`),
    childThreadId: input.childThreadId,
    parentNodeId: NodeId.make(`parent-${input.id}`),
    title: `Task ${input.assignedRole}`,
    prompt: input.prompt,
    assignedRole: input.assignedRole,
    status: "running",
    createdAt: now,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } as unknown as OrchestrationV2Subagent;
}

describe("OpenAIProviderHostLive", () => {
  it.effect(
    "resolves canonical project identity, live authority, multi-hop ancestor roles, and fails closed on missing thread or broken lineage",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("proj-real-alpha");
        const rootThreadId = ThreadId.make("thread-root");
        const reviewerThreadId = ThreadId.make("thread-reviewer");
        const nestedCoderThreadId = ThreadId.make("thread-nested-coder");
        const brokenSubagentThreadId = ThreadId.make("thread-broken-subagent");

        const threads = new Map<ThreadId, OrchestrationV2AppThread>([
          [rootThreadId, makeThread(rootThreadId, projectId)],
          [
            reviewerThreadId,
            makeThread(reviewerThreadId, projectId, {
              lineage: {
                rootThreadId,
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
              },
            }),
          ],
          [
            nestedCoderThreadId,
            makeThread(nestedCoderThreadId, projectId, {
              runtimeMode: "approval-required",
              lineage: {
                rootThreadId,
                parentThreadId: reviewerThreadId,
                relationshipToParent: "subagent",
              },
            }),
          ],
          [
            brokenSubagentThreadId,
            makeThread(brokenSubagentThreadId, projectId, {
              lineage: {
                rootThreadId,
                parentThreadId: rootThreadId,
                relationshipToParent: "subagent",
              },
            }),
          ],
        ]);

        const subagentsByParent = new Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>>([
          [
            rootThreadId,
            [
              makeSubagentTask({
                id: NodeId.make("task-rev"),
                parentThreadId: rootThreadId,
                childThreadId: reviewerThreadId,
                assignedRole: "reviewer",
                prompt: "Review the diff independently.",
              }),
            ],
          ],
          [
            reviewerThreadId,
            [
              makeSubagentTask({
                id: NodeId.make("task-coder"),
                parentThreadId: reviewerThreadId,
                childThreadId: nestedCoderThreadId,
                assignedRole: "implementation",
                prompt: "Inspect helper implementation.",
              }),
            ],
          ],
        ]);

        const layer = OpenAIProviderHostLive.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                findThread: (id) => Effect.succeed(threads.get(id) ?? null),
                getThreadRecords: (id, fields, filter) => {
                  const thread = threads.get(id);
                  if (!thread) {
                    return Effect.fail(new Error(`missing thread ${id}`) as never);
                  }
                  const allSubagents = subagentsByParent.get(id) ?? [];
                  const filteredSubagents =
                    filter?.subagentChildThreadIds !== undefined
                      ? allSubagents.filter((task) =>
                          filter.subagentChildThreadIds!.includes(task.childThreadId!),
                        )
                      : allSubagents;
                  const requestedFields: ReadonlyArray<string> = fields;
                  return Effect.succeed({
                    thread,
                    ...(requestedFields.includes("subagents")
                      ? { subagents: filteredSubagents }
                      : {}),
                    ...(requestedFields.includes("messages") ? { messages: [] } : {}),
                  } as never);
                },
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: (id) =>
                  Effect.succeed(
                    id === projectId
                      ? Option.some({
                          id: projectId,
                          workspaceRoot: "/workspace/alpha",
                        } as never)
                      : Option.none(),
                  ),
              }),
            ),
          ),
        );

        const host = yield* OpenAIProviderHost.pipe(Effect.provide(layer));

        // Canonical identity for root thread.
        const identity = yield* host.resolveThreadIdentity(rootThreadId);
        assert.strictEqual(identity.projectId, projectId);
        assert.strictEqual(identity.threadId, rootThreadId);

        // Missing thread fails closed.
        const missingErr = yield* Effect.flip(
          host.resolveThreadIdentity(ThreadId.make("thread-does-not-exist")),
        );
        assert.strictEqual(missingErr.code, "thread_not_found");

        // Root authority resolves workspaceRoot and empty delegated roles.
        const rootAuthority = yield* host.resolveThreadAuthority(rootThreadId);
        assert.strictEqual(rootAuthority.projectId, projectId);
        assert.strictEqual(rootAuthority.workspaceRoot, "/workspace/alpha");
        assert.isFalse(rootAuthority.isSubagent);
        assert.isFalse(rootAuthority.isIndependentReviewer);
        assert.deepStrictEqual(rootAuthority.delegatedRoles, []);

        // Nested coder under reviewer inherits reviewer status and both hop roles.
        const nestedAuthority = yield* host.resolveThreadAuthority(nestedCoderThreadId);
        assert.isTrue(nestedAuthority.isSubagent);
        assert.isTrue(nestedAuthority.isIndependentReviewer);
        assert.include(nestedAuthority.delegatedRoles, "coder");
        assert.include(nestedAuthority.delegatedRoles, "reviewer");
        assert.strictEqual(nestedAuthority.runtimeMode, "approval-required");

        // Broken subagent lineage (parent has no matching task record) fails closed.
        const brokenErr = yield* Effect.flip(host.resolveThreadAuthority(brokenSubagentThreadId));
        assert.strictEqual(brokenErr.code, "lineage_unavailable");

        // Long-timeout managed MCP fetch is provided and closes cleanly.
        assert.isDefined(host.createLongTimeoutMcpFetch);
        const managed = host.createLongTimeoutMcpFetch!();
        assert.isFunction(managed.fetch);
        yield* Effect.promise(() => managed.close());
      }),
  );
});
