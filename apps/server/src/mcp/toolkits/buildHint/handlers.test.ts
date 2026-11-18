import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { Project } from "@t3tools/contracts";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as BuildHintHandlers from "./handlers.ts";
import { BuildHintToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:build-hint");
const callerThreadId = ThreadId.make("thread:build-hint-caller");
const projectId = ProjectId.make("project:build-hint");

const makeShell = (
  id: ThreadId,
  input: {
    readonly status?: OrchestrationV2ThreadShell["status"];
    readonly parentThreadId?: ThreadId | null;
    readonly relationshipToParent?: OrchestrationV2ThreadShell["lineage"]["relationshipToParent"];
    readonly worktreePath?: string | null;
    readonly title?: string;
  } = {},
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(id, {}),
  projectId,
  title: input.title ?? id,
  status: input.status ?? "running",
  worktreePath: input.worktreePath ?? null,
  lineage: {
    rootThreadId: callerThreadId,
    parentThreadId: input.parentThreadId ?? null,
    relationshipToParent: input.relationshipToParent ?? null,
  },
});

const makeLayer = (input: {
  readonly workspaceRoot: string;
  readonly callerId?: ThreadId;
  readonly shells: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly projects?: Readonly<Record<string, Project>>;
}) => {
  const callerId = input.callerId ?? callerThreadId;
  const shells = input.shells;
  return McpToolAccess.HandlersLayer.layer(BuildHintHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: `provider:${callerId}`,
          thread: {
            threadId: callerId,
            providerSessionId: `provider:${callerId}`,
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent: false,
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: ((id: ThreadId) =>
            Effect.succeed(shells[id] ?? null)) as never,
          listProjectThreads: () =>
            Effect.succeed(
              Object.values(shells).map((shell) => ({
                id: shell.id,
                projectId: shell.projectId,
                title: shell.title,
                lineage: shell.lineage,
                delegatedFrom: shell.delegatedFrom,
                settledOverride: shell.settledOverride,
                settledAt: shell.settledAt,
                snoozedUntil: shell.snoozedUntil,
                updatedAt: shell.updatedAt,
              })),
            ),
          getProjectThreadRecords: () =>
            Effect.succeed({
              thread: shells[callerThreadId] ?? null,
              runs: [],
              messages: [],
              turnItems: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: [],
              transfers: [],
            } as never),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) => {
            const record = input.projects?.[id];
            if (record !== undefined) return Effect.succeedSome(record);
            return Effect.succeedSome({
              id: projectId,
              title: "Build Hint Project",
              workspaceRoot: input.workspaceRoot,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              faviconPath: null,
              autoPull: false,
              projectIcon: null,
              pinnedAt: null,
              archivedAt: null,
              hasCustomTitle: false,
            });
          },
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            additionalWorkspaceRoots: [],
          }),
        }),
      ),
    ),
  );
};

type ToolName = keyof typeof BuildHintToolkit.tools;

const call = (name: ToolName, params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* BuildHintToolkit;
    const handle = toolkit.handle as unknown as (
      tool: string | number,
      arguments_: Record<string, unknown>,
    ) => Effect.Effect<Stream.Stream<{ readonly result: unknown }>, never>;
    const parts = yield* handle(name, params).pipe(Stream.unwrap, Stream.runCollect);
    return parts.at(-1)?.result as Record<string, unknown> | undefined;
  });

it.effect("ec_build_hint returns another running thread on the same root", () =>
  Effect.scoped(
    Effect.gen(function* () {
    const root = NodePath.resolve("build-hint-shared-root");
    const otherId = ThreadId.make("thread:build-hint-other");
    const shells = {
      [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
      [otherId]: makeShell(otherId, { title: "Other builder", status: "running" }),
    };
    const result = yield* call("ec_build_hint", { path: root }).pipe(
      Effect.provide(makeLayer({ workspaceRoot: root, shells })),
    );
    expect(result?.clear).toBe(false);
    const hints = result?.hints as ReadonlyArray<Record<string, string>>;
    expect(hints).toHaveLength(1);
    expect(hints[0]?.title).toBe("Other builder");
    expect(hints[0]?.status).toBe("running");
    expect(hints[0]?.link).toContain(otherId);
    expect(hints[0]?.root).toBe(root);
    }),
  ),
);

it.effect("ec_build_hint omits threads on a different root", () =>
  Effect.scoped(
    Effect.gen(function* () {
    const root = NodePath.resolve("build-hint-root-a");
    const otherRoot = NodePath.resolve("build-hint-root-b");
    const otherId = ThreadId.make("thread:build-hint-distant");
    const shells = {
      [callerThreadId]: makeShell(callerThreadId),
      [otherId]: makeShell(otherId, { status: "running" }),
    };
    const result = yield* call("ec_build_hint", { path: root }).pipe(
      Effect.provide(
        makeLayer({
          workspaceRoot: otherRoot,
          shells,
          projects: {
            [projectId]: {
              id: projectId,
              title: "Build Hint Project",
              workspaceRoot: otherRoot,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              faviconPath: null,
              autoPull: false,
              projectIcon: null,
              pinnedAt: null,
              archivedAt: null,
              hasCustomTitle: false,
            },
          },
        }),
      ),
    );
    expect(result?.clear).toBe(true);
    expect(result?.hints).toEqual([]);
    }),
  ),
);

it.effect("ec_build_hint excludes the caller's subagent child on the same root", () =>
  Effect.scoped(
    Effect.gen(function* () {
    const root = NodePath.resolve("build-hint-child-root");
    const childId = ThreadId.make("thread:build-hint-child");
    const shells = {
      [callerThreadId]: makeShell(callerThreadId),
      [childId]: makeShell(childId, {
        status: "running",
        parentThreadId: callerThreadId,
        relationshipToParent: "subagent",
      }),
    };
    const result = yield* call("ec_build_hint", { path: root }).pipe(
      Effect.provide(makeLayer({ workspaceRoot: root, shells })),
    );
    expect(result?.clear).toBe(true);
    expect(result?.hints).toEqual([]);
    }),
  ),
);

it.effect("ec_build_hint includes a waiting thread whose checkout contains the build path", () =>
  Effect.scoped(
    Effect.gen(function* () {
    const checkout = NodePath.resolve("build-hint-parent-checkout");
    const buildPath = NodePath.join(checkout, "pkg");
    const waitingId = ThreadId.make("thread:build-hint-waiting");
    const shells = {
      [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
      [waitingId]: makeShell(waitingId, { title: "Waiting peer", status: "waiting" }),
    };
    const result = yield* call("ec_build_hint", { path: buildPath }).pipe(
      Effect.provide(makeLayer({ workspaceRoot: checkout, shells })),
    );
    expect(result?.clear).toBe(false);
    const hints = result?.hints as ReadonlyArray<Record<string, string>>;
    expect(hints).toHaveLength(1);
    expect(hints[0]?.title).toBe("Waiting peer");
    expect(hints[0]?.status).toBe("waiting");
    expect(hints[0]?.root).toBe(checkout);
    const titles = hints.map((hint) => hint.title);
    expect(titles).not.toContain("Caller");
    }),
  ),
);