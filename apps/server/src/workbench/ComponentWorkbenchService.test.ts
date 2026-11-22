import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ThreadId } from "@egresscode/contracts";
import { htmlRenderTheme } from "@egresscode/shared/htmlRender";
import {
  EC_CODE_DARK_THEME_COLORS,
  EC_CODE_LIGHT_THEME_COLORS,
} from "@egresscode/shared/themePalettes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Workbench from "./ComponentWorkbenchService.ts";
import {
  ComponentWorkbenchCapture,
  type ComponentWorkbenchCaptureResult,
  ComponentWorkbenchDeniedError,
  ComponentWorkbenchInputError,
  ComponentWorkbenchPathError,
  ComponentWorkbenchProcessError,
  ComponentWorkbenchService,
  ComponentWorkbenchServiceLayer,
  ComponentWorkbenchStoreError,
  type ComponentWorkbenchRenderInput,
} from "./ComponentWorkbenchService.ts";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64");
const METRICS_PREFIX = "__ecwb_metrics:";
const THREAD_ID = "thread-1" as ThreadId;

const DriverConfig = Schema.Struct({
  outPath: Schema.String,
});
const decodeDriverConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(DriverConfig));
const encodeJsonUnknown = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const okProcessOutput = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

interface RecordedCapture {
  readonly html: string;
  readonly width: number;
  readonly appearance: string;
}

const makeCaptureFake = (options?: {
  readonly recorded?: Array<RecordedCapture>;
  readonly metrics?: Record<string, { h?: number; sw?: number; cw?: number; o?: number }>;
  readonly consoleMessages?: ComponentWorkbenchCaptureResult["consoleMessages"];
}) => {
  const messages = options?.consoleMessages ?? [
    {
      level: "log" as const,
      text: `${METRICS_PREFIX}${JSON.stringify(
        options?.metrics ?? {
          "light-desktop": { h: 400, sw: 768, cw: 768, o: 0 },
          "light-mobile": { h: 520, sw: 390, cw: 390, o: 0 },
          "dark-desktop": { h: 400, sw: 768, cw: 768, o: 0 },
          "dark-mobile": { h: 520, sw: 390, cw: 390, o: 0 },
        },
      )}`,
    },
  ];
  return ComponentWorkbenchCapture.of({
    capture: (input) =>
      Effect.sync(() => {
        options?.recorded?.push(input);
        return {
          png: PNG_BYTES,
          pngBase64: PNG_BASE64,
          contentHeight: 900,
          capturedHeight: 900,
          consoleMessages: messages,
        } satisfies ComponentWorkbenchCaptureResult;
      }),
  });
};

interface DriverResultCanned {
  readonly ok: boolean;
  readonly code?: "toolchain_missing" | "driver_error" | "bad_mode";
  readonly detail?: string;
  readonly diagnostics?: ReadonlyArray<{ message: string; codeframe?: string | null }>;
  readonly js?: string;
  readonly css?: string;
}

interface FakeOptions {
  readonly capture?: {
    readonly recorded?: Array<RecordedCapture>;
    readonly metrics?: Record<string, { h?: number; sw?: number; cw?: number; o?: number }>;
    readonly consoleMessages?: ComponentWorkbenchCaptureResult["consoleMessages"];
  };
  readonly lintStdout?: string;
  readonly driverResults?: { compile?: DriverResultCanned; bundle?: DriverResultCanned };
  readonly ran?: Array<ProcessRunner.ProcessRunInput>;
  readonly realPathOverrides?: Readonly<Record<string, string>>;
}

const DEFAULT_BUNDLE: DriverResultCanned = {
  ok: true,
  js: "window.__ecwbMount=function(){};",
  css: ".ecwb-bundled{color:var(--foreground);}",
};

const makeRunnerLayer = (options?: FakeOptions) =>
  Layer.effect(
    ProcessRunner.ProcessRunner,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return ProcessRunner.ProcessRunner.of({
        run: (input) =>
          Effect.gen(function* () {
            options?.ran?.push(input);
            const first = (input.args[0] ?? "").replaceAll("\\", "/");
            if (first.endsWith("workbench-driver.mjs")) {
              const configPath = input.args[1] ?? "";
              const mode = input.args[2];
              const rawConfig = yield* fs.readFileString(configPath);
              const config = yield* decodeDriverConfig(rawConfig);
              const canned =
                mode === "bundle"
                  ? (options?.driverResults?.bundle ?? DEFAULT_BUNDLE)
                  : (options?.driverResults?.compile ?? { ok: true, diagnostics: [] });
              const encoded = yield* encodeJsonUnknown(canned);
              yield* fs.writeFileString(config.outPath, encoded);
              return okProcessOutput("");
            }
            if (first.includes("vite-plus/bin/vp")) {
              return okProcessOutput(options?.lintStdout ?? JSON.stringify({ diagnostics: [] }));
            }
            return okProcessOutput("");
          }).pipe(Effect.orDie),
      });
    }),
  );

