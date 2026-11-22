import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestratorMcpTaskRole,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ComponentWorkbenchService from "../../../workbench/ComponentWorkbenchService.ts";
import { taskPrompt } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as HtmlHandlers from "./handlers.ts";
import { ComponentWorkbenchToolkit, HtmlPreviewToolkit } from "./tools.ts";

const rootThreadId = ThreadId.make("thread-orchestrator");
const coderThreadId = ThreadId.make("thread-coder");
const plannerThreadId = ThreadId.make("thread-planner");
const inspectorThreadId = ThreadId.make("thread-inspector");
const projectId = ProjectId.make("project-1");

const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const ONE_BY_ONE_PNG_BYTES = new Uint8Array(Buffer.from(ONE_BY_ONE_PNG_BASE64, "base64"));

const delegatedTasks: ReadonlyArray<{
  readonly childThreadId: ThreadId;
  readonly role: OrchestratorMcpTaskRole;
}> = [
  { childThreadId: coderThreadId, role: "implementation" },
  { childThreadId: plannerThreadId, role: "planner" },
  { childThreadId: inspectorThreadId, role: "inspector" },
];

const shellFor = (threadId: ThreadId) => {
  const base = liveThreadShell(threadId);
  if (threadId === rootThreadId) return { ...base, projectId };
  return {
    ...base,
    projectId,
    lineage: {
      rootThreadId,
      parentThreadId: rootThreadId,
      relationshipToParent: "subagent" as const,
    },
  };
};

const scopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mockThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
  getThreadShell: (threadId) => Effect.succeed(shellFor(threadId)),
  getThreadRecords: (threadId, _fields, filter) =>
    Effect.succeed({
      ...idleThreadProjection(shellFor(threadId)),
      subagents:
        threadId === rootThreadId
          ? delegatedTasks.flatMap(({ childThreadId, role }, index) =>
              filter?.subagentChildThreadIds?.includes(childThreadId)
                ? [
                    {
                      id: NodeId.make(`task-${index}`),
                      threadId: rootThreadId,
                      childThreadId,
                      origin: "app_owned",
                      prompt: taskPrompt({ role, task: "Render UI." }),
                    } as OrchestrationV2Subagent,
                  ]
                : [],
            )
          : [],
    }),
});

const makeProjectLayer = (workspaceRoot: string) =>
  Layer.mock(ProjectService.ProjectService)({
    getById: (id) =>
      id === projectId
        ? Effect.succeedSome({
            id: projectId,
            title: "Project",
            workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
            deletedAt: null,
          })
        : Effect.succeedNone,
  });

const stubWorkbenchResult = (
  input: ComponentWorkbenchService.ComponentWorkbenchRenderInput,
  attachment: ComponentWorkbenchService.ComponentWorkbenchAttachment | null,
): ComponentWorkbenchService.ComponentWorkbenchResult => ({
  title: input.title ?? "Workbench",
  kind: input.target.kind,
  targetLabel: input.target.kind === "component" ? input.target.filePath : "inline HTML",
  png: ONE_BY_ONE_PNG_BYTES,
  pngBase64: ONE_BY_ONE_PNG_BASE64,
  width: 1440,
  contentHeight: 900,
  capturedHeight: 900,
  desktopWidth: input.desktopWidth ?? 1280,
  mobileWidth: input.mobileWidth ?? 390,
  cells: [
    {
      id: "light-desktop",
      theme: "light",
      surface: "desktop",
      viewportWidth: 1280,
      contentHeight: 400,
      overflowPx: 0,
    },
    {
      id: "light-mobile",
      theme: "light",
      surface: "mobile",
      viewportWidth: 390,
      contentHeight: 420,
      overflowPx: 0,
    },
    {
      id: "dark-desktop",
      theme: "dark",
      surface: "desktop",
      viewportWidth: 1280,
      contentHeight: 400,
      overflowPx: 0,
    },
    {
      id: "dark-mobile",
      theme: "dark",
      surface: "mobile",
      viewportWidth: 390,
      contentHeight: 420,
      overflowPx: 0,
    },
  ],
  telemetry: {
    design: { status: "pass", summary: "Design: 0 findings", findings: [] },
    compiler: { status: "pass", summary: "React Compiler: compiled", diagnostics: [] },
    surfaces: {
      web: { status: "pass", summary: "Web: OK" },
      desktop: { status: "pass", summary: "Desktop: OK" },
      mobile: { status: "na", summary: "Mobile: web-only (N/A)" },
      i18n: { status: "pass", summary: "i18n: 0 unwrapped" },
    },
    consoleErrors: 0,
    overflowCells: 0,
  },
  warnings: [],
  attachment,
});

