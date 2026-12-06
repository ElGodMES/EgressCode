import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@egresscode/contracts";
import type { Project } from "@egresscode/contracts";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Tool } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { taskPrompt } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { WorkspaceNativePathIdentity } from "../workspace/handlers.ts";
import * as HostProcess from "@egresscode/shared/HostProcess";

import * as BuildHintHandlers from "./handlers.ts";
import { BuildHintToolkit } from "./tools.ts";

const pathSeparator = HostProcess.Platform.defaultValue() === "win32" ? "\\" : "/";

const testRoot = (name: string): string => `${process.cwd()}${pathSeparator}${name}`;

const joinPath = (...parts: ReadonlyArray<string>): string => parts.join(pathSeparator);

const environmentId = EnvironmentId.make("environment:build-hint");
const callerThreadId = ThreadId.make("thread:build-hint-caller");
const projectId = ProjectId.make("project:build-hint");
const testTimestamp = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");

const makeShell = (
  id: ThreadId,
  input: {
    readonly status?: OrchestrationV2ThreadShell["status"];
    readonly activeRunId?: RunId | null;
    readonly latestRunId?: RunId | null;
    readonly activityRunStatus?: OrchestrationV2ThreadShell["activityRunStatus"];
    readonly blockedOnThreadWait?: boolean;
    readonly pendingRuntimeRequest?: OrchestrationV2ThreadShell["pendingRuntimeRequest"];
    readonly archivedAt?: OrchestrationV2ThreadShell["archivedAt"];
    readonly deletedAt?: OrchestrationV2ThreadShell["deletedAt"];
    readonly parentThreadId?: ThreadId | null;
    readonly relationshipToParent?: OrchestrationV2ThreadShell["lineage"]["relationshipToParent"];
    readonly worktreePath?: string | null;
    readonly title?: string;
  } = {},
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(id, input.activeRunId === undefined ? {} : { activeRunId: input.activeRunId }),
  projectId,
  title: input.title ?? id,
  status: input.status ?? "running",
  latestRunId: input.latestRunId ?? null,
  ...(input.activityRunStatus === undefined ? {} : { activityRunStatus: input.activityRunStatus }),
  ...(input.blockedOnThreadWait === undefined
    ? {}
    : { blockedOnThreadWait: input.blockedOnThreadWait }),
  pendingRuntimeRequest: input.pendingRuntimeRequest ?? null,
  archivedAt: input.archivedAt ?? null,
  deletedAt: input.deletedAt ?? null,
  worktreePath: input.worktreePath ?? null,
  lineage: {
    rootThreadId: callerThreadId,
    parentThreadId: input.parentThreadId ?? null,
    relationshipToParent: input.relationshipToParent ?? null,
  },
});

const makeRun = (
  id: RunId,
  ordinal: number,
  status: OrchestrationV2Run["status"] = "running",
  extra: Partial<OrchestrationV2Run> = {},
): Partial<OrchestrationV2Run> => ({ id, ordinal, status, ...extra });

const fileChangeItem = (
  runId: RunId,
  ordinal: number,
  fileName: string,
): Partial<OrchestrationV2TurnItem> => ({
  type: "file_change",
  runId,
  ordinal,
  status: "completed",
  fileName,
});

const dynamicToolItem = (
  runId: RunId,
  ordinal: number,
  toolName: string,
  input: unknown,
  status: OrchestrationV2TurnItem["status"] = "completed",
): Partial<OrchestrationV2TurnItem> => ({
  type: "dynamic_tool",
  runId,
  ordinal,
  status,
  toolName,
  input,
});

const commandItem = (
  runId: RunId,
  ordinal: number,
  input: string,
  status: OrchestrationV2TurnItem["status"] = "running",
): Partial<OrchestrationV2TurnItem> => ({
  type: "command_execution",
  runId,
  ordinal,
  status,
  input,
});

const buildHintCallItem = (
  runId: RunId,
  ordinal: number,
  path: string,
  files: ReadonlyArray<string>,
) => dynamicToolItem(runId, ordinal, "mcp__eccode__ec_build_hint", { path, files });

const hsToolsFiles = ["tools/src", "tools/Cargo.toml", "target/release/print_report.exe"];
const sampleToolDataFiles = ["tools/sample-tool", "target/release/sample-tool.exe"];

interface ThreadRecords {
  readonly runs: ReadonlyArray<Partial<OrchestrationV2Run>>;
  readonly turnItems: ReadonlyArray<Partial<OrchestrationV2TurnItem>>;
}

type SubagentLineageStub = Pick<OrchestrationV2Subagent, "origin" | "childThreadId" | "prompt">;

const makeLayer = (input: {
  readonly workspaceRoot: string;
  readonly additionalWorkspaceRoots?: ReadonlyArray<string>;
  readonly nativePathIdentity?: (candidatePath: string) => string | undefined;
  readonly projectMissing?: boolean;
  readonly callerId?: ThreadId;
  readonly subagent?: boolean;
  readonly shells: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly records?: Readonly<Record<string, ThreadRecords>>;
  readonly projects?: Readonly<Record<string, Project>>;
  readonly configLayer?: Layer.Layer<ServerConfig.ServerConfig>;
  readonly subagentsByThread?: Readonly<Record<string, ReadonlyArray<SubagentLineageStub>>>;
}) => {
  const callerId = input.callerId ?? callerThreadId;
  const shells = input.shells;
  const derivedSubagents: Record<string, SubagentLineageStub[]> = {};
  for (const shell of Object.values(shells)) {
    if (
      shell.lineage.relationshipToParent === "subagent" &&
      shell.lineage.parentThreadId !== null
    ) {
      (derivedSubagents[shell.lineage.parentThreadId] ??= []).push({
        origin: "app_owned",
        childThreadId: shell.id,
        prompt: taskPrompt({ task: "Work", role: "implementation" }),
      });
    }
  }
  const effectiveSubagents = input.subagentsByThread ?? derivedSubagents;
  return McpToolAccess.HandlersLayer.layer(BuildHintHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        ...(input.configLayer === undefined ? [] : [input.configLayer]),
        ...(input.nativePathIdentity === undefined
          ? []
          : [Layer.succeed(WorkspaceNativePathIdentity, input.nativePathIdentity)]),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: `provider:${callerId}`,
          thread: {
            threadId: callerId,
            providerSessionId: `provider:${callerId}`,
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent: input.subagent ?? false,
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: ((id: ThreadId) => Effect.succeed(shells[id] ?? null)) as never,
          getThreadRecords: ((id: ThreadId) => {
            const shell = shells[id];
            return shell === undefined
              ? Effect.fail(
                  new ThreadManagement.ThreadManagementThreadNotFoundError({
                    projectId,
                    threadId: id,
                  }),
                )
              : Effect.succeed({
                  thread: idleThreadProjection(shell).thread,
                  subagents: (effectiveSubagents[id] ?? []).map((entry, index) => ({
                    id: NodeId.make(`subagent:${id}:${index}`),
                    threadId: id,
                    runId: null,
                    parentNodeId: NodeId.make(`node:${id}`),
                    origin: entry.origin,
                    createdBy: "agent" as const,
                    driver: "codex" as const,
                    providerInstanceId: shell.providerInstanceId,
                    providerThreadId: null,
                    childThreadId: entry.childThreadId,
                    nativeTaskRef: null,
                    prompt: entry.prompt,
                    title: null,
                    model: null,
                    status: "running" as const,
                    result: null,
                    startedAt: null,
                    completedAt: null,
                    updatedAt: shell.updatedAt,
                    promptOmitted: false,
                    resultOmitted: false,
                  })),
                });
          }) as never,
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
          getProjectThreadRecords: ((recordInput: { threadId: ThreadId }) =>
            Effect.succeed({
              thread: shells[recordInput.threadId] ?? null,
              runs: input.records?.[recordInput.threadId]?.runs ?? [],
              messages: [],
              turnItems: input.records?.[recordInput.threadId]?.turnItems ?? [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              checkpoints: [],
              pendingRequests: [],
              subagents: [],
              transfers: [],
            })) as never,
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) => {
            if (input.projectMissing) return Effect.succeedNone;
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
            });
          },
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            additionalWorkspaceRoots: input.additionalWorkspaceRoots ?? [],
          }),
        }),
      ),
    ),
  );
};

