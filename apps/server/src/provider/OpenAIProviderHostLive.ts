import {
  OpenAIProviderHost,
  OpenAIProviderHostError,
  type OpenAIThreadAuthority,
  type OpenAIThreadIdentity,
} from "@egresscode/provider-openai/server";
import type { ThreadId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { resolveDelegatedLineageAccess } from "../mcp/delegatedRoleLineage.ts";
import { createLongTimeoutMcpFetch } from "../mcp/longTimeoutMcpFetch.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export const layer: Layer.Layer<
  OpenAIProviderHost,
  never,
  ProjectionStore.ProjectionStoreV2 | ProjectStore.ProjectStoreV2
> = Layer.effect(
  OpenAIProviderHost,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;

    const resolveThreadIdentity = Effect.fn("OpenAIProviderHostLive.resolveThreadIdentity")(
      function* (
        threadId: ThreadId,
      ): Effect.fn.Return<OpenAIThreadIdentity, OpenAIProviderHostError> {
        const thread = yield* projections.findThread(threadId).pipe(
          Effect.mapError(
            (cause) =>
              new OpenAIProviderHostError({
                code: "host_unavailable",
                detail: "Could not resolve OpenAI thread identity.",
                cause,
              }),
          ),
        );
        if (thread === null) {
          return yield* new OpenAIProviderHostError({
            code: "thread_not_found",
            detail: "Thread identity was not found.",
          });
        }
        return {
          threadId: thread.id,
          projectId: thread.projectId,
        };
      },
    );

    const resolveThreadAuthority = Effect.fn("OpenAIProviderHostLive.resolveThreadAuthority")(
      function* (
        threadId: ThreadId,
      ): Effect.fn.Return<OpenAIThreadAuthority, OpenAIProviderHostError> {
        const thread = yield* projections.findThread(threadId).pipe(
          Effect.mapError(
            (cause) =>
              new OpenAIProviderHostError({
                code: "host_unavailable",
                detail: "Could not resolve OpenAI thread authority.",
                cause,
              }),
          ),
        );
        if (thread === null) {
          return yield* new OpenAIProviderHostError({
            code: "thread_not_found",
            detail: "Thread authority was not found.",
          });
        }

        const projectOpt = yield* projectStore.get(thread.projectId).pipe(
          Effect.mapError(
            (cause) =>
              new OpenAIProviderHostError({
                code: "host_unavailable",
                detail: "Could not resolve project workspace for OpenAI thread authority.",
                cause,
              }),
          ),
        );

        const lineageThreads = {
          getThreadRecords: <K extends ProjectionStore.ProjectionRecordField>(
            id: ThreadId,
            fields: ReadonlyArray<K>,
            filter?: ProjectionStore.ProjectionRecordFilter,
          ) =>
            projections
              .getThreadRecords(id, fields, filter)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: id, cause }),
                ),
              ),
        };

        const lineage = yield* resolveDelegatedLineageAccess(
          {
            thread: {
              threadId: thread.id,
              providerSessionId: "",
              providerInstanceId: thread.providerInstanceId,
            },
          },
          lineageThreads,
          thread,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new OpenAIProviderHostError({
                code: "lineage_unavailable",
                detail: "Could not verify delegated role lineage for OpenAI thread authority.",
                cause,
              }),
          ),
        );

        return {
          threadId: thread.id,
          projectId: thread.projectId,
          deleted: thread.deletedAt !== null,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          worktreePath: thread.worktreePath,
          isSubagent:
            thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null,
          isLinkedEnvironment: thread.linkOrigin != null || thread.delegatedFrom != null,
          isIsolatedWorkspace: thread.worktreePath !== null,
          workspaceRoot: Option.isSome(projectOpt) ? projectOpt.value.workspaceRoot : null,
          delegatedRoles: lineage.roles,
          isIndependentReviewer: lineage.isIndependentReviewer,
        };
      },
    );

    return OpenAIProviderHost.of({
      resolveThreadIdentity,
      resolveThreadAuthority,
      createLongTimeoutMcpFetch: () => {
        const managed = createLongTimeoutMcpFetch();
        return {
          fetch: (input, init) => managed.fetchImplementation(String(input), init),
          close: managed.close,
        };
      },
    });
  }),
);