it.effect("html_preview persists a PNG attachment only when publishAttachment is true", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-preview-test-" });
    const configContext = yield* Layer.build(
      ServerConfig.layerTest(tempDir, { prefix: "t3-html-preview-state-" }),
    );
    const configLayer = Layer.succeedContext(configContext);

    const previewLayer = Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(HtmlHandlers.layerPreview),
      mockThreadManagement,
      Layer.mock(HtmlRender.HtmlRender)({
        preview: () =>
          Effect.succeed({
            png: ONE_BY_ONE_PNG_BASE64,
            width: 720,
            contentHeight: 240,
            capturedHeight: 240,
            consoleMessages: [],
          }),
      }),
    ).pipe(Layer.provideMerge(configLayer));

    const runPreview = (publishAttachment?: boolean) =>
      Effect.gen(function* () {
        const built = yield* HtmlPreviewToolkit;
        const config = yield* ServerConfig.ServerConfig;
        const { result, isFailure } = yield* built
          .handle("html_preview", {
            html: "<!doctype html><html><body>hi</body></html>",
            ...(publishAttachment === undefined ? {} : { publishAttachment }),
          })
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
        return { result, isFailure, attachmentsDir: config.attachmentsDir };
      }).pipe(
        Effect.provide(previewLayer),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(coderThreadId)),
      );

    const unpersisted = yield* runPreview();
    expect(unpersisted.isFailure).toBe(false);
    expect(unpersisted.result).not.toHaveProperty("attachmentId");

    const persisted = yield* runPreview(true);
    expect(persisted.isFailure).toBe(false);
    const value = persisted.result as {
      readonly attachmentId?: string;
      readonly markdownEmbed?: string;
    };
    expect(value.attachmentId).toMatch(/^thread-coder-[0-9a-f-]+-png$/);
    expect(value.markdownEmbed).toBe(`![HTML preview](attachment:${value.attachmentId})`);
    const savedBytes = yield* fs.readFile(
      path.join(persisted.attachmentsDir, `${value.attachmentId}.png`),
    );
    expect(new Uint8Array(savedBytes)).toEqual(ONE_BY_ONE_PNG_BYTES);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "component_workbench publishes attachments for full-access callers and enforces planner/inspector gates",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workbench-ws-" });
      const configContext = yield* Layer.build(
        ServerConfig.layerTest(workspaceDir, { prefix: "t3-workbench-state-" }),
      );
      const configLayer = Layer.succeedContext(configContext);
      const capturedInputs: Array<ComponentWorkbenchService.ComponentWorkbenchRenderInput> = [];

      const workbenchLayer = Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(HtmlHandlers.layerWorkbench),
        mockThreadManagement,
        makeProjectLayer(workspaceDir),
        Layer.mock(ComponentWorkbenchService.ComponentWorkbenchService)({
          render: (input) =>
            Effect.gen(function* () {
              capturedInputs.push(input);
              if (
                (input.target.kind === "component" || input.target.path !== undefined) &&
                !input.allowWorkspaceExecution
              ) {
                return yield* new ComponentWorkbenchService.ComponentWorkbenchDeniedError({
                  target:
                    input.target.kind === "component"
                      ? input.target.filePath
                      : (input.target.path ?? "path"),
                });
              }
              const attachment =
                typeof input.publishAttachment === "function"
                  ? yield* input.publishAttachment({
                      threadId: input.threadId,
                      title: input.title ?? "Button",
                      png: ONE_BY_ONE_PNG_BYTES,
                      pngBase64: ONE_BY_ONE_PNG_BASE64,
                    })
                  : null;
              return stubWorkbenchResult(input, attachment);
            }),
        }),
      ).pipe(Layer.provideMerge(configLayer));

      const callWorkbench = (
        callerThreadId: ThreadId,
        params: {
          readonly kind: "html" | "component";
          readonly html?: string;
          readonly path?: string;
          readonly title?: string;
        },
      ) =>
        Effect.gen(function* () {
          const built = yield* ComponentWorkbenchToolkit;
          const config = yield* ServerConfig.ServerConfig;
          const outcome = yield* built
            .handle("component_workbench", params)
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.result,
            );
          return { outcome, attachmentsDir: config.attachmentsDir };
        }).pipe(
          Effect.provide(workbenchLayer),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scopeFor(callerThreadId),
          ),
        );

      const coderComponent = yield* callWorkbench(coderThreadId, {
        kind: "component",
        path: "apps/web/src/components/Button.tsx",
        title: "Primary [Button]",
      });
      expect(Result.isSuccess(coderComponent.outcome)).toBe(true);
      if (!Result.isSuccess(coderComponent.outcome)) return;
      expect(capturedInputs.at(-1)?.allowWorkspaceExecution).toBe(true);
      const coderOut = coderComponent.outcome.success.result as {
        readonly attachmentId?: string;
        readonly markdownEmbed?: string;
      };
      expect(coderOut.attachmentId).toMatch(/^thread-coder-[0-9a-f-]+-png$/);
      expect(coderOut.markdownEmbed).toBe(
        `![Primary (Button)](attachment:${coderOut.attachmentId})`,
      );
      expect(
        yield* fs.exists(path.join(coderComponent.attachmentsDir, `${coderOut.attachmentId}.png`)),
      ).toBe(true);

      const plannerInline = yield* callWorkbench(plannerThreadId, {
        kind: "html",
        html: "<div>Wireframe</div>",
      });
      expect(Result.isSuccess(plannerInline.outcome)).toBe(true);
      expect(capturedInputs.at(-1)?.allowWorkspaceExecution).toBe(false);

      const plannerComponent = yield* callWorkbench(plannerThreadId, {
        kind: "component",
        path: "apps/web/src/components/Button.tsx",
      });
      expect(Result.isFailure(plannerComponent.outcome)).toBe(true);
      if (Result.isFailure(plannerComponent.outcome)) {
        expect(plannerComponent.outcome.failure).toMatchObject({ code: "capability_denied" });
      }

      const plannerHtmlPath = yield* callWorkbench(plannerThreadId, {
        kind: "html",
        path: "mockup.html",
      });
      expect(Result.isFailure(plannerHtmlPath.outcome)).toBe(true);
      if (Result.isFailure(plannerHtmlPath.outcome)) {
        expect(plannerHtmlPath.outcome.failure).toMatchObject({ code: "capability_denied" });
      }

      const inspectorInline = yield* callWorkbench(inspectorThreadId, {
        kind: "html",
        html: "<div>Wireframe</div>",
      });
      expect(Result.isFailure(inspectorInline.outcome)).toBe(true);
      if (Result.isFailure(inspectorInline.outcome)) {
        expect(inspectorInline.outcome.failure).toMatchObject({ code: "capability_denied" });
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