type ToolName = keyof typeof BuildHintToolkit.tools;
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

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

const expectCallFailure = (name: ToolName, params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* BuildHintToolkit;
    const handle = toolkit.handle as unknown as (
      tool: string | number,
      arguments_: Record<string, unknown>,
    ) => Effect.Effect<
      Stream.Stream<
        { readonly isFailure?: boolean; readonly result: unknown },
        OrchestratorMcpFailure
      >,
      OrchestratorMcpFailure
    >;
    const exit = yield* Effect.exit(handle(name, params).pipe(Stream.unwrap, Stream.runCollect));
    if (Exit.isFailure(exit)) {
      const squashed = Cause.squash(exit.cause);
      expect(isOrchestratorMcpFailure(squashed)).toBe(true);
      return squashed as OrchestratorMcpFailure;
    }
    const last = exit.value.at(-1);
    expect(last?.isFailure).toBe(true);
    expect(isOrchestratorMcpFailure(last?.result)).toBe(true);
    return last!.result as OrchestratorMcpFailure;
  });

it.effect("ec_build_hint is clear when a running thread shares only the folder", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-shared-root");
      const otherId = ThreadId.make("thread:build-hint-other");
      const otherRunId = RunId.make("run:build-hint-other");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        [otherId]: makeShell(otherId, {
          title: "Other builder",
          status: "running",
          activeRunId: otherRunId,
          latestRunId: otherRunId,
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [otherId]: { runs: [makeRun(otherRunId, 1)], turnItems: [] },
            },
          }),
        ),
      );
      expect(result?.clear).toBe(true);
      expect(result?.hints).toEqual([]);
    }),
  ),
);

