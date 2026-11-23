import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CompletionReceiptSummary,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as McpInvocationContext from "./mcp/McpInvocationContext.ts";
import * as McpToolAccess from "./mcp/McpToolAccess.ts";
import { liveThreadShell } from "./mcp/McpToolAccess.testkit.ts";
import * as ScratchpadHandlers from "./mcp/toolkits/scratchpad/handlers.ts";
import { ScratchpadToolkit } from "./mcp/toolkits/scratchpad/tools.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ServerSettings from "./serverSettings.ts";
import {
  findOverlappingTeamReservations,
  listTeamCompletionReceipts,
  listTeamReservations,
  mutateTeamChecklist,
  readTeamChecklist,
  recordTeamCompletionReceipt,
  releaseTeamReservation,
  reserveTeamFiles,
  teamScratchpadScope,
} from "./teamScratchpadStore.ts";

const decodeCompletionReceiptSummary = Schema.decodeSync(CompletionReceiptSummary);

const environmentId = EnvironmentId.make("environment:team-store");
const teamThreadId = ThreadId.make("thread:team-root");
const ownerA = ThreadId.make("thread:coder-a");
const ownerB = ThreadId.make("thread:coder-b");
const projectId = ProjectId.make("project:team-store");

it.effect(
  "canonicalizes Windows, UNC, and POSIX roots across checklist items, reservations, and completion receipts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* teamScratchpadScope(teamThreadId);

        const setResult = yield* mutateTeamChecklist(scope, {
          action: "set",
          items: [
            {
              id: "item-win",
              text: "Normalize Windows root",
              root: "c:/Github//EgressCode/",
            },
            {
              id: "item-unc",
              text: "Normalize UNC root",
              root: "//server/share//Repo/",
            },
            {
              id: "item-posix",
              text: "Normalize POSIX root",
              root: "/workspace//repo/",
            },
          ],
        });
        expect(setResult.items.find((item) => item.id === "item-win")?.root).toBe(
          "C:\\Github\\EgressCode",
        );
        expect(setResult.items.find((item) => item.id === "item-unc")?.root).toBe(
          "\\\\server\\share\\Repo",
        );
        expect(setResult.items.find((item) => item.id === "item-posix")?.root).toBe(
          "/workspace/repo",
        );

        yield* mutateTeamChecklist(scope, {
          action: "add_item",
          text: "Added with messy Windows root",
          root: '"c:\\\\github\\\\egresscode\\\\"',
        });
        const readAfterAdd = yield* readTeamChecklist(scope);
        const added = readAfterAdd.items.find(
          (item) => item.text === "Added with messy Windows root",
        );
        expect(added?.root).toBe("C:\\github\\egresscode");

        // Reservations normalize root and match case-insensitively on Windows paths.
        const firstReserve = yield* reserveTeamFiles(scope, {
          ownerThreadId: ownerA,
          root: "c:/github//egresscode/",
          files: ["apps/server/src/index.ts"],
          mode: "block",
        });
        expect(firstReserve.reservation.root).toBe("C:\\github\\egresscode");

        // Same owner re-reserving with different casing/slashes updates existing instead of duplicating.
        const renewed = yield* reserveTeamFiles(scope, {
          ownerThreadId: ownerA,
          root: "C:\\Github\\EgressCode\\",
          files: ["apps/server/src/index.ts"],
          mode: "block",
        });
        expect(renewed.reservation.id).toBe(firstReserve.reservation.id);
        expect(yield* listTeamReservations(scope)).toHaveLength(1);

        // Overlap detection matches case-insensitively across mixed Windows slashes/casing.
        const overlaps = yield* findOverlappingTeamReservations(scope, {
          root: "C:\\GITHUB\\EGRESSCODE",
          files: ["apps/server/src/index.ts"],
          excludeOwnerThreadId: ownerB,
        });
        expect(overlaps).toHaveLength(1);
        expect(overlaps[0]?.reservation.id).toBe(firstReserve.reservation.id);

        // Releasing by root + files matches case-insensitively too.
        const released = yield* releaseTeamReservation(scope, {
          callerThreadId: ownerA,
          root: "c:\\GITHUB\\EgressCode/",
          files: ["apps/server/src/index.ts"],
        });
        expect(released.released).toBe(true);
        expect(yield* listTeamReservations(scope)).toHaveLength(0);

        // Cross-root absolute entries are rejected just like relative .. escapes.
        const crossRootExit = yield* Effect.exit(
          reserveTeamFiles(scope, {
            ownerThreadId: ownerA,
            root: "C:\\Github\\EgressCode",
            files: ["C:\\Github\\OtherRepo\\apps\\server\\src\\index.ts"],
            mode: "block",
          }),
        );
        expect(crossRootExit._tag).toBe("Failure");

        // Completion receipts canonicalize root before persisting.
        const receipt = decodeCompletionReceiptSummary({
          id: TrimmedNonEmptyString.make("rcpt-1"),
          taskId: NodeId.make("node:task-1"),
          childThreadId: ownerA,
          baseSha: null,
          headSha: null,
          root: TrimmedNonEmptyString.make("c:/Github//EgressCode/"),
          files: [TrimmedNonEmptyString.make("apps/server/src/index.ts")],
          additions: 1,
          deletions: 0,
          status: "passed",
          checks: [],
          completedAt: "2026-11-23T00:00:00.000Z",
        });
        const recorded = yield* recordTeamCompletionReceipt(scope, receipt);
        expect(recorded.root).toBe("C:\\Github\\EgressCode");
        const receipts = yield* listTeamCompletionReceipts(scope);
        expect(receipts[0]?.root).toBe("C:\\Github\\EgressCode");
      }),
    ).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "ec-team-store-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "ec_checklist substitutes configured canonical root casing from allowedRoots when available",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempBase = yield* fs.makeTempDirectoryScoped({ prefix: "ec-checklist-root-" });
        const canonicalRoot = path.join(tempBase, "MixedCaseRepo");
        yield* fs.makeDirectory(canonicalRoot, { recursive: true });
        const realCanonicalRoot = yield* fs.realPath(canonicalRoot);

        const project: Project = {
          id: projectId,
          title: "Checklist Root Project",
          workspaceRoot: realCanonicalRoot,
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
        };
        const parentShell = { ...liveThreadShell(teamThreadId), projectId };
        const serverConfigLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "ec-checklist-cfg-",
        });
        const layer = McpToolAccess.HandlersLayer.layer(ScratchpadHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              serverConfigLayer,
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId,
                requestNamespace: `provider:${teamThreadId}`,
                thread: {
                  threadId: teamThreadId,
                  providerSessionId: `provider:${teamThreadId}`,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                client: undefined,
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 0,
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: ((id: ThreadId) =>
                  Effect.succeed(id === teamThreadId ? parentShell : null)) as never,
                getThreadRecords: ((id: ThreadId) =>
                  Effect.succeed({
                    thread: id === teamThreadId ? parentShell : null,
                    subagents: [],
                    messages: [],
                  })) as never,
                getProjectThreadRecords: ((recordInput: { readonly threadId: ThreadId }) =>
                  Effect.succeed({
                    thread: recordInput.threadId === teamThreadId ? parentShell : null,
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
                  })) as never,
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome(project),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  additionalWorkspaceRoots: [],
                }),
              }),
            ).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );

        const platform = yield* HostProcess.Platform;
        const messyRoot =
          platform === "win32"
            ? `${realCanonicalRoot.toLowerCase().replaceAll("\\", "/")}/`
            : `${realCanonicalRoot}/`;

        const result = yield* Effect.gen(function* () {
          const built = yield* ScratchpadToolkit;
          const parts = yield* built
            .handle("ec_checklist", {
              action: "set",
              items: [{ id: "item-1", text: "Check root canonicalization", root: messyRoot }],
            })
            .pipe(Stream.unwrap, Stream.runCollect);
          return parts.at(-1)?.result as {
            readonly items: ReadonlyArray<{ readonly id: string; readonly root?: string }>;
          };
        }).pipe(Effect.provide(layer));

        expect(result.items[0]?.root).toBe(realCanonicalRoot);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