const makeFileSystemLayer = (overrides?: Readonly<Record<string, string>>) =>
  overrides === undefined
    ? NodeServices.layer
    : Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const base = yield* FileSystem.FileSystem;
          return FileSystem.FileSystem.of({
            ...base,
            realPath: (target) => {
              const normalized = target.replaceAll("\\", "/");
              const mapped = overrides[target] ?? overrides[normalized];
              return mapped !== undefined ? Effect.succeed(mapped) : base.realPath(target);
            },
          });
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

const testLayer = (options?: FakeOptions) => {
  const fsLayer = makeFileSystemLayer(options?.realPathOverrides);
  return ComponentWorkbenchServiceLayer.pipe(
    Layer.provide(Layer.succeed(ComponentWorkbenchCapture, makeCaptureFake(options?.capture))),
    Layer.provide(makeRunnerLayer(options)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "ecwb-test-" })),
    Layer.provideMerge(fsLayer),
  );
};

// The service captures its dependencies at layer construction, so each test builds its own layer.
const withService = <A, E, R>(
  options: FakeOptions | undefined,
  program: (
    service: ComponentWorkbenchService["Service"],
    context: Context.Context<
      ComponentWorkbenchService | ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
    >,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(testLayer(options));
      return yield* program(
        Context.get(context, ComponentWorkbenchService),
        context as Context.Context<
          ComponentWorkbenchService | ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
        >,
      );
    }),
  );

const makeWorkspace = Effect.fnUntraced(function* (files: Record<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ecwb-ws-" });
  const root = yield* fs.realPath(dir);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split("/"));
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, content);
  }
  return root;
});

const COMPONENT_SOURCE = `export const Card = (props: { title: string }) => <div className="rounded bg-card p-4">{props.title}</div>;`;

const makeComponentWorkspace = (source = COMPONENT_SOURCE) =>
  makeWorkspace({
    "node_modules/vite-plus/bin/vp": "",
    "apps/web/src/index.css": '@import "tailwindcss";',
    "apps/web/src/i18n/I18nProvider.tsx":
      "export const I18nProvider = (p: { children: unknown }) => p.children;",
    "src/Card.tsx": source,
  });

const baseInput = (
  root: string,
  extra?: Partial<ComponentWorkbenchRenderInput>,
): ComponentWorkbenchRenderInput => ({
  threadId: THREAD_ID,
  target: { kind: "html", html: "<p>spec</p>" },
  workspaceRoot: root,
  allowWorkspaceExecution: true,
  publishAttachment: false,
  ...extra,
});

const lightVars = Object.entries(htmlRenderTheme(EC_CODE_LIGHT_THEME_COLORS, "light").variables)
  .map(([k, v]) => `${k}:${v};`)
  .join("");
const darkVars = Object.entries(htmlRenderTheme(EC_CODE_DARK_THEME_COLORS, "dark").variables)
  .map(([k, v]) => `${k}:${v};`)
  .join("");

const lintJson = (diagnostics: ReadonlyArray<Record<string, unknown>>) =>
  `note: preamble\n${JSON.stringify({ diagnostics })}`;

