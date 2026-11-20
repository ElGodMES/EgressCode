import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@egresscode/contracts";
import type { Project } from "@egresscode/contracts";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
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
) => dynamicToolItem(runId, ordinal, "mcp__t3-code__ec_build_hint", { path, files });

const hsToolsFiles = ["tools/src", "tools/Cargo.toml", "target/release/print_report.exe"];
const egresshsDataFiles = ["tools/egresshs-data", "target/release/egresshs-data.exe"];

interface ThreadRecords {
  readonly runs: ReadonlyArray<Partial<OrchestrationV2Run>>;
  readonly turnItems: ReadonlyArray<Partial<OrchestrationV2TurnItem>>;
}

const makeLayer = (input: {
  readonly workspaceRoot: string;
  readonly callerId?: ThreadId;
  readonly shells: Readonly<Record<string, OrchestrationV2ThreadShell>>;
  readonly records?: Readonly<Record<string, ThreadRecords>>;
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
          getThreadShell: ((id: ThreadId) => Effect.succeed(shells[id] ?? null)) as never,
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
      const result = yield* call("ec_build_hint", { path: root, files: egresshsDataFiles }).pipe(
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