it.effect("ec_build_hint omits threads on a different root", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-root-a");
      const otherRoot = testRoot("build-hint-root-b");
      const otherId = ThreadId.make("thread:build-hint-distant");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId),
        [otherId]: makeShell(otherId, { status: "running" }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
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

it.effect("ec_build_hint excludes the caller's subagent child with the identical output", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-child-root");
      const childId = ThreadId.make("thread:build-hint-child");
      const childRunId = RunId.make("run:build-hint-child");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId),
        [childId]: makeShell(childId, {
          status: "running",
          activeRunId: childRunId,
          latestRunId: childRunId,
          parentThreadId: callerThreadId,
          relationshipToParent: "subagent",
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [childId]: {
                runs: [makeRun(childRunId, 1)],
                turnItems: [
                  fileChangeItem(childRunId, 1, joinPath(root, "target/release/print_report.exe")),
                ],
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

it.effect("ec_build_hint is clear for a waiting thread in the checkout with no shared file", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const checkout = testRoot("build-hint-parent-checkout");
      const buildPath = joinPath(checkout, "pkg");
      const waitingId = ThreadId.make("thread:build-hint-waiting");
      const waitingRunId = RunId.make("run:build-hint-waiting");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        [waitingId]: makeShell(waitingId, {
          title: "Waiting peer",
          status: "waiting",
          activeRunId: null,
          latestRunId: waitingRunId,
        }),
      };
      const result = yield* call("ec_build_hint", { path: buildPath, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: checkout,
            shells,
            records: {
              [waitingId]: {
                runs: [makeRun(waitingRunId, 1, "waiting")],
                turnItems: [fileChangeItem(waitingRunId, 1, joinPath(checkout, "README.md"))],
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

it.effect.each([
  {
    name: "a read under a declared source folder",
    turnItems: (root: string, runId: RunId) => [
      dynamicToolItem(runId, 1, "read", {
        file_path: joinPath(root, "tools/src/main.rs"),
      }),
    ],
  },
  {
    name: "a write to the declared output",
    turnItems: (root: string, runId: RunId) => [
      fileChangeItem(runId, 1, joinPath(root, "target/release/print_report.exe")),
    ],
  },
  {
    name: "an active build of the same package and output",
    turnItems: (root: string, runId: RunId) => [
      buildHintCallItem(runId, 1, root, hsToolsFiles),
      commandItem(runId, 2, "cargo build -p hs-tools"),
    ],
  },
])("ec_build_hint returns the peer on %s", ({ turnItems }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-file-overlap");
      const peerId = ThreadId.make("thread:build-hint-peer");
      const peerRunId = RunId.make("run:build-hint-peer");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        [peerId]: makeShell(peerId, {
          title: "Peer builder",
          status: "running",
          activeRunId: peerRunId,
          latestRunId: peerRunId,
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [peerId]: { runs: [makeRun(peerRunId, 1)], turnItems: turnItems(root, peerRunId) },
            },
          }),
        ),
      );
      expect(result?.clear).toBe(false);
      const hints = result?.hints as ReadonlyArray<Record<string, string>>;
      expect(hints).toHaveLength(1);
      expect(hints[0]?.title).toBe("Peer builder");
      expect(hints[0]?.link).toContain(peerId);
    }),
  ),
);

it.effect("ec_build_hint is clear for a sibling package with distinct sources and output", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-sibling-root");
      const peerId = ThreadId.make("thread:build-hint-hstools");
      const peerRunId = RunId.make("run:build-hint-hstools");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        [peerId]: makeShell(peerId, {
          title: "hs-tools builder",
          status: "running",
          activeRunId: peerRunId,
          latestRunId: peerRunId,
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: sampleToolDataFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [peerId]: {
                runs: [makeRun(peerRunId, 1)],
                turnItems: [
                  buildHintCallItem(peerRunId, 1, root, hsToolsFiles),
                  commandItem(peerRunId, 2, "cargo build -p hs-tools"),
                ],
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

it.effect("ec_build_hint is clear when the overlap belongs to a previous run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-prior-run");
      const peerId = ThreadId.make("thread:build-hint-prior");
      const priorRunId = RunId.make("run:build-hint-prior-1");
      const liveRunId = RunId.make("run:build-hint-prior-2");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        [peerId]: makeShell(peerId, {
          title: "Peer",
          status: "running",
          activeRunId: liveRunId,
          latestRunId: liveRunId,
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [peerId]: {
                runs: [makeRun(priorRunId, 1, "completed"), makeRun(liveRunId, 2, "running")],
                turnItems: [
                  fileChangeItem(priorRunId, 1, joinPath(root, "target/release/print_report.exe")),
                ],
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

it.effect("ec_build_hint is clear for a live parent on the same root with unrelated work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-parent-root");
      const parentId = ThreadId.make("thread:build-hint-parent");
      const parentRunId = RunId.make("run:build-hint-parent");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, {
          title: "Caller",
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        }),
        [parentId]: makeShell(parentId, {
          title: "Parent",
          status: "running",
          activeRunId: parentRunId,
          latestRunId: parentRunId,
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [parentId]: {
                runs: [makeRun(parentRunId, 1)],
                turnItems: [
                  fileChangeItem(parentRunId, 1, joinPath(root, "README.md")),
                  commandItem(parentRunId, 2, "vp test run evals/mcp-tool-use"),
                ],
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

it.effect("ec_build_hint is clear when a peer only ran the preflight check", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-preflight-only");
      const peerId = ThreadId.make("thread:build-hint-preflight");
      const peerRunId = RunId.make("run:build-hint-preflight");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        [peerId]: makeShell(peerId, {
          title: "Peer",
          status: "running",
          activeRunId: peerRunId,
          latestRunId: peerRunId,
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [peerId]: {
                runs: [makeRun(peerRunId, 1)],
                turnItems: [buildHintCallItem(peerRunId, 1, root, hsToolsFiles)],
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

it.effect(
  "ec_build_hint clears while a peer with overlapping files is paused and hints after resume",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = testRoot("build-hint-paused-resume");
        const peerId = ThreadId.make("thread:build-hint-paused");
        const peerRunId = RunId.make("run:build-hint-paused");
        const overlappingItems = [
          fileChangeItem(peerRunId, 1, joinPath(root, "target/release/print_report.exe")),
          buildHintCallItem(peerRunId, 2, root, hsToolsFiles),
          commandItem(peerRunId, 3, "cargo build -p hs-tools", "running"),
        ];

        const pausedCases: ReadonlyArray<{
          readonly shell: OrchestrationV2ThreadShell;
          readonly runStatus: OrchestrationV2Run["status"];
        }> = [
          {
            shell: makeShell(peerId, {
              title: "Paused peer",
              status: "waiting",
              activeRunId: null,
              latestRunId: peerRunId,
              activityRunStatus: "waiting",
            }),
            runStatus: "waiting",
          },
          {
            shell: makeShell(peerId, {
              title: "Paused peer",
              status: "running",
              activeRunId: peerRunId,
              latestRunId: peerRunId,
              blockedOnThreadWait: true,
            }),
            runStatus: "running",
          },
          {
            shell: makeShell(peerId, {
              title: "Paused peer",
              status: "running",
              activeRunId: peerRunId,
              latestRunId: peerRunId,
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make("req:build-hint-approval"),
                kind: "command",
                createdAt: testTimestamp,
                blocking: true,
              },
            }),
            runStatus: "running",
          },
          {
            shell: makeShell(peerId, {
              title: "Paused peer",
              status: "running",
              activeRunId: peerRunId,
              latestRunId: peerRunId,
            }),
            runStatus: "waiting",
          },
        ];

        for (const paused of pausedCases) {
          const pausedResult = yield* call("ec_build_hint", {
            path: root,
            files: hsToolsFiles,
          }).pipe(
            Effect.provide(
              makeLayer({
                workspaceRoot: root,
                shells: {
                  [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
                  [peerId]: paused.shell,
                },
                records: {
                  [peerId]: {
                    runs: [makeRun(peerRunId, 1, paused.runStatus)],
                    turnItems: overlappingItems,
                  },
                },
              }),
            ),
          );
          expect(pausedResult?.clear).toBe(true);
          expect(pausedResult?.hints).toEqual([]);
        }

        const resumedResult = yield* call("ec_build_hint", {
          path: root,
          files: hsToolsFiles,
        }).pipe(
          Effect.provide(
            makeLayer({
              workspaceRoot: root,
              shells: {
                [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
                [peerId]: makeShell(peerId, {
                  title: "Paused peer",
                  status: "running",
                  activeRunId: peerRunId,
                  latestRunId: peerRunId,
                  blockedOnThreadWait: false,
                  pendingRuntimeRequest: null,
                }),
              },
              records: {
                [peerId]: {
                  runs: [makeRun(peerRunId, 1, "running")],
                  turnItems: overlappingItems,
                },
              },
            }),
          ),
        );
        expect(resumedResult?.clear).toBe(false);
        const hints = resumedResult?.hints as ReadonlyArray<Record<string, string>>;
        expect(hints).toHaveLength(1);
        expect(hints[0]?.title).toBe("Paused peer");
        expect(hints[0]?.link).toContain(peerId);
      }),
    ),
);

it.effect(
  "ec_build_hint requires a running command after a build declaration and ignores pending or waiting commands",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = testRoot("build-hint-command-status");
        const peerId = ThreadId.make("thread:build-hint-cmd");
        const peerRunId = RunId.make("run:build-hint-cmd");
        const shells = {
          [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
          [peerId]: makeShell(peerId, {
            title: "Command peer",
            status: "running",
            activeRunId: peerRunId,
            latestRunId: peerRunId,
          }),
        };

        for (const nonRunningStatus of ["pending", "waiting"] as const) {
          const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
            Effect.provide(
              makeLayer({
                workspaceRoot: root,
                shells,
                records: {
                  [peerId]: {
                    runs: [makeRun(peerRunId, 1, "running")],
                    turnItems: [
                      buildHintCallItem(peerRunId, 1, root, hsToolsFiles),
                      commandItem(peerRunId, 2, "cargo build -p hs-tools", nonRunningStatus),
                    ],
                  },
                },
              }),
            ),
          );
          expect(result?.clear).toBe(true);
          expect(result?.hints).toEqual([]);
        }

        const runningResult = yield* call("ec_build_hint", {
          path: root,
          files: hsToolsFiles,
        }).pipe(
          Effect.provide(
            makeLayer({
              workspaceRoot: root,
              shells,
              records: {
                [peerId]: {
                  runs: [makeRun(peerRunId, 1, "running")],
                  turnItems: [
                    buildHintCallItem(peerRunId, 1, root, hsToolsFiles),
                    commandItem(peerRunId, 2, "cargo build -p hs-tools", "running"),
                  ],
                },
              },
            }),
          ),
        );
        expect(runningResult?.clear).toBe(false);
        const hints = runningResult?.hints as ReadonlyArray<Record<string, string>>;
        expect(hints).toHaveLength(1);
        expect(hints[0]?.link).toContain(peerId);
      }),
    ),
);

it.effect("ec_build_hint ignores archived and deleted threads with overlapping files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-archived-deleted");
      const archivedId = ThreadId.make("thread:build-hint-archived");
      const archivedRunId = RunId.make("run:build-hint-archived");
      const deletedId = ThreadId.make("thread:build-hint-deleted");
      const deletedRunId = RunId.make("run:build-hint-deleted");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        [archivedId]: makeShell(archivedId, {
          title: "Archived builder",
          status: "running",
          activeRunId: archivedRunId,
          latestRunId: archivedRunId,
          archivedAt: testTimestamp,
        }),
        [deletedId]: makeShell(deletedId, {
          title: "Deleted builder",
          status: "running",
          activeRunId: deletedRunId,
          latestRunId: deletedRunId,
          deletedAt: testTimestamp,
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [archivedId]: {
                runs: [makeRun(archivedRunId, 1, "running")],
                turnItems: [
                  fileChangeItem(
                    archivedRunId,
                    1,
                    joinPath(root, "target/release/print_report.exe"),
                  ),
                ],
              },
              [deletedId]: {
                runs: [makeRun(deletedRunId, 1, "running")],
                turnItems: [
                  fileChangeItem(
                    deletedRunId,
                    1,
                    joinPath(root, "target/release/print_report.exe"),
                  ),
                ],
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

it.effect.each(["completed", "failed", "interrupted", "cancelled", "rolled_back"] as const)(
  "ec_build_hint is clear for a %s run even when its command item is stuck running",
  (terminalStatus) =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = testRoot(`build-hint-terminal-${terminalStatus}`);
        const peerId = ThreadId.make(`thread:build-hint-${terminalStatus}`);
        const peerRunId = RunId.make(`run:build-hint-${terminalStatus}`);
        const turnItems = [
          fileChangeItem(peerRunId, 1, joinPath(root, "target/release/print_report.exe")),
          buildHintCallItem(peerRunId, 2, root, hsToolsFiles),
          commandItem(peerRunId, 3, "cargo build -p hs-tools", "running"),
        ];

        for (const shell of [
          makeShell(peerId, {
            title: "Terminal peer",
            status: terminalStatus,
            activeRunId: null,
            latestRunId: peerRunId,
          }),
          makeShell(peerId, {
            title: "Stale shell peer",
            status: "running",
            activeRunId: peerRunId,
            latestRunId: peerRunId,
          }),
        ]) {
          const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
            Effect.provide(
              makeLayer({
                workspaceRoot: root,
                shells: {
                  [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
                  [peerId]: shell,
                },
                records: {
                  [peerId]: {
                    runs: [makeRun(peerRunId, 1, terminalStatus)],
                    turnItems,
                  },
                },
              }),
            ),
          );
          expect(result?.clear).toBe(true);
          expect(result?.hints).toEqual([]);
        }
      }),
    ),
);

it.effect("ec_build_hint is clear for an idle thread even when stale run records exist", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = testRoot("build-hint-idle-peer");
      const idleId = ThreadId.make("thread:build-hint-idle");
      const staleRunId = RunId.make("run:build-hint-idle-stale");
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        [idleId]: makeShell(idleId, {
          title: "Idle peer",
          status: "idle",
          activeRunId: null,
          latestRunId: null,
        }),
      };
      const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot: root,
            shells,
            records: {
              [idleId]: {
                runs: [makeRun(staleRunId, 1, "running")],
                turnItems: [
                  fileChangeItem(staleRunId, 1, joinPath(root, "target/release/print_report.exe")),
                ],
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

it.effect(
  "ec_build_hint never admits a superseded older run that still looks running while preserving queued follow-ups",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = testRoot("build-hint-superseded-run");
        const peerId = ThreadId.make("thread:build-hint-superseded");
        const olderRunId = RunId.make("run:build-hint-superseded-1");
        const currentRunId = RunId.make("run:build-hint-superseded-2");
        const olderOverlapItems = [
          fileChangeItem(olderRunId, 1, joinPath(root, "target/release/print_report.exe")),
          buildHintCallItem(olderRunId, 2, root, hsToolsFiles),
          commandItem(olderRunId, 3, "cargo build -p hs-tools", "running"),
        ];

        const supersededCases: ReadonlyArray<{
          readonly shell: OrchestrationV2ThreadShell;
          readonly runs: ReadonlyArray<Partial<OrchestrationV2Run>>;
        }> = [
          {
            shell: makeShell(peerId, {
              title: "Peer",
              status: "running",
              activeRunId: currentRunId,
              latestRunId: currentRunId,
            }),
            runs: [makeRun(olderRunId, 1, "running"), makeRun(currentRunId, 2, "running")],
          },
          {
            shell: makeShell(peerId, {
              title: "Peer",
              status: "running",
              activeRunId: olderRunId,
              latestRunId: currentRunId,
            }),
            runs: [makeRun(olderRunId, 1, "running"), makeRun(currentRunId, 2, "failed")],
          },
          {
            shell: makeShell(peerId, {
              title: "Peer",
              status: "running",
              activeRunId: olderRunId,
              latestRunId: null,
            }),
            runs: [makeRun(olderRunId, 1, "running"), makeRun(currentRunId, 2, "completed")],
          },
        ];

        for (const scenario of supersededCases) {
          const result = yield* call("ec_build_hint", { path: root, files: hsToolsFiles }).pipe(
            Effect.provide(
              makeLayer({
                workspaceRoot: root,
                shells: {
                  [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
                  [peerId]: scenario.shell,
                },
                records: {
                  [peerId]: {
                    runs: scenario.runs,
                    turnItems: olderOverlapItems,
                  },
                },
              }),
            ),
          );
          expect(result?.clear).toBe(true);
          expect(result?.hints).toEqual([]);
        }

        // A queued follow-up turn does not supersede the currently executing run.
        const queuedFollowUpResult = yield* call("ec_build_hint", {
          path: root,
          files: hsToolsFiles,
        }).pipe(
          Effect.provide(
            makeLayer({
              workspaceRoot: root,
              shells: {
                [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
                [peerId]: makeShell(peerId, {
                  title: "Peer with queued follow-up",
                  status: "queued",
                  activeRunId: olderRunId,
                  latestRunId: currentRunId,
                }),
              },
              records: {
                [peerId]: {
                  runs: [makeRun(olderRunId, 1, "running"), makeRun(currentRunId, 2, "queued")],
                  turnItems: olderOverlapItems,
                },
              },
            }),
          ),
        );
        expect(queuedFollowUpResult?.clear).toBe(false);
        const hints = queuedFollowUpResult?.hints as ReadonlyArray<Record<string, string>>;
        expect(hints).toHaveLength(1);
        expect(hints[0]?.link).toContain(peerId);
      }),
    ),
);

it.effect(
  "ec_build_hint supports opt-in reserve/check/release, keeps Tool.Readonly true, rejects overlapping block reservations, and denies reserve/release to planner, inspector, and reviewer",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        expect(
          Context.getOrUndefined(BuildHintToolkit.tools.ec_build_hint.annotations, Tool.Readonly),
        ).toBe(true);

        const root = testRoot("build-hint-reservations");
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-build-hint-res-" }),
          ),
        );
        const teamId = callerThreadId;
        const coderAId = ThreadId.make("thread:build-hint-coder-a");
        const coderBId = ThreadId.make("thread:build-hint-coder-b");
        const plannerId = ThreadId.make("thread:build-hint-planner");
        const inspectorId = ThreadId.make("thread:build-hint-inspector");
        const reviewerId = ThreadId.make("thread:build-hint-reviewer");
        const testEngineerId = ThreadId.make("thread:build-hint-test-engineer");

        const shells: Record<string, OrchestrationV2ThreadShell> = {
          [reviewerId]: makeShell(reviewerId, {
            title: "Reviewer",
            parentThreadId: teamId,
            relationshipToParent: "subagent",
          }),
          [testEngineerId]: makeShell(testEngineerId, {
            title: "Test Engineer",
            parentThreadId: teamId,
            relationshipToParent: "subagent",
          }),
          [teamId]: makeShell(teamId, { title: "Orchestrator" }),
          [coderAId]: makeShell(coderAId, {
            title: "Coder A",
            parentThreadId: teamId,
            relationshipToParent: "subagent",
          }),
          [coderBId]: makeShell(coderBId, {
            title: "Coder B",
            parentThreadId: teamId,
            relationshipToParent: "subagent",
          }),
          [plannerId]: makeShell(plannerId, {
            title: "Planner",
            parentThreadId: teamId,
            relationshipToParent: "subagent",
          }),
          [inspectorId]: makeShell(inspectorId, {
            title: "Inspector",
            parentThreadId: teamId,
            relationshipToParent: "subagent",
          }),
        };

        const subagentsByThread: Record<string, ReadonlyArray<SubagentLineageStub>> = {
          [teamId]: [
            {
              origin: "app_owned",
              childThreadId: coderAId,
              prompt: taskPrompt({ task: "Implement A", role: "implementation" }),
            },
            {
              origin: "app_owned",
              childThreadId: coderBId,
              prompt: taskPrompt({ task: "Implement B", role: "implementation" }),
            },
            {
              origin: "app_owned",
              childThreadId: plannerId,
              prompt: taskPrompt({ task: "Plan wave", role: "planner" }),
            },
            {
              origin: "app_owned",
              childThreadId: inspectorId,
              prompt: taskPrompt({ task: "Inspect tree", role: "inspector" }),
            },
            {
              origin: "app_owned",
              childThreadId: reviewerId,
              prompt: taskPrompt({ task: "Review the diff", role: "review" }),
            },
            {
              origin: "app_owned",
              childThreadId: testEngineerId,
              prompt: taskPrompt({ task: "Write the tests", role: "test" }),
            },
          ],
        };

        const forCaller = (callerId: ThreadId, subagent = callerId !== teamId) =>
          makeLayer({
            workspaceRoot: root,
            callerId,
            subagent,
            shells,
            configLayer,
            subagentsByThread,
          });

        yield* TestClock.adjust(Duration.millis(Date.UTC(2026, 10, 18, 18, 0, 0)));

        const reservedA = yield* call("ec_build_hint", {
          action: "reserve",
          path: root,
          files: ["src/auth", "src/shared.ts"],
          mode: "block",
          ttlMinutes: 15,
          checklistItemId: "p3-4",
        }).pipe(Effect.provide(forCaller(coderAId)));
        expect(reservedA?.clear).toBe(true);
        const reservationA = reservedA?.reservation as Record<string, unknown>;
        expect(reservationA?.ownerThreadId).toBe(coderAId);
        expect(reservationA?.ownerLabel).toBe("Coder A");
        expect(reservationA?.mode).toBe("block");
        expect(reservationA?.checklistItemId).toBe("p3-4");

        // Self-check by Coder A and parent Orchestrator check exclude Coder A's reservation.
        const selfCheckA = yield* call("ec_build_hint", {
          action: "check",
          path: root,
          files: ["src/auth/login.ts"],
        }).pipe(Effect.provide(forCaller(coderAId)));
        expect(selfCheckA?.clear).toBe(true);
        expect(selfCheckA?.reservations).toEqual([]);

        const parentCheck = yield* call("ec_build_hint", {
          path: root,
          files: ["src/auth/login.ts"],
        }).pipe(Effect.provide(forCaller(teamId)));
        expect(parentCheck?.clear).toBe(true);

        // Sibling Coder B and Planner see Coder A's reservation on check.
        const siblingCheckB = yield* call("ec_build_hint", {
          path: root,
          files: ["src/auth/login.ts"],
        }).pipe(Effect.provide(forCaller(coderBId)));
        expect(siblingCheckB?.clear).toBe(false);
        expect(
          (siblingCheckB?.reservations as ReadonlyArray<Record<string, unknown>>)?.[0]?.id,
        ).toBe(reservationA?.id);

        // Under the default warn policy a second block reservation would lock both owners out.
        const siblingBlock = yield* expectCallFailure("ec_build_hint", {
          action: "reserve",
          path: root,
          files: ["src/auth/login.ts"],
          mode: "block",
        }).pipe(Effect.provide(forCaller(coderBId)));
        expect(siblingBlock.code).toBe("invalid_request");
        expect(siblingBlock.message).toContain("reservation_conflict");
        expect(siblingBlock.message).toContain(String(reservationA?.id));

        const siblingWarn = yield* call("ec_build_hint", {
          action: "reserve",
          path: root,
          files: ["src/auth/login.ts"],
        }).pipe(Effect.provide(forCaller(coderBId)));
        expect((siblingWarn?.reservation as Record<string, unknown>)?.mode).toBe("warn");
        expect(
          (siblingWarn?.reservations as ReadonlyArray<Record<string, unknown>>)?.map(
            (reservation) => reservation.id,
          ),
        ).toEqual([reservationA?.id]);

        const plannerCheck = yield* call("ec_build_hint", {
          action: "check",
          path: root,
          files: ["src/auth/login.ts"],
        }).pipe(Effect.provide(forCaller(plannerId)));
        expect(plannerCheck?.clear).toBe(false);
        expect(
          (plannerCheck?.reservations as ReadonlyArray<Record<string, unknown>>)?.[0]?.id,
        ).toBe(reservationA?.id);

        // A test engineer writes tests, so it may reserve and release its own files.
        const testEngineerReserve = yield* call("ec_build_hint", {
          action: "reserve",
          path: root,
          files: ["src/auth.test.ts"],
        }).pipe(Effect.provide(forCaller(testEngineerId)));
        const testEngineerReservation = testEngineerReserve?.reservation as Record<string, unknown>;
        expect(testEngineerReservation?.ownerThreadId).toBe(testEngineerId);
        const testEngineerRelease = yield* call("ec_build_hint", {
          action: "release",
          reservationId: testEngineerReservation?.id,
        }).pipe(Effect.provide(forCaller(testEngineerId)));
        expect(testEngineerRelease?.released).toBe(true);

        // Planner, Inspector, and Reviewer are denied reserve and release with capability_denied.
        for (const restrictedId of [plannerId, inspectorId, reviewerId] as const) {
          const reserveDenied = yield* expectCallFailure("ec_build_hint", {
            action: "reserve",
            path: root,
            files: ["src/plan.ts"],
          }).pipe(Effect.provide(forCaller(restrictedId)));
          expect(reserveDenied.code).toBe("capability_denied");

          const releaseDenied = yield* expectCallFailure("ec_build_hint", {
            action: "release",
            reservationId: reservationA?.id,
          }).pipe(Effect.provide(forCaller(restrictedId)));
          expect(releaseDenied.code).toBe("capability_denied");
        }

        // Sibling Coder B cannot release Coder A's reservation, while Orchestrator can.
        const siblingReleaseFailure = yield* expectCallFailure("ec_build_hint", {
          action: "release",
          reservationId: reservationA?.id,
        }).pipe(Effect.provide(forCaller(coderBId)));
        expect(siblingReleaseFailure.code).toBe("capability_denied");

        const orchestratorRelease = yield* call("ec_build_hint", {
          action: "release",
          reservationId: reservationA?.id,
        }).pipe(Effect.provide(forCaller(teamId)));
        expect(orchestratorRelease?.released).toBe(true);

        const afterRelease = yield* call("ec_build_hint", {
          path: root,
          files: ["src/auth/login.ts"],
        }).pipe(Effect.provide(forCaller(coderBId)));
        expect(afterRelease?.clear).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

const resolveTestMappedDrive = (candidatePath: string): string | undefined => {
  const lower = candidatePath.toLowerCase();
  if (lower === "z:\\web") return "\\\\server\\Share\\Project\\Web";
  if (lower.startsWith("z:\\web\\")) {
    return `\\\\server\\Share\\Project\\Web\\${candidatePath.slice("z:\\web\\".length)}`;
  }
  return undefined;
};

it.effect(
  "ec_build_hint returns distinct invalid_request diagnostics for omitted path, relative files, outside-root files, and non-absolute path",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const rustRoot = "C:\\WorkspaceApi";
        const webRoot = "\\\\server\\Share\\Project\\Web";
        const shells = {
          [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
        };
        const withRoots = makeLayer({
          workspaceRoot: rustRoot,
          additionalWorkspaceRoots: [webRoot],
          shells,
        });
        const withoutRoots = makeLayer({
          workspaceRoot: rustRoot,
          projectMissing: true,
          shells,
        });

        for (const omitted of [{}, { path: "" }, { path: "   " }] as const) {
          const missingAll = yield* expectCallFailure("ec_build_hint", omitted).pipe(
            Effect.provide(withRoots),
          );
          expect(missingAll.code).toBe("invalid_request");
          expect(missingAll.message).toBe(
            "Missing required 'path' folder argument. Pass an absolute folder in 'path' and at least one entry in 'files'.",
          );
        }

        const relWithRoots = yield* expectCallFailure("ec_build_hint", {
          files: ["tools/src"],
        }).pipe(Effect.provide(withRoots));
        expect(relWithRoots.code).toBe("invalid_request");
        expect(relWithRoots.message).toBe(
          "Missing required 'path' folder argument for relative 'files' entries. Pass one workspace root in 'path' per call (known roots: 'C:\\WorkspaceApi', '\\\\server\\Share\\Project\\Web').",
        );

        const relWithoutRoots = yield* expectCallFailure("ec_build_hint", {
          files: ["tools\\src"],
        }).pipe(Effect.provide(withoutRoots));
        expect(relWithoutRoots.code).toBe("invalid_request");
        expect(relWithoutRoots.message).toBe(
          "Missing required 'path' folder argument for relative 'files' entries. Pass an absolute workspace root folder in 'path'.",
        );

        const outsideWithRoots = yield* expectCallFailure("ec_build_hint", {
          files: ["C:/OtherRepo/src/main.rs"],
        }).pipe(Effect.provide(withRoots));
        expect(outsideWithRoots.code).toBe("invalid_request");
        expect(outsideWithRoots.message).toBe(
          "Missing required 'path' folder argument: 'files' is outside known workspace roots ('C:\\WorkspaceApi', '\\\\server\\Share\\Project\\Web'). Pass an explicit absolute folder in 'path' per root.",
        );

        const escapingWithRoots = yield* expectCallFailure("ec_build_hint", {
          files: ["C:/WorkspaceApi/../Outside/main.rs"],
        }).pipe(Effect.provide(withRoots));
        expect(escapingWithRoots.code).toBe("invalid_request");
        expect(escapingWithRoots.message).toBe(
          "Missing required 'path' folder argument: 'files' is outside known workspace roots ('C:\\WorkspaceApi', '\\\\server\\Share\\Project\\Web'). Pass an explicit absolute folder in 'path' per root.",
        );

        const outsideWithoutRoots = yield* expectCallFailure("ec_build_hint", {
          files: ["C:/OtherRepo/src/main.rs"],
        }).pipe(Effect.provide(withoutRoots));
        expect(outsideWithoutRoots.code).toBe("invalid_request");
        expect(outsideWithoutRoots.message).toBe(
          "Missing required 'path' folder argument. Pass an explicit absolute folder in 'path'.",
        );

        for (const badPath of ["tools/src", "tools\\src", "~/repo", "C:", "C:foo"] as const) {
          const failure = yield* expectCallFailure("ec_build_hint", {
            path: badPath,
            files: ["src/lib.rs"],
          }).pipe(Effect.provide(withRoots));
          expect(failure.code).toBe("invalid_request");
          expect(failure.message).toBe(
            `Build hint 'path' must be an absolute folder path (got '${badPath}').`,
          );
        }

        const missingFilesWithExplicitPath = yield* expectCallFailure("ec_build_hint", {
          path: rustRoot,
        }).pipe(Effect.provide(withRoots));
        expect(missingFilesWithExplicitPath.code).toBe("invalid_request");
        expect(missingFilesWithExplicitPath.message).toBe("Pass at least one entry in 'files'.");

        const tildeFile = yield* expectCallFailure("ec_build_hint", {
          files: ["~/secret.rs"],
        }).pipe(Effect.provide(withRoots));
        expect(tildeFile.code).toBe("invalid_request");
        expect(tildeFile.message).toBe("Build hint files must be file or folder paths.");

        const nulFile = yield* expectCallFailure("ec_build_hint", {
          files: ["C:/WorkspaceApi/a\0b.rs"],
        }).pipe(Effect.provide(withRoots));
        expect(nulFile.code).toBe("invalid_request");
        expect(nulFile.message).toBe("Build hint files must be file or folder paths.");
      }),
    ),
);

it.effect(
  "ec_build_hint infers single root when path is omitted across POSIX, Windows drive, UNC, and mapped-drive aliases",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const peerId = ThreadId.make("thread:build-hint-peer-infer");
        const peerRunId = RunId.make("run:build-hint-peer-infer");
        const shells = {
          [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
          [peerId]: makeShell(peerId, {
            title: "Peer Builder",
            status: "running",
            activeRunId: peerRunId,
          }),
        };

        const posixResult = yield* call("ec_build_hint", {
          files: ["/repo/tools/src"],
        }).pipe(
          Effect.provide(
            makeLayer({
              workspaceRoot: "/repo",
              shells,
              records: {
                [peerId]: {
                  runs: [makeRun(peerRunId, 1, "running")],
                  turnItems: [fileChangeItem(peerRunId, 1, "/repo/tools/src/main.rs")],
                },
              },
            }),
          ),
        );
        expect(posixResult?.clear).toBe(false);
        expect((posixResult?.hints as ReadonlyArray<Record<string, string>>)?.[0]?.root).toBe(
          "/repo",
        );

        const rustRoot = "C:\\WorkspaceApi";
        const webRoot = "\\\\server\\Share\\Project\\Web";

        const winDriveResult = yield* call("ec_build_hint", {
          path: "",
          files: ["C:\\WorkspaceApi\\src\\lib.rs", "c:/workspaceapi/Cargo.toml"],
        }).pipe(
          Effect.provide(
            makeLayer({
              workspaceRoot: rustRoot,
              additionalWorkspaceRoots: [webRoot],
              shells,
              records: {
                [peerId]: {
                  runs: [makeRun(peerRunId, 1, "running")],
                  turnItems: [fileChangeItem(peerRunId, 1, "C:\\WorkspaceApi\\src\\lib.rs")],
                },
              },
            }),
          ),
        );
        expect(winDriveResult?.clear).toBe(false);
        expect((winDriveResult?.hints as ReadonlyArray<Record<string, string>>)?.[0]?.root).toBe(
          rustRoot,
        );

        const uncPeerDeclaredResult = yield* call("ec_build_hint", {
          files: [
            "\\\\server\\Share\\Project\\Web\\app.js",
            "//server/Share/Project/Web/index.html",
          ],
        }).pipe(
          Effect.provide(
            makeLayer({
              workspaceRoot: rustRoot,
              additionalWorkspaceRoots: [webRoot],
              nativePathIdentity: resolveTestMappedDrive,
              shells,
              records: {
                [peerId]: {
                  runs: [makeRun(peerRunId, 1, "running")],
                  turnItems: [
                    dynamicToolItem(peerRunId, 1, "mcp__eccode__ec_build_hint", {
                      files: ["//server/Share/Project/Web/app.js"],
                    }),
                    commandItem(peerRunId, 2, "node release.js", "running"),
                  ],
                },
              },
            }),
          ),
        );
        expect(uncPeerDeclaredResult?.clear).toBe(false);
        expect(
          (uncPeerDeclaredResult?.hints as ReadonlyArray<Record<string, string>>)?.[0]?.root,
        ).toBe(webRoot);

        const mappedDriveCheckResult = yield* call("ec_build_hint", {
          files: ["Z:/Web/app.js", "Z:\\Web\\index.html"],
        }).pipe(
          Effect.provide(
            makeLayer({
              workspaceRoot: rustRoot,
              additionalWorkspaceRoots: [webRoot],
              nativePathIdentity: resolveTestMappedDrive,
              shells,
              records: {
                [peerId]: {
                  runs: [makeRun(peerRunId, 1, "running")],
                  turnItems: [
                    fileChangeItem(peerRunId, 1, "\\\\server\\Share\\Project\\Web\\app.js"),
                  ],
                },
              },
            }),
          ),
        );
        expect(mappedDriveCheckResult?.clear).toBe(false);

        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-build-hint-mapped-" }),
          ),
        );
        const teamId = callerThreadId;
        const coderAId = ThreadId.make("thread:build-hint-mapped-a");
        const coderBId = ThreadId.make("thread:build-hint-mapped-b");
        const teamShells = {
          [teamId]: makeShell(teamId, { title: "Orchestrator" }),
          [coderAId]: makeShell(coderAId, {
            title: "Coder A",
            parentThreadId: teamId,
            relationshipToParent: "subagent",
          }),
          [coderBId]: makeShell(coderBId, {
            title: "Coder B",
            parentThreadId: teamId,
            relationshipToParent: "subagent",
          }),
        };
        const forTeamCaller = (callerId: ThreadId) =>
          makeLayer({
            workspaceRoot: rustRoot,
            additionalWorkspaceRoots: [webRoot],
            nativePathIdentity: resolveTestMappedDrive,
            callerId,
            subagent: callerId !== teamId,
            shells: teamShells,
            configLayer,
          });

        yield* TestClock.adjust(Duration.millis(Date.UTC(2026, 10, 18, 19, 0, 0)));

        const reservedInferred = yield* call("ec_build_hint", {
          action: "reserve",
          files: ["Z:/Web/app.js", "Z:\\Web\\index.html"],
        }).pipe(Effect.provide(forTeamCaller(coderAId)));
        expect(reservedInferred?.clear).toBe(true);
        const reservation = reservedInferred?.reservation as Record<string, unknown>;
        expect(reservation?.root).toBe(webRoot);
        expect(reservation?.files).toEqual(["app.js", "index.html"]);

        const siblingCheck = yield* call("ec_build_hint", {
          path: "//server/Share/Project/Web",
          files: ["Z:/Web/app.js"],
        }).pipe(Effect.provide(forTeamCaller(coderBId)));
        expect(siblingCheck?.clear).toBe(false);
        expect(
          (siblingCheck?.reservations as ReadonlyArray<Record<string, unknown>>)?.[0]?.id,
        ).toBe(reservation?.id);

        const reservedExplicitUnc = yield* call("ec_build_hint", {
          action: "reserve",
          path: webRoot,
          files: ["Z:/Web/extra.js"],
        }).pipe(Effect.provide(forTeamCaller(coderAId)));
        expect(reservedExplicitUnc?.clear).toBe(true);
        expect((reservedExplicitUnc?.reservation as Record<string, unknown>)?.files).toEqual([
          "extra.js",
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ec_build_hint rejects omitted path when files spans multiple roots", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const rustRoot = "C:\\WorkspaceApi";
      const webRoot = "\\\\server\\Share\\Project\\Web";
      const shells = {
        [callerThreadId]: makeShell(callerThreadId, { title: "Caller" }),
      };
      const withRoots = makeLayer({
        workspaceRoot: rustRoot,
        additionalWorkspaceRoots: [webRoot],
        nativePathIdentity: resolveTestMappedDrive,
        shells,
      });
      const withoutRoots = makeLayer({
        workspaceRoot: rustRoot,
        projectMissing: true,
        shells,
      });

      const directMulti = yield* expectCallFailure("ec_build_hint", {
        files: ["C:/WorkspaceApi/src/lib.rs", "\\\\server\\Share\\Project\\Web\\app.js"],
      }).pipe(Effect.provide(withRoots));
      expect(directMulti.code).toBe("invalid_request");
      expect(directMulti.message).toBe(
        "Build hint 'files' spans multiple roots ('C:\\WorkspaceApi', '\\\\server\\Share\\Project\\Web') while 'path' was omitted. Call ec_build_hint once per root folder with an explicit 'path' and that root's 'files'.",
      );

      const mappedMulti = yield* expectCallFailure("ec_build_hint", {
        files: ["C:/WorkspaceApi/src/lib.rs", "Z:/Web/app.js"],
      }).pipe(Effect.provide(withRoots));
      expect(mappedMulti.code).toBe("invalid_request");
      expect(mappedMulti.message).toBe(
        "Build hint 'files' spans multiple roots ('C:\\WorkspaceApi', '\\\\server\\Share\\Project\\Web') while 'path' was omitted. Call ec_build_hint once per root folder with an explicit 'path' and that root's 'files'.",
      );

      const matchedPlusUnmatched = yield* expectCallFailure("ec_build_hint", {
        files: ["C:/WorkspaceApi/src/lib.rs", "D:/Other/main.rs"],
      }).pipe(Effect.provide(withRoots));
      expect(matchedPlusUnmatched.code).toBe("invalid_request");
      expect(matchedPlusUnmatched.message).toBe(
        "Build hint 'files' spans multiple roots ('C:\\WorkspaceApi', 'D:\\') while 'path' was omitted. Call ec_build_hint once per root folder with an explicit 'path' and that root's 'files'.",
      );

      const unmatchedDistinctAnchors = yield* expectCallFailure("ec_build_hint", {
        files: ["C:/Other/a.rs", "D:/Another/b.rs"],
      }).pipe(Effect.provide(withoutRoots));
      expect(unmatchedDistinctAnchors.code).toBe("invalid_request");
      expect(unmatchedDistinctAnchors.message).toBe(
        "Build hint 'files' spans multiple roots ('C:\\', 'D:\\') while 'path' was omitted. Call ec_build_hint once per root folder with an explicit 'path' and that root's 'files'.",
      );
    }),
  ),
);

it.effect(
  "ec_build_hint release normalizes blank path with reservationId and infers single root when releasing by files",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const rustRoot = "C:\\WorkspaceApi";
        const webRoot = "\\\\server\\Share\\Project\\Web";
        const configLayer = Layer.succeedContext(
          yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), { prefix: "ec-build-hint-rel-" }),
          ),
        );
        const shells = {
          [callerThreadId]: makeShell(callerThreadId, { title: "Orchestrator" }),
        };
        const layer = makeLayer({
          workspaceRoot: rustRoot,
          additionalWorkspaceRoots: [webRoot],
          nativePathIdentity: resolveTestMappedDrive,
          shells,
          configLayer,
        });

        yield* TestClock.adjust(Duration.millis(Date.UTC(2026, 10, 18, 20, 0, 0)));

        const first = yield* call("ec_build_hint", {
          action: "reserve",
          files: ["Z:/Web/app.js"],
        }).pipe(Effect.provide(layer));
        const firstId = (first?.reservation as Record<string, unknown>)?.id;

        const releasedById = yield* call("ec_build_hint", {
          action: "release",
          reservationId: firstId,
          path: "",
        }).pipe(Effect.provide(layer));
        expect(releasedById?.released).toBe(true);

        yield* call("ec_build_hint", {
          action: "reserve",
          files: ["Z:/Web/app.js"],
        }).pipe(Effect.provide(layer));

        const releasedByFiles = yield* call("ec_build_hint", {
          action: "release",
          path: "   ",
          files: ["Z:/Web/app.js"],
        }).pipe(Effect.provide(layer));
        expect(releasedByFiles?.released).toBe(true);

        const multiRootRelease = yield* expectCallFailure("ec_build_hint", {
          action: "release",
          files: ["C:/WorkspaceApi/src/lib.rs", "Z:/Web/app.js"],
        }).pipe(Effect.provide(layer));
        expect(multiRootRelease.code).toBe("invalid_request");
        expect(multiRootRelease.message).toContain("spans multiple roots");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