describe("ComponentWorkbenchService", () => {
  it("exports canonical live service layer", () => {
    expect(Workbench.layer).toBeDefined();
  });

  it.layer(NodeServices.layer)("html targets", (it) => {
    it.effect("renders a 2x2 light/dark x desktop/mobile composite payload", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const result = yield* service.render(baseInput("/nonexistent"));

          expect(result.kind).toBe("html");
          expect([...result.png]).toEqual([...PNG_BYTES]);
          expect(result.pngBase64).toBe(PNG_BASE64);
          expect(result.cells).toHaveLength(4);
          expect(result.cells.map((c) => c.id)).toEqual([
            "light-desktop",
            "light-mobile",
            "dark-desktop",
            "dark-mobile",
          ]);
          expect(result.desktopWidth).toBe(768);
          expect(result.mobileWidth).toBe(390);
          expect(result.telemetry.surfaces.web.status).toBe("pass");
          expect(result.telemetry.design.status).toBe("na");
          expect(result.telemetry.compiler.status).toBe("na");
        }),
      ),
    );

    it.effect("embeds the exact light and dark theme tokens for every cell", () => {
      const recorded: Array<RecordedCapture> = [];
      return withService({ capture: { recorded } }, (service) =>
        Effect.gen(function* () {
          yield* service.render(baseInput("/nonexistent"));

          const html = recorded.at(-1)?.html ?? "";
          expect(html).toContain(`:root{color-scheme:dark;${darkVars}`);
          expect(html).toContain(`[data-ecwb-theme="light"]{color-scheme:light;${lightVars}`);
          expect(html).toContain(`[data-ecwb-theme="dark"]{color-scheme:dark;${darkVars}`);
          expect(html).toContain('data-ecwb-cell="light-desktop"');
          expect(html).toContain('data-ecwb-cell="dark-mobile"');
          expect(html).toContain(METRICS_PREFIX.slice(0, 14));
        }),
      );
    });

    it.effect("clamps desktop and mobile widths into the supported ranges", () => {
      const recorded: Array<RecordedCapture> = [];
      return withService({ capture: { recorded } }, (service) =>
        Effect.gen(function* () {
          const result = yield* service.render(
            baseInput("/nonexistent", { desktopWidth: 100, mobileWidth: 9999 }),
          );

          expect(result.desktopWidth).toBe(240);
          expect(result.mobileWidth).toBe(480);
          const html = recorded.at(-1)?.html ?? "";
          expect(html).toContain("grid-template-columns:240px 480px");
          expect(html).toContain("width:240px");
          expect(html).toContain("width:480px");
          expect(result.cells.find((c) => c.id === "light-desktop")?.viewportWidth).toBe(240);
        }),
      );
    });

    it.effect("reads a contained workspace HTML file when execution is allowed", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const root = yield* makeWorkspace({ "specs/card.html": "<main>Hello</main>" });
          const result = yield* service.render(
            baseInput(root, { target: { kind: "html", path: "specs/card.html" } }),
          );

          expect(result.kind).toBe("html");
          expect(result.targetLabel).toBe("specs/card.html");
        }),
      ),
    );

    it.effect("keeps inline HTML allowed without workspace execution", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const result = yield* service.render(
            baseInput("/nonexistent", { allowWorkspaceExecution: false }),
          );
          expect(result.kind).toBe("html");
        }),
      ),
    );

    it.effect("denies workspace path targets without execution permission", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const error = yield* service
            .render(
              baseInput("/root", {
                target: { kind: "html", path: "page.html" },
                allowWorkspaceExecution: false,
              }),
            )
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(ComponentWorkbenchDeniedError);
        }),
      ),
    );

    it.effect("denies parity checks without execution permission", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const error = yield* service
            .render(
              baseInput("/root", {
                allowWorkspaceExecution: false,
                checkParityPaths: ["packages/shared/src/logic.ts"],
              }),
            )
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(ComponentWorkbenchDeniedError);
        }),
      ),
    );

    it.effect("rejects an html target that passes both inline html and a path", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const error = yield* service
            .render(
              baseInput("/root", {
                target: { kind: "html", html: "<p>x</p>", path: "page.html" },
              }),
            )
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(ComponentWorkbenchInputError);
        }),
      ),
    );
  });

  it.layer(NodeServices.layer)("component targets", (it) => {
    it.effect("denies component targets without execution permission", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const root = yield* makeComponentWorkspace();
          const error = yield* service
            .render(
              baseInput(root, {
                target: { kind: "component", filePath: "src/Card.tsx" },
                allowWorkspaceExecution: false,
              }),
            )
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(ComponentWorkbenchDeniedError);
        }),
      ),
    );

    it.effect("rejects path traversal outside the workspace root", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const root = yield* makeComponentWorkspace();
          for (const bad of ["../escape.tsx", "src/../../escape.tsx"]) {
            const error = yield* service
              .render(baseInput(root, { target: { kind: "component", filePath: bad } }))
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(ComponentWorkbenchPathError);
            expect(error.message).toContain("must resolve inside the workspace root");
          }
        }),
      ),
    );

    it.effect("rejects an absolute path outside the workspace root", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const root = yield* makeComponentWorkspace();
          const fs = yield* FileSystem.FileSystem;
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: "ecwb-out-" });
          const error = yield* service
            .render(
              baseInput(root, {
                target: { kind: "component", filePath: `${outside}/x.tsx` },
              }),
            )
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(ComponentWorkbenchPathError);
        }),
      ),
    );

    it.effect("rejects a symlink target whose realPath escapes the workspace root", () =>
      Effect.gen(function* () {
        const root = yield* makeComponentWorkspace();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "ecwb-outside-" });
        const outsideReal = yield* fs.realPath(outside);
        const outsideFile = path.join(outsideReal, "Secret.tsx");
        yield* fs.writeFileString(outsideFile, COMPONENT_SOURCE);
        const linkPath = path.join(root, "src", "Card.tsx");

        return yield* withService({ realPathOverrides: { [linkPath]: outsideFile } }, (service) =>
          Effect.gen(function* () {
            const error = yield* service
              .render(
                baseInput(root, {
                  target: { kind: "component", filePath: "src/Card.tsx" },
                }),
              )
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(ComponentWorkbenchPathError);
            expect(error.message).toContain("escapes the workspace root through a link");
          }),
        );
      }),
    );

    it.effect("bundles through the staged driver and mounts component cells", () => {
      const recorded: Array<RecordedCapture> = [];
      const ran: Array<ProcessRunner.ProcessRunInput> = [];
      return withService({ capture: { recorded }, ran }, (service) =>
        Effect.gen(function* () {
          const root = yield* makeComponentWorkspace();
          const result = yield* service.render(
            baseInput(root, {
              target: {
                kind: "component",
                filePath: "src/Card.tsx",
                exportName: "Card",
                props: { title: "Hi" },
              },
            }),
          );

          const modes = ran
            .filter((r) => (r.args[0] ?? "").includes("workbench-driver.mjs"))
            .map((r) => r.args[2]);
          expect(modes).toEqual(["bundle", "compile"]);
          const html = recorded.at(-1)?.html ?? "";
          expect(html).toContain("window.__ecwbMount");
          expect(html).toContain("data-ecwb-mount");
          expect(result.telemetry.compiler.status).toBe("pass");
          expect(result.telemetry.design.status).toBe("pass");
          expect(result.targetLabel).toBe("src/Card.tsx");
        }),
      );
    });

    it.effect("reports React Compiler bailouts from driver diagnostics", () =>
      withService(
        {
          driverResults: {
            compile: {
              ok: true,
              diagnostics: [{ message: "try/finally bailout", codeframe: "src/Card.tsx:1:1" }],
            },
          },
        },
        (service) =>
          Effect.gen(function* () {
            const root = yield* makeComponentWorkspace();
            const result = yield* service.render(
              baseInput(root, {
                target: { kind: "component", filePath: "src/Card.tsx" },
              }),
            );

            expect(result.telemetry.compiler.status).toBe("fail");
            expect(result.telemetry.compiler.diagnostics[0]?.message).toBe("try/finally bailout");
          }),
      ),
    );

    it.effect("marks compiler telemetry unavailable when the toolchain is missing", () =>
      withService(
        {
          driverResults: {
            compile: { ok: false, code: "toolchain_missing", detail: "missing" },
          },
        },
        (service) =>
          Effect.gen(function* () {
            const root = yield* makeComponentWorkspace();
            const result = yield* service.render(
              baseInput(root, {
                target: { kind: "component", filePath: "src/Card.tsx" },
              }),
            );

            expect(result.telemetry.compiler.status).toBe("unavailable");
          }),
      ),
    );

    it.effect("parses oxlint JSON findings into design and i18n gates", () =>
      withService(
        {
          lintStdout: lintJson([
            {
              filename: "src/Card.tsx",
              severity: "error",
              message: "Do not restyle",
              code: "eslint-plugin-shadcn(no-restyle)",
              labels: [{ span: { line: 4, column: 9 } }],
            },
            {
              filename: "src/Card.tsx",
              severity: "error",
              message: "No raw color",
              code: "@shadcn/lint(no-raw-colors)",
              labels: [{ span: { line: 6, column: 3 } }],
            },
            {
              filename: "src/Card.tsx",
              severity: "error",
              message: "Avoid em dash",
              code: "eslint-plugin-eccode(no-em-dash-copy)",
              labels: [{ span: { line: 7, column: 5 } }],
            },
            {
              filename: "src/Card.tsx",
              severity: "error",
              message: "Avoid native title",
              code: "eslint-plugin-eccode(no-native-title-tooltip)",
              labels: [{ span: { line: 8, column: 2 } }],
            },
            {
              filename: "src/Card.tsx",
              severity: "warning",
              message: "Wrap copy",
              code: "eslint-plugin-eccode(no-untranslated-copy)",
              labels: [{ span: { line: 9, column: 2 } }],
            },
          ]),
        },
        (service) =>
          Effect.gen(function* () {
            const root = yield* makeComponentWorkspace();
            const result = yield* service.render(
              baseInput(root, {
                target: { kind: "component", filePath: "src/Card.tsx" },
              }),
            );

            expect(result.telemetry.design.status).toBe("fail");
            expect(result.telemetry.design.findings.map((f) => f.rule)).toEqual([
              "shadcn/no-restyle",
              "shadcn/no-raw-colors",
              "eccode/no-em-dash-copy",
              "eccode/no-native-title-tooltip",
            ]);
            expect(result.telemetry.design.findings[0]?.line).toBe(4);
            expect(result.telemetry.surfaces.i18n.status).toBe("warn");
            expect(result.telemetry.surfaces.i18n.summary).toContain("1 unwrapped");
          }),
      ),
    );

    it.effect("flags unguarded desktopBridge access and accepts guarded usage", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const unguarded = yield* makeComponentWorkspace(
            `export const A = () => <div>{window.desktopBridge.invoke("x")}</div>;`,
          );
          const result = yield* service.render(
            baseInput(unguarded, {
              target: { kind: "component", filePath: "src/Card.tsx" },
            }),
          );
          expect(result.telemetry.surfaces.desktop.status).toBe("warn");

          const guarded = yield* makeComponentWorkspace(
            `import { isElectron } from "./runtime"; export const A = () => <div>{isElectron() ? window.desktopBridge.invoke("x") : null}</div>;`,
          );
          const ok = yield* service.render(
            baseInput(guarded, {
              target: { kind: "component", filePath: "src/Card.tsx" },
            }),
          );
          expect(ok.telemetry.surfaces.desktop.status).toBe("pass");
        }),
      ),
    );

    it.effect("summarizes mobile parity findings from checkParityPaths", () =>
      withService(
        {
          lintStdout: lintJson([
            {
              filename: "packages/shared/src/logic.ts",
              severity: "warning",
              message: "Hermes issue",
              code: "eslint-plugin-eccode(no-hermes-unsupported-apis)",
              labels: [{ span: { line: 1, column: 1 } }],
            },
          ]),
        },
        (service) =>
          Effect.gen(function* () {
            const root = yield* makeComponentWorkspace();
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const shared = path.join(root, "packages", "shared", "src", "logic.ts");
            yield* fs.makeDirectory(path.dirname(shared), { recursive: true });
            yield* fs.writeFileString(shared, "export const x = 1;");

            const result = yield* service.render(
              baseInput(root, {
                target: { kind: "component", filePath: "src/Card.tsx" },
                checkParityPaths: ["packages/shared/src/logic.ts"],
              }),
            );

            expect(result.telemetry.design.status).toBe("pass");
            expect(result.telemetry.surfaces.mobile.status).toBe("warn");
            expect(result.telemetry.surfaces.mobile.summary).toContain("shared-logic");
          }),
      ),
    );

    it.effect("removes the staged toolchain directory after render", () => {
      const ran: Array<ProcessRunner.ProcessRunInput> = [];
      return withService({ ran }, (service) =>
        Effect.gen(function* () {
          const root = yield* makeComponentWorkspace();
          const fs = yield* FileSystem.FileSystem;
          yield* service.render(
            baseInput(root, {
              target: { kind: "component", filePath: "src/Card.tsx" },
            }),
          );

          const stage = ran.find((r) => (r.args[0] ?? "").includes("workbench-driver.mjs"))?.cwd;
          expect(stage).toBeDefined();
          expect(yield* fs.exists(stage ?? "")).toBe(false);
        }),
      );
    });

    it.effect("cleans the staged directory when the bundle driver fails", () => {
      const ran: Array<ProcessRunner.ProcessRunInput> = [];
      return withService(
        {
          ran,
          driverResults: { bundle: { ok: false, code: "driver_error", detail: "boom" } },
        },
        (service) =>
          Effect.gen(function* () {
            const root = yield* makeComponentWorkspace();
            const fs = yield* FileSystem.FileSystem;
            const error = yield* service
              .render(
                baseInput(root, {
                  target: { kind: "component", filePath: "src/Card.tsx" },
                }),
              )
              .pipe(Effect.flip);

            expect(error).toBeInstanceOf(ComponentWorkbenchProcessError);
            expect(error.message).toContain("bundle");
            const stage = ran.find((r) => (r.args[0] ?? "").includes("workbench-driver.mjs"))?.cwd;
            expect(stage).toBeDefined();
            expect(yield* fs.exists(stage ?? "")).toBe(false);
          }),
      );
    });
  });

  it.layer(NodeServices.layer)("capture outcomes", (it) => {
    it.effect("reads per-cell overflow and heights from captured metrics", () =>
      withService(
        {
          capture: {
            metrics: {
              "light-desktop": { h: 400, sw: 900, cw: 768, o: 132 },
              "light-mobile": { h: 520, sw: 390, cw: 390, o: 0 },
              "dark-desktop": { h: 400, sw: 768, cw: 768, o: 0 },
              "dark-mobile": { h: 520, sw: 500, cw: 390, o: 110 },
            },
          },
        },
        (service) =>
          Effect.gen(function* () {
            const result = yield* service.render(baseInput("/nonexistent"));

            expect(result.telemetry.overflowCells).toBe(2);
            expect(result.telemetry.surfaces.web.status).toBe("warn");
            expect(result.cells.find((c) => c.id === "light-desktop")?.overflowPx).toBe(132);
            expect(result.cells.find((c) => c.id === "dark-mobile")?.contentHeight).toBe(520);
          }),
      ),
    );

    it.effect("fails the web surface on console errors", () =>
      withService(
        {
          capture: {
            consoleMessages: [
              { level: "log", text: `${METRICS_PREFIX}{}` },
              { level: "error", text: "ReferenceError: boom" },
            ],
          },
        },
        (service) =>
          Effect.gen(function* () {
            const result = yield* service.render(baseInput("/nonexistent"));

            expect(result.telemetry.consoleErrors).toBe(1);
            expect(result.telemetry.surfaces.web.status).toBe("fail");
          }),
      ),
    );
  });

  it.layer(NodeServices.layer)("attachments", (it) => {
    it.effect("publishes the PNG as a thread attachment with a markdown embed", () =>
      withService(undefined, (service, context) =>
        Effect.gen(function* () {
          const fs = Context.get(context, FileSystem.FileSystem);
          const path = Context.get(context, Path.Path);
          const config = Context.get(context, ServerConfig.ServerConfig);
          const result = yield* service.render(
            baseInput("/nonexistent", { publishAttachment: true }),
          );

          expect(result.attachment).not.toBeNull();
          const attachmentId = result.attachment?.attachmentId ?? "";
          expect(result.attachment?.markdownEmbed).toBe(
            `![inline HTML](attachment:${attachmentId})`,
          );
          const file = path.join(config.attachmentsDir, `${attachmentId}.png`);
          expect(yield* fs.exists(file)).toBe(true);
          const bytes = yield* fs.readFile(file);
          expect([...bytes]).toEqual([...PNG_BYTES]);
        }),
      ),
    );

    it.effect("delegates attachment publishing to a custom publisher callback", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const result = yield* service.render(
            baseInput("/nonexistent", {
              publishAttachment: ({ threadId, title, png, pngBase64 }) =>
                png.byteLength === PNG_BYTES.byteLength && pngBase64 === PNG_BASE64
                  ? Effect.succeed({
                      attachmentId: `${threadId}-custom`,
                      markdownEmbed: `![${title}](attachment:${threadId}-custom)`,
                    })
                  : Effect.fail(new ComponentWorkbenchStoreError({ cause: new Error("mismatch") })),
            }),
          );

          expect(result.attachment).toEqual({
            attachmentId: "thread-1-custom",
            markdownEmbed: "![inline HTML](attachment:thread-1-custom)",
          });
        }),
      ),
    );

    it.effect("skips publishing when publishAttachment is false", () =>
      withService(undefined, (service) =>
        Effect.gen(function* () {
          const result = yield* service.render(
            baseInput("/nonexistent", { publishAttachment: false }),
          );
          expect(result.attachment).toBeNull();
        }),
      ),
    );
  });
});
